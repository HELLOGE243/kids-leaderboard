/* LIVE-DATA verification of the per-key write path. IT WRITES.
 *
 * Deliberately not named test-*, so the ordinary suite never runs it.
 *
 * Integration test for the per-key write path.
 *
 * Imports the REAL src/data/firebase.js and drives saveStudentFirestore against
 * a synthetic student id, then reads the document back over REST to see what
 * actually landed. The pure decision (writePlan) is covered by unit tests; this
 * covers the fifteen lines that act on it, which no unit test can reach.
 *
 * Safety: the canary list is set to this one synthetic id, so per-key writes
 * apply to literally nothing else, whatever happens here. Cleans up both the
 * record and the flag.
 */
import { readFileSync } from 'node:fs'
import { signInWithCustomToken, getAuth } from 'firebase/auth'

const ID = 'zz-perkey-selftest'
const DOCS = 'https://firestore.googleapis.com/v1/projects/cleverspacev2/databases/(default)/documents'
const FN = 'https://australia-southeast1-cleverspacev2.cloudfunctions.net'
const creds = JSON.parse(readFileSync('C:/Users/Rob/kids-leaderboard/creds.json', 'utf8').replace(/^\uFEFF/, ''))
const apiKey = readFileSync('C:/Users/Rob/kids-leaderboard/src/data/firebase.js', 'utf8').match(/apiKey:\s*"([^"]+)"/)[1]

const post = async (u, b) => {
  const r = await fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })
  if (!r.ok) throw new Error(`${u} -> ${r.status} ${await r.text()}`)
  return r.json()
}
const { token } = await post(`${FN}/authLogin`, { role: 'teacher', name: creds.name, password: creds.password })
const { idToken } = await post(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${apiKey}`, { token, returnSecureToken: true })
const H = { Authorization: `Bearer ${idToken}`, 'content-type': 'application/json' }
const rest = async (path, init) => {
  const r = await fetch(`${DOCS}/${path}`, { headers: H, ...init })
  if (!r.ok) return { __status: r.status, __body: (await r.text()).slice(0, 300) }
  return r.json()
}

let pass = 0, fail = 0
const ok = (what, cond) => { if (cond) { pass++; console.log(`  ok   ${what}`) } else { fail++; console.log(`  FAIL ${what}`) } }
const eq = (what, got, want) => ok(`${what} (got ${JSON.stringify(got)})`, JSON.stringify(got) === JSON.stringify(want))

// --- arrange: the flag, scoped to this id alone, via the localStorage path ---
console.log('setting the canary flag for one synthetic id (localStorage shim)...')
const store = new Map()
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
}
localStorage.setItem('cs_write_mode', 'per-key')
localStorage.setItem('cs_write_mode_students', JSON.stringify([ID]))

// --- the real module ---
const fb = await import('../src/data/firebase.js')
  .catch(async () => import('file:///C:/Users/Rob/kids-leaderboard/src/data/firebase.js'))
await signInWithCustomToken(getAuth(), token)
console.log('signed in')
const cfg = fb.writeConfig()
eq('the app read the flag from the device override', cfg.writeMode, 'per-key')
eq('and the canary list', cfg.writeModeStudents, [ID])

// --- a starting record, written whole (no stored copy yet) ---
console.log('\nwriting the starting record (whole document, since none exists)...')
const start = {
  _migrated: true,
  profile: { tokens: 44, avatar: null },
  vocabBank: [{ word: 'liminal' }, { word: 'sanguine' }],
  dojoCards: [{ cardId: 'c1' }, { cardId: 'c2' }],
  homeworkAttempts: [{ id: 'a1' }, { id: 'a2' }, { id: 'a3' }],
  attemptResets: [{ id: 'r1' }],
  _savedAt: Date.now(),
}
fb.saveStudentFirestore(ID, start)
await new Promise((r) => setTimeout(r, 6000))
let doc = await rest(`studentData/${ID}`)
eq('the record was created', doc.__status, undefined)
eq('with every key', Object.keys(doc.fields || {}).sort(),
  ['_migrated', '_savedAt', 'attemptResets', 'dojoCards', 'homeworkAttempts', 'profile', 'vocabBank'])

// --- act: change ONE key and name it ---
console.log('\nchanging only dojoCards, and naming it...')
const next = JSON.parse(JSON.stringify(start))
next.dojoCards = [{ cardId: 'c1' }, { cardId: 'c2' }, { cardId: 'c3' }]
next._savedAt = Date.now()
fb.saveStudentFirestore(ID, next, ['dojoCards'])
await new Promise((r) => setTimeout(r, 6000))
doc = await rest(`studentData/${ID}`)
const n = (k) => (doc.fields?.[k]?.arrayValue?.values || []).length
eq('the named key was written', n('dojoCards'), 3)
eq('and the keys it did not name are untouched - vocabBank', n('vocabBank'), 2)
eq('and homeworkAttempts', n('homeworkAttempts'), 3)
eq('and attemptResets', n('attemptResets'), 1)
ok('and the profile is still there', !!doc.fields?.profile)
eq('and the profile still holds its fields', Object.keys(doc.fields?.profile?.mapValue?.fields || {}).sort(), ['avatar', 'tokens'])

// --- the real proof: a husk that names one key cannot delete the others ---
console.log('\nthe Olivia case: a husk naming one key, with everything else absent...')
const husk = { _migrated: true, dojoCards: [], _savedAt: Date.now() }
fb.saveStudentFirestore(ID, husk, ['dojoCards'])
await new Promise((r) => setTimeout(r, 6000))
doc = await rest(`studentData/${ID}`)
eq('the named key was emptied, as the caller asked', n('dojoCards'), 0)
ok('BUT the profile survived', !!doc.fields?.profile)
eq('and the vocabulary survived', n('vocabBank'), 2)
eq('and the homework survived', n('homeworkAttempts'), 3)
eq('and the attempt resets survived', n('attemptResets'), 1)
eq('so the record still has all its keys', Object.keys(doc.fields || {}).sort(),
  ['_migrated', '_savedAt', 'attemptResets', 'dojoCards', 'homeworkAttempts', 'profile', 'vocabBank'])

// --- cleanup ---
console.log('\ncleaning up...')
const d = await fetch(`${DOCS}/studentData/${ID}`, { method: 'DELETE', headers: H })
console.log('  test record deleted:', d.status === 200)
localStorage.removeItem('cs_write_mode')
console.log('  flag cleared from the shim')

console.log(`\n${pass} pass, ${fail} fail`)
process.exit(fail ? 1 : 0)
