/**
 * The rules that decide whether a student's record may be initialised, and the
 * two code properties that have to stay true for them to mean anything.
 *
 * All of this exists because of one write, at 07:07 on 27 Nov, which emptied
 * Olivia's record: 44 homework attempts, 189 dojo cards, 34 question reports and
 * her profile, all to nothing. It was not a stale snapshot and not a merge. It
 * was initStudentData rebuilding her record from an empty shared blob, after a
 * failed read was handed to it as an empty student.
 *
 * Three things had to be wrong at once, so there are three kinds of test here:
 * the rule (initRefusal), the shape of the write that got through
 * (uncheckedWriteRefusal), and the code that produced it - asserted against the
 * source, because a pure test cannot see a backfill loop coming back.
 */
import fs from 'node:fs'
import {
  initRefusal, profileSeed, writePlan, uncheckedWriteRefusal, wouldDestroyWork, lostKeys,
} from '../src/data/writeGuard.js'

let pass = 0
let fail = 0
const ok = (what, cond) => { if (cond) { pass++ } else { fail++; console.log(`  FAIL  ${what}`) } }
const no = (what, cond) => ok(what, !cond)
const eq = (what, got, want) => {
  if (JSON.stringify(got) === JSON.stringify(want)) pass++
  else { fail++; console.log(`  FAIL  ${what}\n        got  ${JSON.stringify(got)}\n        want ${JSON.stringify(want)}`) }
}

const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8')
const firebase = read('../src/data/firebase.js')
const store = read('../src/data/store.js')

/** A function's body, from its signature to the first line-start brace. */
const bodyOf = (src, signature) => {
  const at = src.indexOf(signature)
  if (at < 0) return ''
  const end = src.indexOf('\n}', at)
  return src.slice(at, end < 0 ? undefined : end)
}

// --- initRefusal: a record that cannot be seen is not a record that is empty ---
{
  eq('a record that could not be read must not be initialised',
    initRefusal(null) !== '', true)
  eq('and undefined is the same answer, not a crash', initRefusal(undefined) !== '', true)
  ok('and the refusal explains the distinction it is drawing',
    /cannot be seen is not a record that is empty/.test(initRefusal(null)))
  // The other half, which has to keep working or no new student can ever start:
  // a read that SUCCEEDED and found nothing is a new account.
  eq('a student who genuinely has no document yet may be initialised', initRefusal({}), '')
  eq('and so may one who already has a record', initRefusal({ _migrated: true, scores: [1] }), '')
}

// --- the write that got through, by its real shape ---
{
  // Olivia's record as the server held it at 07:07:00Z on 27 Nov, by key and by
  // count, from the PITR read.
  const hers = {
    _migrated: true,
    _savedAt: 1795680181373,
    attemptResets: [{ id: 'r1' }],
    dojoCards: Array.from({ length: 189 }, (_, i) => ({ cardId: `c${i}` })),
    dojoClones: [],
    dojoKills: { total: 3 },
    explanationReports: [],
    homeworkAttempts: Array.from({ length: 44 }, (_, i) => ({ id: `a${i}` })),
    homeworkProgress: { p1: 1, p2: 2, p3: 3 },
    homeworkRedos: [],
    homeworkStarts: [{ id: 's1' }, { id: 's2' }],
    profile: { tokens: 10, avatar: 'x', unlockedAvatars: [] },
    purchases: [],
    questionReports: Array.from({ length: 34 }, (_, i) => ({ id: `q${i}` })),
    quizAttempts: [],
    scores: [],
    vocabBank: [{ word: 'liminal' }],
  }
  // And what initStudentData built and wrote over it, exactly: the intersection
  // of STUDENT_DATA_KEYS with the keys buildData() manufactures, every array
  // empty, _migrated set, _partial absent.
  const husk = {
    _migrated: true,
    _savedAt: 1795763258713,
    dojoCards: [],
    dojoClones: [],
    dojoKills: {},
    explanationReports: [],
    homeworkAttempts: [],
    homeworkStarts: [],
    purchases: [],
    questionReports: [],
    quizAttempts: [],
    scores: [],
    vocabBank: [],
  }
  eq('the husk is not marked partial, which is why the partial rule missed it',
    husk._partial, undefined)
  ok('its clock is newer than hers, so the stale-snapshot rule missed it too',
    husk._savedAt > hers._savedAt)

  // With the stored record readable, the guard stops it - and would have before
  // 30 Nov as well. This was never the branch it took.
  // Four keys actually disappeared from her document - attemptResets,
  // homeworkProgress, homeworkRedos and profile - but homeworkRedos held an
  // empty array, so losing it lost her nothing and the rule deliberately does
  // not count it. The three it does name are the three that held something.
  eq('the keys the husk would have deleted are named',
    lostKeys(hers, husk).sort(),
    ['attemptResets', 'homeworkProgress', 'profile'])
  eq('and an empty array that vanished is not counted against the write',
    lostKeys(hers, husk).includes('homeworkRedos'), false)
  ok('a readable stored record refuses the husk', !!wouldDestroyWork(hers, husk))

  // The branch it DID take: the read had failed, so there was no stored record,
  // and the tab had never written hers. That is now a refusal.
  ok('and with no stored record and no history, the husk is refused too',
    !!uncheckedWriteRefusal(husk, null))
  ok('and the refusal says there was nothing to check it against',
    /nothing to check this write against/.test(uncheckedWriteRefusal(husk, null)))

  // The same husk against what the tab had written earlier in the session.
  ok('and against the real record this tab last wrote, it is refused on the keys',
    /does not mention/.test(uncheckedWriteRefusal(husk, hers)))
}

// --- the code properties the rules rest on ---
{
  const load = bodyOf(firebase, 'export async function loadStudentFirestore')
  ok('loadStudentFirestore exists to be checked', load.length > 0)
  ok('a failed read answers null rather than an empty record',
    /catch[\s\S]*return null/.test(load))
  ok('and it does not cache an invented empty record on the way out',
    /catch[\s\S]*delete _studentCache\[studentId\]/.test(load))
  no('and the old line that cached one is gone',
    /catch[\s\S]*_studentCache\[studentId\] = \{\}/.test(load))
  // A tab that cannot read a record still listens for it, which is what lets it
  // recover without the student reloading the page.
  ok('and it still attaches the listener so the tab can heal itself',
    /catch[\s\S]*startStudentListener\(studentId\)/.test(load))
  // The success path must keep BOTH answers: {} for a student with no document.
  ok('a successful read of nothing still answers with an empty record',
    /else \{\s*\n\s*_studentCache\[studentId\] = \{\}/.test(load))
}
{
  const init = bodyOf(store, 'export async function initStudentData')
  ok('initStudentData exists to be checked', init.length > 0)
  ok('it asks initRefusal before it does anything else', init.indexOf('initRefusal') < init.indexOf('_migrated'))
  ok('and returns without writing when the record could not be read',
    /initRefusal[\s\S]*return null/.test(init))
  // The backfill is the thing that built the husk. It must not come back.
  no('it no longer rebuilds the record from the shared legacy arrays',
    /getStudentDataKeys\(\)/.test(init))
  no('and no longer reads a shared array by key at all',
    /shared\s*=\s*data\[key\]/.test(init))
  no('and never assigns a whole key from the shared blob',
    /sData\[key\]\s*=/.test(init))
  // What it is still allowed to do: add a profile that is missing.
  ok('it may still seed a profile for a student who has none',
    /if \(studentProfile && !sData\.profile\)/.test(init))
  ok('and it still marks the record migrated', /sData\._migrated = true/.test(init))
}
{
  // initStudentData runs on every student login, so "additive only" is not a
  // nicety - it is the property that makes that safe. Asserted as the absence of
  // any delete or whole-key overwrite in the function.
  const init = bodyOf(store, 'export async function initStudentData')
  no('it deletes nothing from the record', /delete sData/.test(init))
  no('and does not replace the record wholesale', /sData = \{/.test(init))
}
{
  // migrateAllStudents calls initStudentData for all 87 students in a loop. A
  // null answer there must be skipped, not fed into the reconcile, or one
  // unreadable record becomes a crash halfway through the school.
  const all = bodyOf(store, 'export async function migrateAllStudents')
  ok('the bulk migration skips a student whose record could not be read',
    /sData === null/.test(all))
}


// --- profileSeed: the balances of the two students whose profile is still gone ---
{
  const KEYS = ['tokens', 'tokensEarned', 'coinsSpent', 'bonusCoins', 'avatar', 'unlockedAvatars']
  // EvelynC's roster entry, by her real figures.
  const roster = {
    tokens: 27, tokensEarned: 27, coinsSpent: 0, bonusCoins: 6380,
    avatar: null, unlockedAvatars: [],
    name: 'EvelynC', yearGroup: '5', orgId: 'x', approved: true,
  }
  const seed = profileSeed(roster, KEYS)
  eq('a seeded profile carries the balances the roster holds',
    seed, { tokens: 27, tokensEarned: 27, coinsSpent: 0, bonusCoins: 6380, avatar: null, unlockedAvatars: [] })
  no('and nothing that is not a profile field', 'name' in seed || 'yearGroup' in seed || 'approved' in seed)

  // The purchase that would have emptied her. An empty profile is the bug: the
  // roster figure is not in hand, so the subtraction starts from zero.
  const buy = (profile, price) => { profile.bonusCoins = (profile.bonusCoins || 0) - price; return profile }
  eq('buying from an EMPTY profile would have left her owing coins',
    buy({}, 250).bonusCoins, -250)
  eq('buying from a seeded profile takes the price off what she actually has',
    buy(profileSeed(roster, KEYS), 250).bonusCoins, 6130)

  // A value of 0 or null must survive the seed, or a student who has spent
  // nothing looks like a student whose field is missing.
  eq('a zero is seeded rather than skipped', profileSeed({ coinsSpent: 0 }, ['coinsSpent']), { coinsSpent: 0 })
  eq('and so is a null', profileSeed({ avatar: null }, ['avatar']), { avatar: null })
  eq('a roster that does not exist seeds nothing rather than throwing', profileSeed(null, KEYS), {})
  eq('and neither does a student missing from it', profileSeed(undefined, KEYS), {})
  eq('no keys asked for means nothing seeded', profileSeed(roster, []), {})
  eq('and no key list at all is not a crash', profileSeed(roster, undefined), {})
}
{
  const prof = bodyOf(store, 'function mutateStudentProfile')
  ok('mutateStudentProfile exists to be checked', prof.length > 0)
  no('it no longer starts a missing profile from an empty object',
    prof.includes('if (!sData.profile) sData.profile = {}'))
  ok('it seeds a missing profile from the roster instead',
    prof.includes('profileSeed(roster, getStudentProfileKeys())'))
  ok('and it seeds before it reads the before-state, not after',
    prof.indexOf('profileSeed') < prof.indexOf('const before'))
  ok('and before it runs the change', prof.indexOf('profileSeed') < prof.indexOf('mutateFn('))
}


// --- writePlan: a write that names its keys cannot destroy the ones it does not ---
{
  const ON = { writeMode: 'per-key', writeModeStudents: [] }
  const OFF = { writeMode: 'whole-document', writeModeStudents: [] }
  const stored = { _migrated: true, profile: { tokens: 1 }, dojoCards: [1], homeworkAttempts: [1] }
  const plan = (o) => writePlan({ changedKeys: ['dojoCards'], stored, parts: 0, config: ON, studentId: '1', ...o })

  eq('a named key with everything in order is written on its own',
    plan().mode, 'per-key')
  eq('and only that key', plan().keys, ['dojoCards'])
  eq('the flag off means the document is replaced, as it always was',
    plan({ config: OFF }).mode, 'whole-document')
  eq('and no config at all is the same', plan({ config: undefined }).mode, 'whole-document')
  eq('and a missing config object is not a crash', writePlan().mode, 'whole-document')

  // Each fallback, and each one is a correctness requirement rather than caution.
  eq('no stored record means the document must be created whole',
    plan({ stored: null }).mode, 'whole-document')
  eq('and an empty stored record counts as none', plan({ stored: {} }).mode, 'whole-document')
  ok('and it says why', /created whole/.test(plan({ stored: null }).why))
  eq('a record that needs overflow parts is written whole',
    plan({ parts: 2 }).mode, 'whole-document')
  eq('and so is one whose stored copy already has them',
    plan({ stored: { ...stored, _overflow: { parts: 2, bytes: 9 } } }).mode, 'whole-document')
  ok('because a field update would leave the manifest pointing at the wrong chunks',
    /manifest/.test(plan({ stored: { ...stored, _overflow: { parts: 1, bytes: 1 } } }).why))
  eq('a caller that says nothing gets the old behaviour, not a write of nothing',
    plan({ changedKeys: undefined }).mode, 'whole-document')
  eq('and an empty list is the same', plan({ changedKeys: [] }).mode, 'whole-document')

  // Bookkeeping keys are never written on their own: _savedAt rides along with
  // the real keys, and a write that claimed only _migrated would name nothing.
  eq('a list of only bookkeeping keys is not a per-key write',
    plan({ changedKeys: ['_migrated', '_savedAt'] }).mode, 'whole-document')
  eq('and bookkeeping is stripped out of a mixed list',
    plan({ changedKeys: ['dojoCards', '_savedAt'] }).keys, ['dojoCards'])
  eq('a repeated key is named once',
    plan({ changedKeys: ['dojoCards', 'dojoCards'] }).keys, ['dojoCards'])
  eq('rubbish in the list is dropped',
    plan({ changedKeys: ['dojoCards', '', null, 7, undefined] }).keys, ['dojoCards'])

  // The canary, which is how this gets proved on one account before the school.
  const CANARY = { writeMode: 'per-key', writeModeStudents: ['42'] }
  eq('a canary list limits per-key writes to those students',
    plan({ config: CANARY, studentId: '42' }).mode, 'per-key')
  eq('and everybody else keeps the old path',
    plan({ config: CANARY, studentId: '99' }).mode, 'whole-document')
  eq('and the id is compared as a string, since roster ids are strings',
    plan({ config: CANARY, studentId: 42 }).mode, 'per-key')
}
{
  // The thing this is all for, as a test: Olivia's husk, written per-key.
  const hers = {
    _migrated: true, profile: { tokens: 10 }, vocabBank: [{ word: 'liminal' }],
    attemptResets: [{ id: 'r1' }], homeworkProgress: { a: 1 },
    homeworkAttempts: Array.from({ length: 44 }, (_, i) => ({ id: 'a' + i })),
    dojoCards: Array.from({ length: 189 }, (_, i) => ({ cardId: 'c' + i })),
  }
  // The husk named only what it actually touched.
  const plan = writePlan({
    changedKeys: ['homeworkAttempts', 'dojoCards'],
    stored: hers, parts: 0,
    config: { writeMode: 'per-key', writeModeStudents: [] }, studentId: '57912134',
  })
  eq('her write would have touched two keys', plan.keys.sort(), ['dojoCards', 'homeworkAttempts'])
  for (const safe of ['profile', 'vocabBank', 'attemptResets', 'homeworkProgress']) {
    no('and ' + safe + ' would not have been in the write at all', plan.keys.includes(safe))
  }
}
{
  // The hazard in the acting code, asserted on the source: a key named but not
  // supplied becomes a field deletion, so the one caller that might not have a
  // profile to write must not name it unconditionally.
  const init = bodyOf(store, 'export async function initStudentData')
  ok('initStudentData only names profile when it actually seeded one',
    /seededProfile \? \['profile'\] : undefined/.test(init))
  const fb = read('../src/data/firebase.js')
  ok('the per-key path warns before it deletes a key it was told about',
    /was named as changed but is absent/.test(fb))
  ok('there is one place that decides how writes are made',
    /export function writeConfig/.test(fb))
}
{
  // Every mutation helper names its key.
  const arr = bodyOf(store, 'function mutateStudentArray')
  ok('mutateStudentArray names the one key it changed',
    /saveStudentData\(studentId, sData, \[key\]\)/.test(arr))
  ok('and so does the stand-in record it builds when nothing has loaded',
    /saveStudentData\(studentId, fresh, \[key\]\)/.test(arr))
  const prof = bodyOf(store, 'function mutateStudentProfile')
  ok('mutateStudentProfile names profile', /saveStudentData\(studentId, sData, \['profile'\]\)/.test(prof))
  const save = bodyOf(store, 'function saveStudentData')
  ok('and saveStudentData passes the list on to the Firestore layer',
    /saveStudentFirestore\(studentId, sData, changedKeys\)/.test(save))
}


// --- the scoped guard: refusals judge only what the write will touch ---
{
  // This is the bug the live integration test found, as a unit test. A write
  // that names one key was being refused for "not mentioning" the others, which
  // blocked exactly the writes per-key mode exists to make safe.
  const stored = {
    _migrated: true,
    profile: { tokens: 10 },
    vocabBank: [{ word: 1 }, { word: 2 }],
    attemptResets: [{ id: 1 }],
    homeworkAttempts: [{ id: 1 }, { id: 2 }, { id: 3 }],
    dojoCards: [{ cardId: 1 }],
  }
  // The husk: it names dojoCards and carries nothing else.
  const husk = { _migrated: true, dojoCards: [], _savedAt: 2 }

  ok('unscoped, a husk over a full record is refused - as it must be',
    !!wouldDestroyWork(stored, husk))
  eq('scoped to the one key it names, it is allowed, because that is all it can touch',
    wouldDestroyWork(stored, husk, ['dojoCards']), '')

  // Inside the scope the refusals are unchanged and still do their job.
  ok('a named key whose value is missing is still refused - that is a deletion',
    !!wouldDestroyWork(stored, { _savedAt: 2 }, ['profile']))
  ok('and the refusal names it', /profile/.test(wouldDestroyWork(stored, { _savedAt: 2 }, ['profile'])))
  ok('a named work array that shrinks is still refused - that is Hannah',
    !!wouldDestroyWork(stored, { homeworkAttempts: [{ id: 1 }], _savedAt: 2 }, ['homeworkAttempts']))
  ok('and it reports the numbers',
    /homeworkAttempts would go from 3 to 1/.test(
      wouldDestroyWork(stored, { homeworkAttempts: [{ id: 1 }], _savedAt: 2 }, ['homeworkAttempts'])))
  eq('a named work array that grows is allowed',
    wouldDestroyWork(stored, { homeworkAttempts: [1, 2, 3, 4], _savedAt: 2 }, ['homeworkAttempts']), '')

  // A key outside the scope is nobody’s business, however it looks.
  eq('work missing from a record is ignored when that key is out of scope',
    wouldDestroyWork(stored, { dojoCards: [1, 2], _savedAt: 2 }, ['dojoCards']), '')
  eq('an empty scope falls back to judging the whole record',
    wouldDestroyWork(stored, husk, []) === '', false)
  eq('and so does a scope that is not an array',
    wouldDestroyWork(stored, husk, 'dojoCards') === '', false)

  // The stale-snapshot rule is about the record as a whole and is not scoped:
  // a snapshot an hour behind is stale whatever subset of it is being written.
  ok('a stale snapshot is still refused inside a scope',
    /behind the stored record/.test(
      wouldDestroyWork({ ...stored, _savedAt: 60000 }, { ...stored, _savedAt: 2000 }, ['dojoCards'])))
}
{
  // The acting code, on the source: the plan has to be decided before the
  // refusals run, or the scope cannot reach them.
  const fb = read('../src/data/firebase.js')
  const at = (s) => fb.indexOf(s)
  ok('the write plan is decided before the refusals are asked',
    at('const plan = writePlan(') < at('const refusal = wouldDestroyWork(stored, snapshot, scope)'))
  ok('and the refusals are given the scope',
    fb.includes('wouldDestroyWork(stored, snapshot, scope)'))
  ok('the flag is not read from appData/core, which cannot take a new field',
    !fb.includes('_cache?.writeMode'))
  ok('it is a device override over a compiled default',
    fb.includes('WRITE_MODE_DEFAULT') && fb.includes("localStorage.getItem('cs_write_mode')"))
  eq('and the default is the old behaviour',
    /const WRITE_MODE_DEFAULT = 'whole-document'/.test(fb), true)
  // The reason the flag is not a Firestore field, recorded where somebody would
  // otherwise add one: appData/core is full, in the index sense.
  ok('the core chunk carries a warning about the index-entry ceiling',
    /index-entry count/.test(fb) && /40,000 index/.test(fb))
  no('and the flag keys are not declared on it',
    /core: \[[^\]]*writeModeStudents/.test(fb))
}
const sq = String.fromCharCode(39)

// --- the rollout is observable, and only during the rollout ---
{
  // Reading network payloads to find out which mode a write took is not a
  // workable way to run a staged rollout, so the write path says so itself.
  // It stays silent for every student who is not in the rollout.
  const fb = read('../src/data/firebase.js')

  ok('the write path reports which mode it chose',
    fb.includes('write is ${plan.mode}'))
  ok('and when it falls back it reports the reason writePlan gave',
    fb.includes('instead of per-key, because ${plan.why}'))
  ok('the log is gated on the configured mode, so an ordinary session logs nothing',
    fb.includes("if (cfg.writeMode === " + sq + "per-key" + sq + ") {"))
  ok('the config is read once and the same value is used for the plan and the log',
    fb.includes('const cfg = writeConfig()')
    && fb.includes('config: cfg')
    && !fb.includes('config: writeConfig()'))
  ok('it is console.info, not an error or a warning - nothing is wrong when it fires',
    fb.includes('console.info(`Firestore: ${studentId} write is'))
}
console.log(`\n${pass} pass, ${fail} fail`)
process.exit(fail ? 1 : 0)
