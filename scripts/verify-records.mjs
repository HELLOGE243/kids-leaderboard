/**
 * Counts what every student's record holds, and refuses to accept a decrease.
 *
 *   node scripts/verify-records.mjs capture before.json --creds creds.json
 *   ...change something, let it run...
 *   node scripts/verify-records.mjs capture after.json --creds creds.json
 *   node scripts/verify-records.mjs compare before.json after.json
 *
 * READ ONLY against the database. `compare` reads two local files and touches
 * nothing.
 *
 * WHY A SEPARATE THING FROM THE SNAPSHOT
 *
 * snapshot-students.mjs keeps the data. This keeps only the shape of it - one
 * number per key per student - which makes it small enough to diff by eye, to
 * commit to a ticket, and to run as a gate between stages of a change to the
 * write path.
 *
 * The question it answers is the only one that matters while that write path is
 * being changed: did anybody's work get smaller? Every one of the five records
 * damaged since 22 Nov would have failed this check within minutes, and all
 * five were instead found days later by a child noticing.
 *
 * `compare` exits non-zero on any decrease, so it can gate a rollout rather
 * than being read and nodded at.
 *
 * Decreases that are legitimate do happen - a teacher clearing a paper so it
 * can be sat again, or a quiz set being deleted, which removes its attempts
 * from every student at once. Those are reported with their numbers rather than
 * hidden, because the whole value of the check is that somebody looks at a
 * decrease and says yes, that was me.
 */
import { readFileSync, writeFileSync } from 'node:fs'

const args = process.argv.slice(2)
const MODE = args[0]
const argOf = (n) => { const i = args.indexOf(`--${n}`); return i === -1 ? null : args[i + 1] }

if (MODE !== 'capture' && MODE !== 'compare') {
  console.error('usage: verify-records.mjs capture <out.json> [--creds creds.json]')
  console.error('       verify-records.mjs compare <before.json> <after.json>')
  process.exit(1)
}

/* ---------- compare: two local files, no network ---------- */
if (MODE === 'compare') {
  const [, beforePath, afterPath] = args
  if (!beforePath || !afterPath) { console.error('compare needs two files'); process.exit(1) }
  const before = JSON.parse(readFileSync(beforePath, 'utf8'))
  const after = JSON.parse(readFileSync(afterPath, 'utf8'))
  const byId = (c) => Object.fromEntries(c.records.map((r) => [r.id, r]))
  const A = byId(before)
  const B = byId(after)

  console.log(`before: ${before.takenAt}  (${before.records.length} records)`)
  console.log(`after : ${after.takenAt}  (${after.records.length} records)\n`)

  const decreases = []
  const vanished = []
  const grew = []
  for (const [id, a] of Object.entries(A)) {
    const b = B[id]
    if (!b) { vanished.push({ id, name: a.name, what: 'missing from the later capture' }); continue }
    if (a.document && !b.document) { vanished.push({ id, name: a.name, what: 'document is gone' }); continue }
    for (const [key, had] of Object.entries(a.counts || {})) {
      const has = (b.counts || {})[key]
      if (has === undefined) { decreases.push({ id, name: a.name, key, from: had, to: 'KEY GONE' }); continue }
      if (has < had) decreases.push({ id, name: a.name, key, from: had, to: has })
      else if (has > had) grew.push({ id, name: a.name, key, from: had, to: has })
    }
    for (const key of Object.keys(a.keys || {})) {
      if (!(b.keys || {})[key] && !(a.counts || {})[key]) {
        decreases.push({ id, name: a.name, key, from: 'present', to: 'KEY GONE' })
      }
    }
  }
  const added = Object.keys(B).filter((id) => !A[id])

  if (grew.length) {
    console.log(`${grew.length} increase(s) - work being done, which is what should happen:`)
    for (const g of grew.slice(0, 12)) console.log(`   ${String(g.name).slice(0, 20).padEnd(22)} ${g.key.padEnd(20)} ${g.from} -> ${g.to}`)
    if (grew.length > 12) console.log(`   ... and ${grew.length - 12} more`)
    console.log()
  }
  if (added.length) console.log(`${added.length} record(s) appeared: ${added.join(', ')}\n`)

  if (!decreases.length && !vanished.length) {
    console.log('PASS - nothing got smaller and no record went missing.')
    process.exit(0)
  }
  if (vanished.length) {
    console.log(`${vanished.length} RECORD(S) GONE:`)
    for (const v of vanished) console.log(`   ${v.id} ${String(v.name).padEnd(24)} ${v.what}`)
    console.log()
  }
  if (decreases.length) {
    console.log(`${decreases.length} DECREASE(S) - each one needs a human to say "yes, that was me":`)
    for (const d of decreases) {
      console.log(`   ${String(d.name).slice(0, 20).padEnd(22)} ${d.key.padEnd(20)} ${d.from} -> ${d.to}`)
    }
    console.log()
  }
  console.log('FAIL')
  process.exit(1)
}

/* ---------- capture: read every record and count it ---------- */
const OUT = args[1]
if (!OUT) { console.error('capture needs an output path'); process.exit(1) }

const DOCS = 'https://firestore.googleapis.com/v1/projects/cleverspacev2/databases/(default)/documents'
const FN = 'https://australia-southeast1-cleverspacev2.cloudfunctions.net'
function webApiKey() {
  try {
    return readFileSync(new URL('../src/data/firebase.js', import.meta.url), 'utf8')
      .match(/apiKey:\s*"([^"]+)"/)?.[1]
  } catch { return undefined }
}
let creds = {
  name: process.env.CS_TEACHER_NAME,
  password: process.env.CS_TEACHER_PASSWORD,
  apiKey: process.env.CS_API_KEY || webApiKey(),
}
const CREDS_FILE = argOf('creds')
if (CREDS_FILE) {
  const raw = readFileSync(CREDS_FILE, 'utf8').replace(/^﻿/, '').trim()
  creds = { ...creds, ...JSON.parse(raw) }
}
if (!creds.name || !creds.password) {
  console.error('Your teacher sign-in is missing - CS_TEACHER_NAME and CS_TEACHER_PASSWORD, or --creds creds.json.')
  process.exit(1)
}

const post = async (u, b) => {
  const r = await fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })
  if (!r.ok) throw new Error(`${u} -> ${r.status} ${await r.text()}`)
  return r.json()
}
const { token } = await post(`${FN}/authLogin`, { role: 'teacher', name: creds.name, password: creds.password })
const { idToken } = await post(
  `https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${creds.apiKey}`,
  { token, returnSecureToken: true })
const H = { Authorization: `Bearer ${idToken}` }
const get = async (path) => {
  const r = await fetch(`${DOCS}/${path}`, { headers: H })
  if (!r.ok) return { __status: r.status }
  return r.json()
}

/** How many things a raw Firestore value holds. */
const count = (v) => {
  if (!v) return undefined
  if (v.arrayValue) return (v.arrayValue.values || []).length
  if (v.mapValue) return Object.keys(v.mapValue.fields || {}).length
  return undefined
}

const core = await get('appData/core')
if (core.__status) { console.error(`could not read appData/core: ${core.__status}`); process.exit(1) }
const students = core.fields?.students?.mapValue?.fields || {}
const ids = Object.keys(students)
const records = []
for (const id of ids) {
  const name = students[id]?.mapValue?.fields?.name?.stringValue || ''
  const rec = await get(`studentData/${id}`)
  if (rec.__status) { records.push({ id, name, document: false }); continue }
  const fields = rec.fields || {}
  const counts = {}
  const keys = {}
  for (const [k, v] of Object.entries(fields)) {
    if (k.startsWith('_')) continue
    keys[k] = true
    const n = count(v)
    if (n !== undefined) counts[k] = n
  }
  records.push({ id, name, document: true, updateTime: rec.updateTime, keys, counts })
}

const capture = { takenAt: new Date().toISOString(), project: 'cleverspacev2', records }
writeFileSync(OUT, JSON.stringify(capture, null, 1))
const totals = records.reduce((n, r) => n + Object.values(r.counts || {}).reduce((a, b) => a + b, 0), 0)
console.log(`captured ${records.length} record(s), ${records.filter((r) => !r.document).length} with no document`)
console.log(`${totals} counted items across every record`)
console.log(`written to ${OUT}`)
