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
  initRefusal, profileSeed, uncheckedWriteRefusal, wouldDestroyWork, lostKeys,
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

console.log(`\n${pass} pass, ${fail} fail`)
process.exit(fail ? 1 : 0)
