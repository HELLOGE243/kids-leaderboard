/**
 * Experience, levels and the week, tested without a browser or a network.
 *
 *   node scripts/test-quest-xp.mjs
 *
 * The levelling curve is the part worth testing hardest. It is a decision
 * about how long a child waits for the next level, taken in two constants,
 * and the only way to argue with it is to be able to read off what it does
 * at level 2, level 100 and level 500 without running the app.
 */
import * as X from '../src/data/questXp.js'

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

// --- what a right answer is worth ---------------------------------------

eq('a right answer is ten XP', X.XP_PER_CORRECT, 10)
eq('six out of six is sixty', X.xpForPaper(6), 60)
eq('nought out of six is nothing', X.xpForPaper(0), 0)
eq('a negative score cannot pay out', X.xpForPaper(-3), 0)
eq('nor can a score that is not a number', X.xpForPaper('five'), 0)

// --- the curve, through the first hundred -------------------------------

eq('one paper is a level, on the first day', X.xpToNextLevel(1), 60)
eq('and each level costs four more than the last', X.xpToNextLevel(2), 64)
eq('level ten costs 96', X.xpToNextLevel(10), 96)
eq('level fifty costs 256', X.xpToNextLevel(50), 256)
eq('the last of the easy hundred costs 452', X.xpToNextLevel(99), 452)

// The whole of the first hundred, which is the number that decides whether
// "easier" is true. Roughly a school year of reading most days.
let toHundred = 0
for (let l = 1; l < 100; l++) toHundred += X.xpToNextLevel(l)
eq('the first hundred levels come to 25,344 XP', toHundred, 25344)
ok('which is about a year of reading most days',
  toHundred / (10 * 6 * 2) > 150 && toHundred / (10 * 6 * 2) < 260,
  `${Math.round(toHundred / 120)} days at two papers a day`)

// --- the curve, past the hundred ----------------------------------------

eq('the two pieces meet without a step', X.xpToNextLevel(100), 456)
ok('and the join is no cheaper than the level before it',
  X.xpToNextLevel(100) >= X.xpToNextLevel(99))
eq('level 200 costs four times level 100', X.xpToNextLevel(200), 1824)
eq('level 500 costs twenty-five times it', X.xpToNextLevel(500), 11400)

ok('every level costs more than the one before, for a thousand levels',
  Array.from({ length: 999 }, (_, i) => i + 1)
    .every((l) => X.xpToNextLevel(l + 1) >= X.xpToNextLevel(l)))
ok('and no level is free', Array.from({ length: 1000 }, (_, i) => i + 1)
  .every((l) => X.xpToNextLevel(l) >= 1))

// Quadratic, not exponential - the difference between a ladder and a wall.
ok('level 1000 is hard but not absurd',
  X.xpToNextLevel(1000) > 40000 && X.xpToNextLevel(1000) < 50000,
  String(X.xpToNextLevel(1000)))

// --- reading a level off a total ----------------------------------------

eq('nothing read is level one, nothing into it',
  X.levelFromXp(0), { level: 1, into: 0, span: 60, floor: 0, ceil: 60, toNext: 60 })
eq('one paper exactly is level two', X.levelFromXp(60).level, 2)
eq('and it starts that level empty', X.levelFromXp(60).into, 0)
eq('one short of a level is still the level below', X.levelFromXp(59).level, 1)
eq('with the whole of it earned', X.levelFromXp(59).into, 59)
eq('25,344 XP is exactly level 100', X.levelFromXp(25344).level, 100)
eq('one less is level 99', X.levelFromXp(25343).level, 99)

ok('the pieces of a level always add up', [0, 1, 59, 60, 61, 5000, 25344, 400000]
  .every((xp) => {
    const l = X.levelFromXp(xp)
    return l.floor + l.into === xp && l.into + l.toNext === l.span && l.floor + l.span === l.ceil
  }))
ok('a nonsense total does not hang or throw',
  X.levelFromXp(-5).level === 1 && X.levelFromXp(NaN).level === 1
  && X.levelFromXp('abc').level === 1)

// --- XP out of a record of attempts -------------------------------------

const ATT = [
  { quizSetId: 'quest-rq-aaa', score: 6, total: 6, date: '2026-12-07T09:00:00Z' },
  { quizSetId: 'quest-rq-bbb', score: 4, total: 6, date: '2026-12-07T09:30:00Z' },
  { quizSetId: 'hw-maths-3', score: 10, total: 10, date: '2026-12-07T10:00:00Z' },
]
eq('only quest papers pay XP', X.xpFromAttempts(ATT), 100)
eq('an empty record is no XP', X.xpFromAttempts([]), 0)
eq('and so is no record at all', X.xpFromAttempts(null), 0)
eq('homework is not a quest paper', X.isQuestSet('hw-maths-3'), false)
eq('but a quest paper is', X.isQuestSet('quest-tq-gtxvh4tp'), true)

// The one that matters: a paper filed twice must not pay twice. The trial
// produced duplicate sittings, and XP that can be earned by reloading a tab
// is not XP.
eq('a paper filed twice pays once',
  X.xpFromAttempts([...ATT, { quizSetId: 'quest-rq-aaa', score: 6, date: '2026-12-07T09:01:00Z' }]),
  100)
eq('and the better of the two sittings is the one that counts',
  X.xpFromAttempts([
    { quizSetId: 'quest-rq-aaa', score: 2, date: '2026-12-07T09:00:00Z' },
    { quizSetId: 'quest-rq-aaa', score: 5, date: '2026-12-07T09:01:00Z' },
  ]),
  50)

// --- the week -----------------------------------------------------------

eq('the week starts on Monday', X.weekStart('2026-12-10'), '2026-12-07')
eq('a Monday is its own week start', X.weekStart('2026-12-07'), '2026-12-07')
eq('and a Sunday belongs to the week before it', X.weekStart('2026-12-13'), '2026-12-07')
eq('a week is seven days', X.weekDays('2026-12-10').length, 7)
eq('Monday first, Sunday last',
  [X.weekDays('2026-12-10')[0], X.weekDays('2026-12-10')[6]], ['2026-12-07', '2026-12-13'])
eq('a week that crosses a month end still runs seven days',
  X.weekDays('2026-12-31'), ['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31',
    '2027-01-01', '2027-01-02', '2027-01-03'])

// A paper sat at 9pm Sydney on the Tuesday is stamped Tuesday 10am UTC; one
// sat at 9am Sydney is stamped Monday 10pm UTC. Without the timezone the
// second lands on the wrong day of the week, which is the whole bug this
// function exists to stop.
eq('an evening sitting is on the Sydney day, not the UTC one',
  X.dayKeyOf('2026-12-08T10:00:00Z'), '2026-12-08')
eq('and so is a morning one', X.dayKeyOf('2026-12-07T22:00:00Z'), '2026-12-08')
eq('an unreadable date is not a day', X.dayKeyOf('not a date'), '')

const WEEK = X.weekFromAttempts([
  { quizSetId: 'quest-a', score: 6, date: '2026-12-07T01:00:00Z' },
  { quizSetId: 'quest-b', score: 5, date: '2026-12-07T02:00:00Z' },
  { quizSetId: 'quest-c', score: 4, date: '2026-12-07T03:00:00Z' },
  { quizSetId: 'quest-d', score: 3, date: '2026-12-08T01:00:00Z' },
  { quizSetId: 'hw-other', score: 9, date: '2026-12-08T02:00:00Z' },
], '2026-12-10')

eq('Monday is full', WEEK.days[0].done, 3)
eq('Tuesday has one', WEEK.days[1].done, 1)
eq('Wednesday has none', WEEK.days[2].done, 0)
eq('homework did not tick a day', WEEK.days[1].done, 1)
eq('four papers this week', WEEK.done, 4)
eq('out of twenty-one', WEEK.target, 21)
eq('which is not a full week', WEEK.complete, false)
eq('today is marked', WEEK.days.filter((d) => d.today).map((d) => d.key), ['2026-12-10'])
eq('and the days after it are not misses',
  WEEK.days.filter((d) => d.future).map((d) => d.key),
  ['2026-12-11', '2026-12-12', '2026-12-13'])

// The cap is what makes twenty-one mean seven days rather than "a lot of
// papers on Saturday".
eq('a day cannot show more than the three there are to read',
  X.weekFromAttempts(Array.from({ length: 9 }, (_, i) => ({
    quizSetId: `quest-x${i}`, score: 6, date: '2026-12-07T01:00:00Z',
  })), '2026-12-10').days[0].done, 3)
eq('so a perfect week is twenty-one and no more',
  X.weekFromAttempts(X.weekDays('2026-12-10').flatMap((key, d) =>
    [0, 1, 2].map((i) => ({ quizSetId: `quest-${d}-${i}`, score: 6, date: `${key}T03:00:00Z` })),
  ), '2026-12-13').done, 21)
eq('and that is a full week',
  X.weekFromAttempts(X.weekDays('2026-12-10').flatMap((key, d) =>
    [0, 1, 2].map((i) => ({ quizSetId: `quest-${d}-${i}`, score: 6, date: `${key}T03:00:00Z` })),
  ), '2026-12-13').complete, true)

// --- the distribution ---------------------------------------------------

const COHORT = [
  { score: 6 }, { score: 5 }, { score: 5 }, { score: 4 }, { score: 4 },
  { score: 4 }, { score: 3 }, { score: 2 }, { score: 0 },
]
const D = X.distribution(COHORT, 6)
eq('a bar for every possible score, including the empty ones',
  D.counts, [1, 0, 1, 1, 3, 2, 1])
eq('nine readers', D.n, 9)
eq('averaging 3.67', Math.round(D.average * 100) / 100, 3.67)
eq('nobody yet means no average', X.distribution([], 6).average, null)
eq('and a bar for every score all the same', X.distribution([], 6).counts, [0, 0, 0, 0, 0, 0, 0])
eq('a score outside the paper is not counted',
  X.distribution([{ score: 9 }, { score: -1 }, { score: 3 }], 6).n, 1)

eq('five out of six beats the six who did worse', X.percentileOf(D.counts, 5), 67)
eq('the top score beats everyone below it', X.percentileOf(D.counts, 6), 89)
eq('and nought beats nobody', X.percentileOf(D.counts, 0), 0)
eq('nobody has sat it yet, so there is no percentile',
  X.percentileOf([0, 0, 0, 0, 0, 0, 0], 4), null)

// Strictly worse, not worse-or-equal. A paper everybody aced must not report
// 90th for a middling score.
eq('a score everybody else also got is not above them all',
  X.percentileOf([0, 0, 0, 0, 0, 0, 10], 6), 0)

console.log(`\n${pass} pass, ${fails.length} fail`)
if (fails.length) {
  console.log(fails.map((f) => `  - ${f}`).join('\n'))
  process.exit(1)
}
