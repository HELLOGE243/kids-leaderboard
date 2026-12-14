/**
 * How a short written answer gets its mark, tested without a model or a network.
 *
 *   node scripts/test-short-answer.mjs
 *
 * The cases worth testing hardest are the ones the old code got silently
 * wrong: a question with no model answer, and a reply that did not come back.
 * Both used to end as "nought out of one" with nobody told.
 */
import fs from 'node:fs'
import * as S from '../src/data/shortAnswer.js'

let pass = 0
const fails = []

function ok(name, cond, detail) {
  if (cond) { pass++; console.log(`pass  ${name}`) } else {
    fails.push(name + (detail ? ` - ${detail}` : ''))
    console.log(`FAIL  ${name}${detail ? ` - ${detail}` : ''}`)
  }
}
function eq(name, got, want) {
  ok(`${name} (got ${JSON.stringify(got)})`, JSON.stringify(got) === JSON.stringify(want))
}

const short = (extra = {}) => ({ type: 'free-response', text: 'Why?', ...extra })
const wrote = (t) => ({ text: t })

// --- what a question is worth -------------------------------------------

eq('a short answer is one mark unless it says otherwise', S.marksFor(short()), 1)
eq('two marks where the teacher said two', S.marksFor(short({ marks: 2 })), 2)
eq('nought marks is still one', S.marksFor(short({ marks: 0 })), 1)
eq('rubbish is one', S.marksFor(short({ marks: 'two' })), 1)
eq('no question at all is one', S.marksFor(null), 1)

// --- clamping -----------------------------------------------------------

eq('a mark inside the range is kept', S.clampScore(1, 2), 1)
eq('a model that awarded five out of two is held to two', S.clampScore(5, 2), 2)
eq('a negative mark cannot subtract from the paper', S.clampScore(-3, 2), 0)
eq('a fractional mark is rounded', S.clampScore(1.4, 2), 1)
eq('a mark that is not a number is nought', S.clampScore('lots', 2), 0)

// --- which answers need what --------------------------------------------

const paper = [
  { type: 'multiple-choice' },
  short({ modelAnswer: 'Because it was raining.' }),
  short({ modelAnswer: '' }),
  short({ modelAnswer: 'Three.' }),
  { type: 'writing' },
]
const answers = [0, wrote('It rained'), wrote('Dunno'), wrote(''), 'an essay']
const plan = S.markingPlan(paper, answers)

eq('only the short answers somebody wrote are marked', plan.toMark, [1, 2])
eq('the one with no model answer needs one written', plan.needModel, [2])
eq('an empty answer is neither marked nor queued', plan.blank, [3])

eq('a multiple-choice paper has nothing to mark here',
  S.markingPlan([{ type: 'multiple-choice' }], [0]).toMark, [])
eq('no paper at all plans nothing', S.markingPlan(null, null).toMark, [])
eq('whitespace is not an answer',
  S.markingPlan([short({ modelAnswer: 'x' })], [wrote('   ')]).blank, [0])

// A model answer found elsewhere - written earlier for this paper and shared -
// counts, so the second student to hand in does not pay to write it again.
eq('a model answer already written for the paper counts as having one',
  S.markingPlan([short({ modelAnswer: '' })], [wrote('something')],
    { 0: 'The shared one.' }).needModel, [])
eq('and a blank shared one does not',
  S.markingPlan([short({ modelAnswer: '' })], [wrote('something')],
    { 0: '   ' }).needModel, [0])

// --- filing one answer ---------------------------------------------------

eq('nothing written is filed as nothing written',
  S.settleAnswer(short(), wrote(''), null), { text: '' })

eq('a mark that came back is filed with its comment',
  S.settleAnswer(short({ marks: 2 }), wrote('An answer'), { score: 2, comment: 'Well put.' }),
  { text: 'An answer', score: 2, comment: 'Well put.' })

eq('a mark over the maximum is held to it',
  S.settleAnswer(short({ marks: 1 }), wrote('An answer'), { score: 4, comment: '' }).score, 1)

// The case the whole change is for.
eq('a reply that never came is queued, not scored nought and forgotten',
  S.settleAnswer(short(), wrote('An answer'), null),
  { text: 'An answer', score: 0, needsMarking: true })
eq('a reply with no score in it is queued too',
  S.settleAnswer(short(), wrote('An answer'), { comment: 'Hmm' }),
  { text: 'An answer', score: 0, needsMarking: true })
eq('and a score that is not a number is queued',
  S.settleAnswer(short(), wrote('An answer'), { score: 'two' }),
  { text: 'An answer', score: 0, needsMarking: true })

eq('a mark given against the AI’s own model answer says so',
  S.settleAnswer(short(), wrote('An answer'), { score: 1, comment: 'Yes.' }, { by: 'ai' }),
  { text: 'An answer', score: 1, comment: 'Yes.', modelBy: 'ai' })
ok('a mark against the teacher’s model answer carries no such note',
  S.settleAnswer(short(), wrote('An answer'), { score: 1 }, { by: 'teacher' }).modelBy === undefined)

// --- what a screen should draw -------------------------------------------

eq('nothing written is blank', S.statusOf(short(), wrote('')).state, 'blank')
eq('a marked answer is marked',
  S.statusOf(short(), { text: 'a', score: 1, comment: 'Good' }).state, 'marked')
eq('and says the AI marked it',
  S.statusOf(short(), { text: 'a', score: 1 }).by, 'ai')
eq('an AI model answer is named as one',
  S.statusOf(short(), { text: 'a', score: 1, modelBy: 'ai' }).by, 'ai-model-answer')
eq('a flagged answer is queued',
  S.statusOf(short(), { text: 'a', score: 0, needsMarking: true }).state, 'queued')

// An answer filed before any of this existed: written, no score, no flag.
eq('an answer from before this change is queued rather than left at nought',
  S.statusOf(short(), { text: 'a' }).state, 'queued')

// --- the teacher always wins ---------------------------------------------

const teacherMark = { score: 2, comment: 'Actually right.' }
eq('a teacher’s mark replaces the model’s',
  S.statusOf(short({ marks: 2 }), { text: 'a', score: 0, comment: 'No.' }, teacherMark),
  { state: 'marked', score: 2, marks: 2, comment: 'Actually right.', by: 'teacher' })
eq('a teacher’s mark takes an answer off the queue',
  S.statusOf(short(), { text: 'a', needsMarking: true }, { score: 1 }).state, 'marked')
eq('a teacher’s mark is held to the marks available',
  S.statusOf(short({ marks: 1 }), { text: 'a' }, { score: 9 }).score, 1)
eq('a teacher mark with no score in it does not count',
  S.statusOf(short(), { text: 'a', score: 1 }, { comment: 'typed nothing' }).by, 'ai')
eq('and a teacher cannot mark an answer that was never written',
  S.statusOf(short(), wrote(''), { score: 1 }).state, 'blank')

// --- scoring --------------------------------------------------------------

eq('a blank answer scores nothing', S.scoreOf(short(), wrote('')), 0)
eq('a queued answer scores nothing yet',
  S.scoreOf(short(), { text: 'a', needsMarking: true }), 0)
eq('a marked answer scores its mark',
  S.scoreOf(short({ marks: 2 }), { text: 'a', score: 2 }), 2)
eq('a teacher’s mark is what is counted',
  S.scoreOf(short({ marks: 2 }), { text: 'a', score: 0 }, { score: 2 }), 2)

// --- how many are waiting on a teacher -----------------------------------

const waiting = [
  short(),                       // 0: queued
  short(),                       // 1: marked by the model
  short(),                       // 2: nothing written
  { type: 'multiple-choice' },   // 3: not ours
  short(),                       // 4: queued, but a teacher has done it
]
const waitingAnswers = [
  { text: 'a', needsMarking: true },
  { text: 'b', score: 1 },
  { text: '' },
  0,
  { text: 'e', needsMarking: true },
]
eq('two are waiting, and the one a teacher has marked is not',
  S.countPending(waiting, waitingAnswers, (i) => (i === 4 ? { score: 1 } : null)), 1)
eq('with nobody marking, both are waiting',
  S.countPending(waiting, waitingAnswers, () => null), 2)
eq('a paper with no short answers has none waiting',
  S.countPending([{ type: 'multiple-choice' }], [0], () => null), 0)
eq('no paper has none waiting', S.countPending(null, null, null), 0)

// --- the wiring, asserted against the source ----------------------------
//
// store.js cannot be imported here - it pulls in Firestore, which needs a
// browser - and every fault below is one a pure test cannot see: the logic
// above would pass in full while the mark never reached the student's score.
// So these read the source, the way test-student-init.mjs does.

// Line endings normalised: these files are CRLF and the patterns below are
// written with \n. Left alone, a pattern spanning a line break would simply
// stop matching, which reads as a wiring fault that is not there.
const read = (f) => fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n')
const store = read('src/data/store.js')
const fb = read('src/data/firebase.js')
const rules = read('firestore.rules')
const ai = read('src/utils/aiChat.js')

ok('the marks are synced with the shared content, not left in this browser',
  /content:\s*\[[^\]]*'shortAnswerMarks'/.test(fb))
ok('and a teacher is allowed to write them',
  /teacherMayUpdate[\s\S]{0,240}'shortAnswerMarks'/.test(rules))
ok('deleting an attempt takes its short-answer mark with it',
  /data\.shortAnswerMarks = \(data\.shortAnswerMarks \|\| \[\]\)\.filter\(m => !removedAttemptIds/.test(store))

/**
 * The body of one exported function, cut at the next export.
 *
 * Written because the obvious regex for "this function calls that" is a lie:
 * a lazy [\s\S]*? between the function's name and the call it is supposed to
 * make will happily run past the end of the function and match the call in the
 * next one. The first draft of the two assertions below did exactly that, and
 * passed with the call deleted.
 */
function bodyOf(src, name) {
  const at = src.indexOf(`export function ${name}(`)
  if (at < 0) return ''
  const next = src.indexOf('\nexport ', at + 1)
  return src.slice(at, next < 0 ? src.length : next)
}

// The mark is part of the score, not a note beside it. Without this call the
// teacher's mark is stored and the student's total never moves.
ok('saving a mark rescores the paper it belongs to',
  bodyOf(store, 'saveShortAnswerMark').includes('applyWritingMarkToAttempt(attemptId, studentId)'))
ok('and taking one off rescores it too',
  bodyOf(store, 'clearShortAnswerMark').includes('applyWritingMarkToAttempt('))
ok('the body-slicing the two checks above rely on actually finds a body',
  bodyOf(store, 'saveShortAnswerMark').length > 200
  && !bodyOf(store, 'saveShortAnswerMark').includes('clearShortAnswerMark'))

// Scoring must go through this module, or there are two copies of the rule.
ok('the paper scores a short answer through shortAnswer.js',
  /free-response'\) return SA\.scoreOf\(q, answer, writingMark\)/.test(store))

// Both of these looked the mark up with getWritingMark, which returns nothing
// for a short answer - so a teacher's mark would have been silently ignored
// everywhere a paper is re-scored.
ok('marking a paper asks for whichever kind of mark the question takes',
  /const mark = \(i\) => \(attemptId \? teacherMarkFor\(attemptId, i, questions\?\.\[i\]\) : null\)/.test(store))
ok('and so does re-scoring one after an answer is changed',
  /const mark = teacherMarkFor\(attempt\.id, i, q\)/.test(store))

// The queue is only a queue if something fills it.
ok('an answer the assistant left out of its reply is skipped, not scored nought',
  /if \(!got\) continue[\s\S]{0,200}if \(!Number\.isFinite\(score\)\) continue/.test(ai))
ok('a model answer is only kept where the question had none',
  /written && needsModel\(it\) \? \{ modelAnswer: written \}/.test(ai))
ok('the assistant is told to leave out what it cannot see',
  /Leave that question out of your reply entirely/.test(ai))

// One model answer per question per paper, not one per child.
ok('an AI model answer is published for the paper rather than kept per student',
  /export function saveSharedModelAnswer\(/.test(store))
ok('and it is fingerprinted, so a reworded question drops its old one',
  /model_\$\{explanationKey\(question, questionIndex\)\}[\s\S]{0,200}fp: questionFingerprint\(question\)/.test(store))

console.log(`\n${pass} pass, ${fails.length} fail`)
if (fails.length) {
  console.log(fails.map((f) => `  - ${f}`).join('\n'))
  process.exit(1)
}
