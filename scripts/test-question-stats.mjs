/**
 * Per-question statistics: how the school did on each question of a paper.
 *
 * Computed from the attempts already stored rather than from a counter kept as
 * answers arrive, which is what makes it true about the whole history instead
 * of only about the future. Two things have to hold for the figures to mean
 * anything, and both are tested here:
 *
 *   - an answer is marked exactly as the paper marked it. The rule used to be
 *     private to HomeworkDashboard; it is shared now, so there is one rule
 *     rather than two that can drift apart.
 *   - one attempt a student, their first. A redo is the same child answering
 *     the same question again, and counting it would weigh whoever came back
 *     most heavily into how hard the question looks.
 *
 * The functions are taken from store.js itself, because store.js cannot be
 * imported outside a browser.
 */
import fs from 'node:fs'

let pass = 0
let fail = 0
const ok = (what, cond) => { if (cond) { pass++ } else { fail++; console.log(`  FAIL  ${what}`) } }
const no = (what, cond) => ok(what, !cond)
const eq = (what, got, want) => {
  if (JSON.stringify(got) === JSON.stringify(want)) pass++
  else { fail++; console.log(`  FAIL  ${what}\n        got  ${JSON.stringify(got)}\n        want ${JSON.stringify(want)}`) }
}

const store = fs.readFileSync(new URL('../src/data/store.js', import.meta.url), 'utf8')

const fnOf = (signature) => {
  const at = store.indexOf(signature)
  if (at < 0) return ''
  const end = store.indexOf('\n}', at)
  return store.slice(at, end < 0 ? undefined : end) + '\n}'
}

const WANTED = [
  'export function isQuestionCorrect(',
  'export function isAnswered(',
  'export function getQuestionStats(',
]
const sources = WANTED.map(fnOf)
if (sources.some((s) => !s)) {
  WANTED.forEach((w, i) => { if (!sources[i]) console.log(`  FAIL  ${w} is not in store.js`) })
  console.log(`\n0 pass, ${sources.filter((s) => !s).length} fail`)
  process.exit(1)
}

/** @param {{sets: object, caches: object}} world */
const build = (world) => new Function('deps', `
  const { getImportedQuizSet, getAllStudentCaches, isWritingType } = deps
  ${sources.join('\n\n').replace(/^export /gm, '')}
  return { isQuestionCorrect, isAnswered, getQuestionStats }
`)({
  getImportedQuizSet: (id) => world.sets[id] || null,
  getAllStudentCaches: () => world.caches,
  isWritingType: (t) => t === 'writing' || t === 'free-writing' || t === 'guided-writing',
})

const mcq = (correctIndex) => ({ type: 'multiple-choice', correctIndex })

// --- the marking rule ---
{
  const { isQuestionCorrect: mark } = build({ sets: {}, caches: {} })
  ok('a multiple-choice answer matching the key is right', mark(mcq(2), 2))
  no('and one that does not is wrong', mark(mcq(2), 1))
  no('an unanswered multiple choice is not right', mark(mcq(2), -1))
  ok('multi-description marks like multiple choice', mark({ type: 'multi-description', correctIndex: 0 }, 0))

  const cloze = { type: 'dropdown-cloze', blanks: [{ correctIndex: 1 }, { correctIndex: 0 }] }
  ok('a cloze with every blank right is right', mark(cloze, [1, 0]))
  no('a cloze with one blank wrong is wrong', mark(cloze, [1, 1]))
  no('a cloze answered with a single value is wrong, not a crash', mark(cloze, 1))

  const drag = { type: 'drag-drop', correctOrder: [2, 0, 1] }
  ok('a drag question in the right order is right', mark(drag, [2, 0, 1]))
  no('and in the wrong order is wrong', mark(drag, [0, 1, 2]))

  const match = { type: 'multi-matching', matchQuestions: [{ correctExtract: 3 }, { correctExtract: 1 }] }
  ok('a matching question with both right is right', mark(match, [3, 1]))
  no('with one wrong it is wrong', mark(match, [3, 2]))

  no('a writing task is never machine-marked right', mark({ type: 'writing' }, 'an essay'))
  no('nor is a free response', mark({ type: 'free-response' }, { text: 'something' }))
  no('an unknown type is not right by default', mark({ type: 'whatever-next' }, 0))
  no('and neither is a question that is not there', mark(null, 0))
}

// --- what counts as having answered ---
{
  const { isAnswered: did } = build({ sets: {}, caches: {} })
  ok('choosing an option counts', did(0, 'multiple-choice'))
  ok('including the first option, which is index 0', did(0, 'multiple-choice'))
  no('the no-answer sentinel does not count', did(-1, 'multiple-choice'))
  no('nor does a missing answer', did(undefined, 'multiple-choice'))
  ok('one blank filled in a cloze counts as attempted', did([-1, 2], 'dropdown-cloze'))
  no('no blanks filled does not', did([-1, -1], 'dropdown-cloze'))
  ok('written words count', did('My answer.', 'writing'))
  no('whitespace does not', did('   ', 'writing'))
  ok('a free response with text counts', did({ text: 'yes' }, 'free-response'))
  no('an empty one does not', did({ text: '  ' }, 'free-response'))
}

// --- the statistics ---
const PAPER = {
  'set-1': { id: 'set-1', questions: [mcq(0), mcq(1), mcq(2)] },
}
/** Homework names the paper quizSetId; a standalone quiz names it quizId. */
const attempt = (over) => ({ quizSetId: 'set-1', ...over })
const quizAttempt = (over) => ({ quizId: 'set-1', ...over })

{
  const world = {
    sets: PAPER,
    caches: {
      a: { homeworkAttempts: [attempt({ date: '2026-11-01', answers: [0, 1, 2] })] },
      b: { homeworkAttempts: [attempt({ date: '2026-11-01', answers: [0, 9, 9] })] },
      c: { homeworkAttempts: [attempt({ date: '2026-11-01', answers: [0, 1, 9] })] },
      d: { homeworkAttempts: [attempt({ date: '2026-11-01', answers: [9, 9, 9] })] },
    },
  }
  const { questions, students } = build(world).getQuestionStats('set-1')
  eq('every student who sat the paper is counted', students, 4)
  eq('question 1: three of four right', [questions[0].correct, questions[0].seen, questions[0].pct], [3, 4, 75])
  eq('question 2: two of four', [questions[1].correct, questions[1].seen, questions[1].pct], [2, 4, 50])
  eq('question 3: one of four', [questions[2].correct, questions[2].seen, questions[2].pct], [1, 4, 25])
  eq('and each row says which question it is', questions.map((q) => q.index), [0, 1, 2])
}

{
  // The same child, twice. The second time they have learnt the answer.
  const world = {
    sets: PAPER,
    caches: {
      a: {
        homeworkAttempts: [
          attempt({ date: '2026-11-02', answers: [0, 1, 2] }),
          attempt({ date: '2026-11-01', answers: [9, 9, 9] }),
        ],
      },
    },
  }
  const { questions, students } = build(world).getQuestionStats('set-1')
  eq('a student who sat a paper twice counts once', students, 1)
  eq('and it is their FIRST attempt that counts, however they did later',
    questions.map((q) => q.correct), [0, 0, 0])
}

{
  const world = {
    sets: PAPER,
    caches: {
      a: { quizAttempts: [quizAttempt({ date: '2026-11-01', answers: [0, 1, 2] })] },
      b: { homeworkAttempts: [attempt({ date: '2026-11-01', answers: [0, 1, 2] })] },
    },
  }
  eq('a quiz attempt counts the same as a homework one',
    build(world).getQuestionStats('set-1').students, 2)
}

{
  const world = {
    sets: PAPER,
    caches: {
      a: { homeworkAttempts: [attempt({ date: '2026-11-01', answers: [0, -1, undefined] })] },
    },
  }
  const { questions } = build(world).getQuestionStats('set-1')
  eq('a question left blank is not counted as seen', questions[1].seen, 0)
  eq('so it has no percentage rather than a nought', questions[1].pct, null)
  eq('and a missing answer is the same', [questions[2].seen, questions[2].pct], [0, null])
  eq('while the one they did answer is counted', [questions[0].seen, questions[0].correct], [1, 1])
}

{
  const world = {
    sets: PAPER,
    caches: {
      a: { homeworkAttempts: [{ quizSetId: 'another-paper', date: '2026-11-01', answers: [0, 0, 0] }] },
      b: { homeworkAttempts: [attempt({ date: '2026-11-01', answers: [0, 1, 2] })] },
    },
  }
  eq('attempts at other papers are not counted', build(world).getQuestionStats('set-1').students, 1)
}

{
  const world = { sets: PAPER, caches: {} }
  const { students, questions } = build(world).getQuestionStats('set-1')
  eq('a paper nobody has sat reads as nobody, not as nothing', students, 0)
  eq('and still has a row per question', questions.length, 3)
  eq('each with no percentage', questions.map((q) => q.pct), [null, null, null])
}

{
  const world = { sets: PAPER, caches: { a: { homeworkAttempts: [attempt({ answers: [0, 1, 2] })] } } }
  eq('an attempt with no date is still counted - the field is newer than some attempts',
    build(world).getQuestionStats('set-1').students, 1)
}

{
  const world = { sets: {}, caches: {} }
  const api = build(world)
  eq('a paper that does not exist gives an empty answer, not a crash',
    api.getQuestionStats('nope'), { students: 0, questions: [] })
  eq('and so does no paper at all', api.getQuestionStats(''), { students: 0, questions: [] })
}

{
  const world = {
    sets: PAPER,
    caches: {
      a: { homeworkAttempts: [attempt({ date: '2026-11-01', answers: [0, 1, 2] })] },
      b: { quizAttempts: [quizAttempt({ date: '2026-11-01', answers: [0, 1, 2] })] },
    },
  }
  eq('a paper is found under either name it is stored by - quizSetId for homework, quizId for a quiz',
    build(world).getQuestionStats('set-1').students, 2)
}

{
  // A student whose only record of this paper is a redo still counts.
  const world = {
    sets: PAPER,
    caches: { a: { homeworkRedos: [attempt({ date: '2026-11-05', answers: [0, 1, 2] })] } },
  }
  eq('a student with only a redo is counted rather than dropped',
    build(world).getQuestionStats('set-1').students, 1)
}

{
  // First attempt, then a redo. The first is what the figures rest on.
  const world = {
    sets: PAPER,
    caches: {
      a: {
        homeworkAttempts: [attempt({ date: '2026-11-01', answers: [9, 9, 9] })],
        homeworkRedos: [attempt({ date: '2026-11-08', answers: [0, 1, 2] })],
      },
    },
  }
  const { students, questions } = build(world).getQuestionStats('set-1')
  eq('an attempt and a redo are one student', students, 1)
  eq('and the first sitting is what counts, not the redo they got right',
    questions.map((q) => q.correct), [0, 0, 0])
}

// --- the source property that keeps the two rules one rule ---
{
  const hw = fs.readFileSync(new URL('../src/pages/HomeworkDashboard.jsx', import.meta.url), 'utf8')
  no('the dashboard no longer keeps its own copy of the marking rule',
    hw.includes('function isQuestionCorrect(q, answer) {'))
  no('nor its own copy of what counts as answered',
    hw.includes('function isAnswered(answer, type) {'))
  ok('it imports them from the store instead',
    hw.includes('isQuestionCorrect, isAnswered }') || hw.includes('isQuestionCorrect,'))
  ok('and the statistics mark with the same function the paper does',
    /getQuestionStats[\s\S]{0,2500}?isQuestionCorrect\(q, answer\)/.test(store))
}

console.log(`\n${pass} pass, ${fail} fail`)
process.exit(fail ? 1 : 0)
