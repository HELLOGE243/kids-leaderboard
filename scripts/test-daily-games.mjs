/**
 * Where a child's daily-game record lives, and the guard that stops a puzzle
 * paying twice.
 *
 * appData/core reached 103% of Firestore's 40,000-index-entry ceiling, and over
 * that ceiling every write to it is refused - which is why no new course, class
 * or student could be created. 80% of those entries were one key: a dailyGames
 * map per child per day, in the shared roster, that never shrank. So the
 * history moved into each student's own record and the roster keeps today,
 * which is all the one cross-student reader needs.
 *
 * The hazard in doing that is `awarded`. It lives in the map being moved, and
 * during a rollout a tab running the previous build writes the roster alone -
 * so for a while the flag can be in one copy and not the other. Most of the
 * tests here are about that.
 *
 * Since 1 December a puzzle pays nothing at all, so `awarded` now means only
 * that the day's puzzle was finished. The guard is tested as carefully as
 * before regardless: it is what would stop a double payout if puzzles are
 * ever switched back on, and scripts/test-token-rules.mjs covers what does
 * pay now.
 *
 * The functions are taken from store.js itself and given stubs for the four
 * seams they use, because store.js cannot be imported outside a browser. So
 * what is tested is the shipped code, not a restatement of it.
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

/* Every warning the code under test emits, so a test can assert it said so. */
const warnings = []
console.warn = (m) => warnings.push(String(m))
// The withheld-token notice is expected here and would only be noise.
console.info = () => {}

const store = fs.readFileSync(new URL('../src/data/store.js', import.meta.url), 'utf8')

const from = store.indexOf('function todayOnly(dailyGames) {')
const to = store.indexOf('export function getWordleDistribution')
if (from < 0 || to < 0 || to < from) {
  console.log('  FAIL  the daily-game functions could not be found in store.js')
  console.log('\n0 pass, 1 fail')
  process.exit(1)
}
const source = store.slice(from, to).replace(/^export /gm, '')

const build = new Function('deps', `
  const { loadData, saveData, loadStudentData, saveStudentData, getStudentProfile,
          getTodayTriviaKey, count } = deps
  ${source}
  return { todayOnly, mergeDailyGameState, allDailyGames, mutateDailyGames,
           getDailyGameState, saveDailyGameState, awardDailyGameTokens,
           getDailyGameStats, getDailyGameHistory }
`)

/**
 * Today, as the code under test computes it: the browser's own local date.
 *
 * This was a fixed string, and it broke by itself the first time the date
 * rolled over - getDailyGameHistory walks back from the real clock, so a
 * suite with a frozen today sees no streak at all.
 */
const dayKey = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
const daysAgo = (n) => { const d = new Date(); d.setDate(d.getDate() - n); return d }
const TODAY = dayKey(new Date())

/**
 * A school of one or two students, with a roster and per-student records that
 * can be set up to disagree.
 *
 * `records` entries are the per-student documents; omit one and that student's
 * record has not loaded on this device, which is a case that has to keep
 * working rather than throw.
 */
function world({ roster = {}, records = {}, today = TODAY } = {}) {
  const state = {
    data: { students: JSON.parse(JSON.stringify(roster)) },
    records: JSON.parse(JSON.stringify(records)),
    writes: [],
    warnings,
  }
  warnings.length = 0
  const api = build({
    loadData: () => state.data,
    saveData: (d) => { state.data = d; state.writes.push('roster') },
    loadStudentData: (id) => state.records[id] || null,
    saveStudentData: (id, sData, keys) => {
      state.records[id] = sData
      state.writes.push(`record:${id}:${(keys || []).join(',')}`)
    },
    getStudentProfile: (id) => {
      const r = state.records[id]
      if (r && r._migrated && r.profile) return r.profile
      return state.data.students[id] || {}
    },
    getTodayTriviaKey: () => today,
    count: (n) => Number(n) || 0,
  })
  return { state, api }
}

/** A loaded record holding a history of played days. */
const recordWith = (dailyGames, profile = {}) => ({
  _migrated: true, profile: { ...profile, dailyGames },
})

// --- the roster stops growing ---
{
  const { state, api } = world({
    roster: { '1': { name: 'A', dailyGames: { '2026-11-01': { wordle: { won: true, gameOver: true } }, '2026-11-02': { wordle: { won: false, gameOver: true } } } } },
    records: { '1': recordWith({ '2026-11-01': { wordle: { won: true, gameOver: true } }, '2026-11-02': { wordle: { won: false, gameOver: true } } }) },
  })
  api.saveDailyGameState('1', 'wordle', { guesses: ['crane'], gameOver: false })

  eq('the roster keeps today and no other day',
    Object.keys(state.data.students['1'].dailyGames), [TODAY])
  eq("the student's own record keeps every day it had, and today",
    Object.keys(state.records['1'].profile.dailyGames).sort(),
    ['2026-11-01', '2026-11-02', TODAY])
  eq('the save is written to the record under the profile key, by name',
    state.writes.filter((w) => w.startsWith('record:')), ['record:1:profile'])
  eq("today's state is in the record, not only in the roster",
    state.records['1'].profile.dailyGames[TODAY].wordle, { guesses: ['crane'], gameOver: false })
}

{
  const { state, api } = world({
    roster: {
      '1': { name: 'A', dailyGames: { '2026-11-01': { wordle: {} } } },
      '2': { name: 'B', dailyGames: { '2026-11-01': { wordle: {} } } },
    },
    records: { '1': recordWith({}), '2': recordWith({}) },
  })
  api.saveDailyGameState('1', 'wordle', { gameOver: true })
  eq("one child playing does not prune another child's roster entry",
    Object.keys(state.data.students['2'].dailyGames), ['2026-11-01'])
}

{
  const { api } = world()
  eq('todayOnly drops every day but today',
    api.todayOnly({ '2026-11-01': { a: 1 }, [TODAY]: { b: 2 } }), { [TODAY]: { b: 2 } })
  eq('todayOnly of a record with nothing today is empty, not undefined',
    api.todayOnly({ '2026-11-01': { a: 1 } }), {})
  eq('todayOnly of nothing at all is empty', api.todayOnly(undefined), {})
}

// --- reading: the record is the store, and the roster is still read ---
{
  const { api } = world({
    roster: { '1': { name: 'A' } },
    records: { '1': recordWith({ [TODAY]: { wordle: { guesses: ['slate'], gameOver: false } } }) },
  })
  eq("a game in progress is read from the student's own record",
    api.getDailyGameState('1', 'wordle'), { guesses: ['slate'], gameOver: false })
  eq('a game never played reads as null', api.getDailyGameState('1', 'connections'), null)
  eq('a student with no id at all reads as null', api.getDailyGameState('', 'wordle'), null)
}

{
  // The rollout case: a previous-build tab saved today's play to the roster.
  const { api } = world({
    roster: { '1': { name: 'A', dailyGames: { [TODAY]: { wordle: { guesses: ['crane'], gameOver: true, won: true } } } } },
    records: { '1': recordWith({}) },
  })
  eq('a game only the roster has is still found, so a tab on the old build loses nothing',
    api.getDailyGameState('1', 'wordle'), { guesses: ['crane'], gameOver: true, won: true })
}

{
  const { api } = world({
    roster: { '1': { name: 'A', dailyGames: { [TODAY]: { wordle: { gameOver: true, won: true } } } } },
    records: { '1': recordWith({ [TODAY]: { wordle: { gameOver: false, guesses: ['crane'] } } }) },
  })
  const st = api.getDailyGameState('1', 'wordle')
  ok('a game either copy calls finished reads as finished, so it is not handed back to be replayed',
    st.gameOver === true)
  eq('and the record still wins on the rest of the state', st.guesses, ['crane'])
}

{
  const { api } = world({
    roster: { '1': { name: 'A' } },
    records: {},
  })
  eq('a record that has not loaded falls back to the roster rather than throwing',
    api.getDailyGameState('1', 'wordle'), null)
}

// --- the once-a-day guard ---
{
  const { state, api } = world({
    roster: { '1': { name: 'A', tokens: 5, tokensEarned: 5 } },
    records: { '1': recordWith({}) },
  })
  no('a finished puzzle pays nothing - playing stopped paying on 1 December',
    api.awardDailyGameTokens('1', 'wordle', 10))
  eq('the balance does not move',
    [state.data.students['1'].tokens, state.data.students['1'].tokensEarned], [5, 5])
  ok('no balance is written into the profile, where a zero would sit over a real figure',
    state.records['1'].profile.tokens === undefined)
  ok('but the flag IS still written to the record, so the puzzle counts as done',
    state.records['1'].profile.dailyGames[TODAY].wordle.awarded === true)
  ok('and to the roster copy of today, which is what the comparison reads',
    state.data.students['1'].dailyGames[TODAY].wordle.awarded === true)

  no('a second go at the same puzzle is refused before it reaches the record',
    api.awardDailyGameTokens('1', 'wordle', 10))
  eq('and nothing moved then either', state.data.students['1'].tokens, 5)
  no('a different puzzle the same day is recorded and also pays nothing',
    api.awardDailyGameTokens('1', 'connections', 10))
  ok('though it is recorded',
    state.records['1'].profile.dailyGames[TODAY].connections.awarded === true)
  eq('so a whole day of puzzles earns nothing', state.data.students['1'].tokens, 5)
}

{
  // The flag is in the roster only - written by a tab on the previous build.
  const { state, api } = world({
    roster: { '1': { name: 'A', tokens: 5, dailyGames: { [TODAY]: { wordle: { awarded: true } } } } },
    records: { '1': recordWith({}) },
  })
  no('a flag the ROSTER holds alone still refuses a second payout', api.awardDailyGameTokens('1', 'wordle', 10))
  eq('and nothing was added', state.data.students['1'].tokens, 5)
}

{
  // The flag is in the record only - the roster copy of today was lost or pruned.
  const { state, api } = world({
    roster: { '1': { name: 'A', tokens: 5 } },
    records: { '1': recordWith({ [TODAY]: { wordle: { awarded: true } } }) },
  })
  no('a flag the RECORD holds alone still refuses a second payout', api.awardDailyGameTokens('1', 'wordle', 10))
  eq('and nothing was added', state.data.students['1'].tokens, 5)
}

{
  const { state, api } = world({
    roster: { '1': { name: 'A', tokens: 5, dailyGames: { [TODAY]: { wordle: { coinsAwarded: true } } } } },
    records: { '1': recordWith({}) },
  })
  no('the old coinsAwarded flag is still honoured - the guard has to keep working',
    api.awardDailyGameTokens('1', 'wordle', 10))
  eq('and nothing was added', state.data.students['1'].tokens, 5)
}

{
  const { api } = world({ roster: {}, records: {} })
  no('a student who is not in the roster is not paid', api.awardDailyGameTokens('ghost', 'wordle', 10))
}

{
  // A record that has not loaded must not cost a child the work they just did.
  const { state, api } = world({ roster: { '1': { name: 'A', tokens: 0 } }, records: {} })
  api.saveDailyGameState('1', 'wordle', { gameOver: true, won: true })
  eq("a save with no loaded record still reaches the roster, so today's play is not dropped",
    state.data.students['1'].dailyGames[TODAY].wordle, { gameOver: true, won: true })
  ok('and it says so rather than failing quietly',
    state.warnings.some((w) => w.includes('has not loaded')))
  no('a finished puzzle with no loaded record pays nothing',
    api.awardDailyGameTokens('1', 'wordle', 10))
  eq('and the balance is untouched', state.data.students['1'].tokens, 0)
  ok('the flag still reached the roster, so the day is recorded',
    state.data.students['1'].dailyGames[TODAY].wordle.awarded === true)
}

// --- the 120-day walk reads the record ---
{
  const days = {}
  for (let i = 0; i < 5; i++) {
    days[dayKey(daysAgo(i))] = { wordle: { gameOver: true, won: true } }
  }
  const { api } = world({
    roster: { '1': { name: 'A', dailyGames: { [TODAY]: days[TODAY] } } },
    records: { '1': recordWith(days) },
    today: TODAY,
  })
  const hist = api.getDailyGameHistory('1', 'wordle')
  eq('a streak is counted from the record, not the one day the roster keeps', hist.streak, 5)
  eq('as are the days played', hist.played, 5)
  eq('and the wins', hist.wins, 5)
  eq('the walk still covers 120 days', hist.results.length, 120)
}

{
  const { api } = world({
    roster: { '1': { name: 'A', dailyGames: { [TODAY]: { wordle: { gameOver: true, won: true } } } } },
    records: { '1': recordWith({}) },
  })
  eq("a history held only in the roster is not lost either", api.getDailyGameHistory('1', 'wordle').played, 1)
}

{
  const { api } = world({ roster: { '1': { name: 'A' } }, records: { '1': recordWith({}) } })
  const hist = api.getDailyGameHistory('1', 'wordle')
  eq('a student who has played nothing has a streak of nothing', hist.streak, 0)
  eq('and no history to show', hist.played, 0)
  eq('a missing student id returns the empty shape rather than throwing',
    api.getDailyGameHistory('', 'wordle').results.length, 0)
}

{
  // Today unplayed must not read as a broken streak at breakfast.
  const yKey = dayKey(daysAgo(1))
  const { api } = world({
    roster: { '1': { name: 'A' } },
    records: { '1': recordWith({ [yKey]: { wordle: { gameOver: true, won: true } } }) },
  })
  eq('a streak is still standing before today has been played',
    api.getDailyGameHistory('1', 'wordle').streak, 1)
}

// --- the cross-student comparison, which is why the roster keeps today ---
{
  const { api } = world({
    roster: {
      '1': { name: 'A', dailyGames: { [TODAY]: { wordle: { gameOver: true, won: true } } } },
      '2': { name: 'B', dailyGames: { [TODAY]: { wordle: { gameOver: true, won: false } } } },
      '3': { name: 'C', dailyGames: { [TODAY]: { wordle: { gameOver: false } } } },
      '4': { name: 'D', archived: true, dailyGames: { [TODAY]: { wordle: { gameOver: true, won: true } } } },
    },
  })
  const stats = api.getDailyGameStats('wordle')
  eq('today is compared across the school from the roster copy', [stats.played, stats.won], [2, 1])
  eq('and an unfinished game is not counted as played', stats.pct, 50)
}

// --- the source properties a stub cannot see ---
{
  ok('the roster write is pruned through todayOnly, not assigned whole',
    store.includes('student.dailyGames = todayOnly(days)'))
  ok("the record write names the profile key, so no other field is touched",
    store.includes("saveStudentData(studentId, sData, ['profile'])"))
  ok('the guard reads both copies through allDailyGames',
    store.includes('const played = allDailyGames(studentId)[key]?.[gameId]'))
  ok('gameOver is a true-wins flag, so a finished game cannot come back as unfinished',
    store.includes("const DAILY_GAME_TRUE_WINS = ['awarded', 'coinsAwarded', 'gameOver']"))
  ok('the history walk no longer reads the shared roster for its days',
    store.includes('const stored = allDailyGames(studentId)'))
  no('and nothing in the daily-game code writes dailyGames straight onto a roster student again',
    store.includes('data.students[studentId].dailyGames'))
}

console.log(`\n${pass} pass, ${fail} fail`)
process.exit(fail ? 1 : 0)
