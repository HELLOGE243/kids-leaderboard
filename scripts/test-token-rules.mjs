/**
 * What a token is paid for, and the guards that stop it being paid twice.
 *
 * Decided 1 December: tokens are earned by going back over a question that was
 * wrong, and nothing else. A card reaching the archive is worth five; a correct
 * answer on the daily revision, a question finished in the Training Dojo and an
 * explanation accepted in Review All are worth one each. The daily puzzles, the
 * arena win and the trivia used to pay and no longer do.
 *
 * The awards live in the store rather than on the screens, because a screen
 * loses an award when a tab closes between the answer and the render, and pays
 * it twice when a student reloads onto the same card. That is what these tests
 * are mostly about: the second time nothing happens.
 *
 * The functions are taken from store.js itself and given stubs for their
 * seams, because store.js cannot be imported outside a browser.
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

/** One function's source, signature to the brace that closes it at column 0. */
const fnOf = (signature) => {
  const at = store.indexOf(signature)
  if (at < 0) return ''
  const end = store.indexOf('\n}', at)
  return store.slice(at, end < 0 ? undefined : end) + '\n}'
}

const WANTED = [
  'export function recordDojoAnswer(',
  'export function recordCompulsoryRevisionAnswer(',
  'export function saveTrainingRun(',
]
const sources = WANTED.map(fnOf)
if (sources.some((s) => !s)) {
  WANTED.forEach((w, i) => { if (!sources[i]) console.log(`  FAIL  ${w} is not in store.js`) })
  console.log(`\n0 pass, ${WANTED.filter((_, i) => !sources[i]).length} fail`)
  process.exit(1)
}

const build = new Function('deps', `
  const { findDojoCardOwner, mutateStudentArray, addTokens, count, getTodayTriviaKey,
          getTrainingRun, MASTERY_TOKENS, REVISION_TOKENS, TRAINING_TOKENS,
          MAX_TRAINING_RUNS } = deps
  ${sources.join('\n\n').replace(/^export /gm, '')}
  return { recordDojoAnswer, recordCompulsoryRevisionAnswer, saveTrainingRun }
`)

const TODAY = '2026-12-01'

/**
 * One student, their cards and their training runs.
 *
 * `paid` records every call to addTokens, so a test can assert not only the
 * figure but that there was exactly one of them.
 */
function world({ cards = [], runs = [], today = TODAY } = {}) {
  const state = {
    cards: JSON.parse(JSON.stringify(cards)),
    runs: JSON.parse(JSON.stringify(runs)),
    paid: [],
  }
  const api = build({
    findDojoCardOwner: (id) => (state.cards.some((c) => c.id === id) ? 'S1' : null),
    mutateStudentArray: (studentId, key, fn) => fn(key === 'dojoCards' ? state.cards : state.runs, {}),
    addTokens: (studentId, amount) => { state.paid.push({ studentId, amount }); return true },
    count: (n) => Number(n) || 0,
    getTodayTriviaKey: () => today,
    getTrainingRun: (sid, sourceId, questionKey) =>
      state.runs.find((r) => r.sourceId === sourceId && r.questionKey === questionKey) || null,
    MASTERY_TOKENS: 5,
    REVISION_TOKENS: 1,
    TRAINING_TOKENS: 1,
    MAX_TRAINING_RUNS: 40,
  })
  return { state, api }
}

const card = (over = {}) => ({ id: 'c1', correctStreak: 0, question: {}, ...over })
const total = (state) => state.paid.reduce((n, p) => n + p.amount, 0)

// --- the Revision Hall: only finishing with a card pays ---
{
  const { state, api } = world({ cards: [card()] })
  eq('a first correct answer in the Hall pays nothing',
    api.recordDojoAnswer('c1', true).tokensAwarded, 0)
  eq('nor does a second', api.recordDojoAnswer('c1', true).tokensAwarded, 0)
  const third = api.recordDojoAnswer('c1', true)
  eq('the third takes the card to the archive and pays five', third.tokensAwarded, 5)
  ok('and the card is archived', third.archived === true)
  eq('which is one payment, to the right student', state.paid, [{ studentId: 'S1', amount: 5 }])
}

{
  const { state, api } = world({ cards: [card({ correctStreak: 2 })] })
  eq('a wrong answer pays nothing', api.recordDojoAnswer('c1', false).tokensAwarded, 0)
  eq('and resets the streak, so the five has to be earned again', state.cards[0].correctStreak, 0)
  eq('nothing was paid at all', state.paid.length, 0)
}

{
  // A teacher un-archives a card and the student masters it again.
  const { state, api } = world({ cards: [card({ correctStreak: 2, masteryPaid: true })] })
  eq('a card that has already paid its mastery does not pay it twice',
    api.recordDojoAnswer('c1', true).tokensAwarded, 0)
  eq('so nothing was paid', total(state), 0)
}

{
  const { api } = world({ cards: [card()] })
  eq('an answer on a card nobody owns is not an award waiting to happen',
    api.recordDojoAnswer('nope', true), null)
}

// --- the daily revision: every correct answer pays, once a day ---
{
  const { state, api } = world({ cards: [card()] })
  eq('a correct answer on the daily revision pays one',
    api.recordCompulsoryRevisionAnswer('c1', true).tokensAwarded, 1)
  eq('the same card again the same day pays nothing',
    api.recordCompulsoryRevisionAnswer('c1', true).tokensAwarded, 0)
  eq('so re-running the day cannot be farmed', total(state), 1)
}

{
  const { state, api } = world({ cards: [card({ id: 'a' }), card({ id: 'b' })] })
  api.recordCompulsoryRevisionAnswer('a', true)
  api.recordCompulsoryRevisionAnswer('b', true)
  eq('a second CARD on the same day does pay - it is per question, not per day',
    total(state), 2)
}

{
  const { state, api } = world({ cards: [card({ correctStreak: 2 })] })
  const r = api.recordCompulsoryRevisionAnswer('c1', true)
  eq('an answer that finishes a card pays the mastery five', r.tokensAwarded, 5)
  ok('and says it was a mastery, so the screen can show the gold band', r.mastered === true)
  eq('five, not five and one - a card is finished with once', total(state), 5)
  eq('and that is a single payment', state.paid.length, 1)
}

{
  const { state, api } = world({ cards: [card({ tokenPaidDate: '2026-11-30' })] })
  eq('a card paid yesterday pays again today',
    api.recordCompulsoryRevisionAnswer('c1', true).tokensAwarded, 1)
  eq('once', total(state), 1)
}

{
  const { state, api } = world({ cards: [card()] })
  eq('a wrong answer on the daily revision pays nothing',
    api.recordCompulsoryRevisionAnswer('c1', false).tokensAwarded, 0)
  eq('nothing at all', total(state), 0)
  ok('and the card is not marked as paid today, so getting it right later still pays',
    state.cards[0].tokenPaidDate === undefined)
}

// --- the Training Dojo: finishing a question pays, the first time ---
{
  const { state, api } = world()
  const run = { id: 'r1', sourceId: 's1', questionKey: 'q1', completedAt: 1 }
  eq('finishing a question in the dojo pays one', api.saveTrainingRun('S1', run), 1)
  eq('once', total(state), 1)
  ok('and the run is marked, so the mark travels with the record',
    state.runs[0].tokenPaid === true)
}

{
  const { state, api } = world()
  eq('a run still in progress pays nothing',
    api.saveTrainingRun('S1', { id: 'r1', sourceId: 's1', questionKey: 'q1' }), 0)
  eq('nothing', total(state), 0)
}

{
  const { state, api } = world({
    runs: [{ id: 'r1', sourceId: 's1', questionKey: 'q1', completedAt: 1, tokenPaid: true }],
  })
  eq('coming back through a question already finished pays nothing',
    api.saveTrainingRun('S1', { id: 'r1', sourceId: 's1', questionKey: 'q1', completedAt: 2 }), 0)
  eq('nothing', total(state), 0)
  eq('and the run is not duplicated', state.runs.length, 1)
}

{
  const { state, api } = world({
    runs: [{ id: 'r1', sourceId: 's1', questionKey: 'q1', completedAt: 1, tokenPaid: true }],
  })
  api.saveTrainingRun('S1', { id: 'r2', sourceId: 's1', questionKey: 'q2', completedAt: 1 })
  eq('a different question pays its own token', total(state), 1)
  eq('and sits beside the first run', state.runs.length, 2)
}

{
  const { api } = world()
  eq('a run with no id is not saved and pays nothing',
    api.saveTrainingRun('S1', { sourceId: 's1', questionKey: 'q1', completedAt: 1 }), undefined)
  eq('nor is one with no student', api.saveTrainingRun('', { id: 'r1', completedAt: 1 }), undefined)
}

// --- the source properties: what no longer pays ---
{
  ok('the rates are named once, not spelled out at each call site',
    store.includes('const MASTERY_TOKENS = 5')
    && store.includes('const REVISION_TOKENS = 1')
    && store.includes('const TRAINING_TOKENS = 1'))
  no('the daily puzzles no longer add tokens',
    /awardDailyGameTokens[\s\S]{0,900}?student\.tokens = count\(student\.tokens\) \+ gain/.test(store))
  ok('awardDailyGameTokens says so in its return', store.includes('@returns {boolean} false, always'))
  no('the daily trivia no longer pays for a correct answer',
    /completeDailyTrivia[\s\S]{0,700}?tokensEarned\]?\)? \+ 1/.test(store))
  no('nothing increments the old kills counter any more',
    store.includes('function incrementDojoKills'))
  ok('but redeeming a banked kill still pays the five it was banked at',
    store.includes('student.tokens = count(student.tokens) + redeemable * 5'))
  ok('the daily revision result goes through the per-student path, not the roster',
    store.includes('mutateDailyGames(studentId, (days) => {')
    && !store.includes('student.dailyGames[key].revision ='))
}

{
  const arena = fs.readFileSync(new URL('../src/pages/games/Arena.jsx', import.meta.url), 'utf8')
  no('an arena win no longer pays tokens', arena.includes('addTokens('))
  ok('but it still costs a token to enter', arena.includes('spendTokens'))
}

{
  const hw = fs.readFileSync(new URL('../src/pages/HomeworkDashboard.jsx', import.meta.url), 'utf8')
  const qz = fs.readFileSync(new URL('../src/pages/QuizDashboard.jsx', import.meta.url), 'utf8')
  no('turning onto a question already answered correctly pays nothing in Review All',
    hw.includes('const key = `correct-${currentQ}`'))
  no('nor in quiz review', qz.includes('const key = `correct-${reviewCurrentQ}`'))
  ok('an accepted explanation still pays in Review All',
    hw.includes("showTokenBanner('+1 Token — Great explanation!')"))
  ok('and in quiz review', qz.includes("setTokenPopup('+1 Token — Great explanation!')"))
}

console.log(`\n${pass} pass, ${fail} fail`)
process.exit(fail ? 1 : 0)
