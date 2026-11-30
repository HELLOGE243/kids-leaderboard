/**
 * A complete local copy of every student's record, as raw Firestore values.
 *
 *   node scripts/snapshot-students.mjs --creds creds.json
 *   node scripts/snapshot-students.mjs --creds creds.json --out D:/backups
 *
 * READ ONLY. It writes nothing to the database.
 *
 * WHY THIS EXISTS ALONGSIDE THE MANAGED BACKUPS
 *
 * The project takes a managed daily backup and keeps it for 98 days, and that
 * is the durable copy. This is a different thing: a copy that does not depend
 * on Google, that can be read with a text editor, and that the restore script
 * in this repo takes as its input. Five students' records have been damaged
 * since 22 Nov and every recovery so far has been done by diffing raw Firestore
 * values, so having them on disk before touching the write path is worth the
 * twenty megabytes.
 *
 * Raw values, deliberately - `{"integerValue": "42"}` rather than `42`. The
 * app's own packing of nested arrays is preserved byte for byte, so a record
 * can be written back exactly as it was read without a round trip through
 * JavaScript types guessing at what an integer was.
 *
 * It captures the `parts` subcollection too. A record that outgrew one document
 * keeps the rest there, and a copy of only the parent is a copy of a record
 * with its biggest arrays missing.
 *
 * The output holds children's names, their work and their parents' contact
 * details, so it defaults to a directory OUTSIDE this repository. Do not move
 * it inside one.
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
const argOf = (n) => { const i = args.indexOf(`--${n}`); return i === -1 ? null : args[i + 1] }
const OUT_ROOT = argOf('out') || 'C:/Users/Rob/cleverspace-backups'

const DOCS = 'https://firestore.googleapis.com/v1/projects/cleverspacev2/databases/(default)/documents'
const FN = 'https://australia-southeast1-cleverspacev2.cloudfunctions.net'

function webApiKey() {
  try {
    return readFileSync(new URL('../src/data/firebase.js', import.meta.url), 'utf8')
      .match(/apiKey:\s*"([^"]+)"/)?.[1]
  } catch { return undefined }
}
function readCreds(path) {
  const raw = readFileSync(path, 'utf8').replace(/^\uFEFF/, '').trim()
  try { return JSON.parse(raw) } catch (e) {
    console.error(`${path} is not readable as JSON: ${e.message}`)
    process.exit(1)
  }
}
let creds = {
  name: process.env.CS_TEACHER_NAME,
  password: process.env.CS_TEACHER_PASSWORD,
  apiKey: process.env.CS_API_KEY || webApiKey(),
}
const CREDS_FILE = argOf('creds')
if (CREDS_FILE) creds = { ...creds, ...readCreds(CREDS_FILE) }
if (!creds.name || !creds.password) {
  console.error('Your teacher sign-in is missing - CS_TEACHER_NAME and CS_TEACHER_PASSWORD, or --creds creds.json.')
  process.exit(1)
}
if (!creds.apiKey) { console.error('Could not read the Firebase web key. Pass CS_API_KEY.'); process.exit(1) }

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
  if (!r.ok) return { __status: r.status, __body: (await r.text()).slice(0, 200) }
  return r.json()
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const dir = join(OUT_ROOT, `snapshot-${stamp}`)
mkdirSync(dir, { recursive: true })
console.log(`writing to ${dir}\n`)

const core = await get('appData/core')
if (core.__status) { console.error(`could not read appData/core: ${core.__status}`); process.exit(1) }
writeFileSync(join(dir, 'appData-core.json'), JSON.stringify(core, null, 1))
const students = core.fields?.students?.mapValue?.fields || {}
const ids = Object.keys(students)
console.log(`appData/core saved: ${ids.length} students in the roster`)

const index = []
let withParts = 0
let missing = 0
let bytes = 0
for (const id of ids) {
  const name = students[id]?.mapValue?.fields?.name?.stringValue || ''
  const rec = await get(`studentData/${id}`)
  if (rec.__status) {
    missing++
    index.push({ id, name, document: false, status: rec.__status })
    console.log(`  ${id} ${name.padEnd(24)} NO DOCUMENT (${rec.__status})`)
    continue
  }
  // The overflow chunks, which the parent document only points at.
  const parts = await get(`studentData/${id}/parts`)
  const partDocs = parts.documents || []
  if (partDocs.length) withParts++
  const payload = { id, name, document: rec, parts: partDocs }
  const text = JSON.stringify(payload, null, 1)
  bytes += text.length
  writeFileSync(join(dir, `studentData-${id}.json`), text)
  const keys = Object.keys(rec.fields || {})
  index.push({
    id,
    name,
    document: true,
    keys: keys.length,
    parts: partDocs.length,
    updateTime: rec.updateTime,
    hasProfile: keys.includes('profile'),
  })
}

// Contacts and groups are small, and a record without them is only half a
// child's account.
for (const extra of ['studentContacts', 'studentGroups']) {
  const out = {}
  for (const id of ids) {
    const d = await get(`${extra}/${id}`)
    if (!d.__status) out[id] = d
  }
  writeFileSync(join(dir, `${extra}.json`), JSON.stringify(out, null, 1))
  console.log(`${extra} saved: ${Object.keys(out).length} document(s)`)
}

writeFileSync(join(dir, 'index.json'), JSON.stringify({
  takenAt: new Date().toISOString(),
  project: 'cleverspacev2',
  rosterStudents: ids.length,
  documentsSaved: ids.length - missing,
  noDocument: missing,
  withOverflowParts: withParts,
  records: index,
}, null, 1))

console.log(`\n${ids.length - missing} record(s) saved, ${missing} with no document, ${withParts} with overflow parts`)
console.log(`${Math.round(bytes / 1024)}KB of record data`)
console.log(`\nindex: ${join(dir, 'index.json')}`)
console.log('This holds children\'s names, work and contact details. Keep it off the repo and off anything shared.')
