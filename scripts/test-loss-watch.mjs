/**
 * The server-side watcher that notices a write has taken something away.
 *
 * Every case here is drawn from a real record. Five students have been damaged
 * since 22 Nov and all five were found by a child noticing, so the tests are
 * written as "would this have told us" rather than as inputs and outputs.
 */
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { describeLoss, WORK_KEYS } = require('../functions/lossWatch.js')

let pass = 0
let fail = 0
const ok = (what, cond) => { if (cond) { pass++ } else { fail++; console.log(`  FAIL  ${what}`) } }
const no = (what, cond) => ok(what, !cond)
const eq = (what, got, want) => {
  if (JSON.stringify(got) === JSON.stringify(want)) pass++
  else { fail++; console.log(`  FAIL  ${what}\n        got  ${JSON.stringify(got)}\n        want ${JSON.stringify(want)}`) }
}
const arr = (n, p = 'x') => Array.from({ length: n }, (_, i) => ({ id: `${p}${i}` }))

// --- Olivia, 27 Nov 07:07:41Z, the one write we could date to the minute ---
{
  const before = {
    _migrated: true,
    _savedAt: 1795680181373,
    attemptResets: arr(1, 'r'),
    dojoCards: arr(189, 'c'),
    dojoClones: [],
    dojoKills: { total: 3 },
    explanationReports: [],
    homeworkAttempts: arr(44, 'a'),
    homeworkProgress: arr(3, 'p'),
    homeworkRedos: [],
    homeworkStarts: arr(2, 's'),
    profile: { tokens: 10, avatar: null, unlockedAvatars: [] },
    purchases: [],
    questionReports: arr(34, 'q'),
    quizAttempts: [],
    scores: [],
    vocabBank: [{ word: 'liminal' }],
  }
  const after = {
    _migrated: true,
    _savedAt: 1795763258713,
    dojoCards: [], dojoClones: [], dojoKills: {}, explanationReports: [],
    homeworkAttempts: [], homeworkStarts: [], purchases: [],
    questionReports: [], quizAttempts: [], scores: [], vocabBank: [],
  }
  const loss = describeLoss(before, after)
  ok('the write that emptied Olivia is reported at all', !!loss)
  eq('and it is called damage, not a shrink', loss.severity, 'damage')
  eq('and it names every key the write deleted',
    loss.lostKeys.sort(), ['attemptResets', 'homeworkProgress', 'profile'])
  const by = Object.fromEntries(loss.shrunk.map((s) => [s.key, s.lost]))
  eq('and counts the dojo cards that went', by.dojoCards, 189)
  eq('and the homework attempts', by.homeworkAttempts, 44)
  eq('and the question reports', by.questionReports, 34)
  ok('and the summary is readable by somebody at eight in the morning',
    /dojoCards 189 -> 0/.test(loss.summary) && /key\(s\) deleted/.test(loss.summary))
}

// --- Hannah, 23 Nov: the loss that never touched zero ---
{
  // This is the shape the browser guard was structurally unable to see, because
  // it asked whether an array had reached exactly none.
  const before = { homeworkAttempts: arr(25), dojoCards: arr(40, 'c'), vocabBank: arr(40, 'v'), profile: { tokens: 1 } }
  const after = { homeworkAttempts: arr(1), dojoCards: arr(13, 'c'), vocabBank: [], profile: { tokens: 1 } }
  const loss = describeLoss(before, after)
  ok('work that shrinks without reaching none is still reported', !!loss)
  eq('and it is damage', loss.severity, 'damage')
  eq('no key was deleted in her case, and none is claimed', loss.lostKeys, [])
  const by = Object.fromEntries(loss.shrunk.map((s) => [s.key, `${s.from}->${s.to}`]))
  eq('her attempts are reported as 25 to 1', by.homeworkAttempts, '25->1')
  eq('and her vocabulary as 40 to 0', by.vocabBank, '40->0')
}

// --- a record deleted outright: Sean Zheng has no document at all ---
{
  const before = { homeworkAttempts: arr(12), profile: { tokens: 5 } }
  const loss = describeLoss(before, null)
  eq('a deleted document is its own severity', loss.severity, 'deleted')
  ok('and says what it was holding when it went', /homeworkAttempts/.test(loss.summary))
  eq('a deleted document that held nothing is not worth waking anyone for',
    describeLoss({ _savedAt: 1, homeworkAttempts: [] }, null), null)
}

// --- what must NOT be reported, or the alerts get ignored and stop working ---
{
  const rec = { homeworkAttempts: arr(3), dojoCards: arr(5, 'c'), profile: { tokens: 1 } }
  eq('an unchanged record is silent', describeLoss(rec, { ...rec }), null)
  eq('a record that only grows is silent',
    describeLoss(rec, { ...rec, homeworkAttempts: arr(4) }), null)
  eq('a new record with nothing before it is silent', describeLoss(null, rec), null)
  eq('and so is a brand-new student', describeLoss(undefined, rec), null)
  // Bookkeeping the storage layer owns. _overflow in particular is SUPPOSED to
  // vanish when a record shrinks back under a megabyte.
  eq('the overflow manifest disappearing is not a loss',
    describeLoss({ ...rec, _overflow: { parts: 2 } }, rec), null)
  eq('and neither is the clock moving', describeLoss({ ...rec, _savedAt: 9 }, { ...rec, _savedAt: 10 }), null)
  // An empty key vanishing takes nothing with it.
  eq('an empty array whose key disappears is not a loss',
    describeLoss({ ...rec, dojoClones: [] }, rec), null)
}

// --- a teacher's legitimate edit is reported, but quietly ---
{
  // Clearing one paper so a student can sit it again. Real, allowed, and worth
  // a line in a log rather than an alarm.
  const before = { homeworkAttempts: arr(8), profile: { tokens: 1 } }
  const loss = describeLoss(before, { homeworkAttempts: arr(7), profile: { tokens: 1 } })
  ok('a single attempt removed is noticed', !!loss)
  eq('but it is not called damage', loss.severity, 'suspicious')
  // Five or more pieces of work in one write is past anything a teacher does
  // one paper at a time.
  eq('five pieces of work going at once is damage',
    describeLoss({ homeworkAttempts: arr(10) }, { homeworkAttempts: arr(5) }).severity, 'damage')
  // A non-work key shrinking on its own is the mildest thing this reports.
  eq('a non-work map losing a field is only a shrink',
    describeLoss({ homeworkProgress: { a: 1, b: 2 } }, { homeworkProgress: { a: 1 } }).severity, 'shrunk')
}

// --- the shape of the thing, so the trigger can rely on it ---
{
  const loss = describeLoss({ homeworkAttempts: arr(5), profile: { a: 1 } }, { homeworkAttempts: arr(1) })
  eq('lostKeys is always an array', Array.isArray(loss.lostKeys), true)
  eq('shrunk is always an array', Array.isArray(loss.shrunk), true)
  eq('every shrink entry carries the numbers', Object.keys(loss.shrunk[0]).sort(), ['from', 'key', 'lost', 'to'])
  eq('summary is always a string', typeof loss.summary, 'string')
  ok('the work keys cover every array a student fills',
    ['homeworkAttempts', 'dojoCards', 'vocabBank', 'questionReports', 'quizAttempts', 'scores']
      .every((k) => WORK_KEYS.includes(k)))
  // Garbage in must not throw: this runs inside a Firestore trigger, and a
  // watcher that crashes takes the leaderboard write down with it.
  for (const [b, a] of [[1, 2], ['x', 'y'], [[], []], [{}, {}], [null, null], [undefined, undefined]]) {
    ok(`describeLoss survives ${JSON.stringify(b)} -> ${JSON.stringify(a)}`,
      describeLoss(b, a) === null || typeof describeLoss(b, a) === 'object')
  }
}

console.log(`\n${pass} pass, ${fail} fail`)
process.exit(fail ? 1 : 0)
