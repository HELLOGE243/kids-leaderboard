/**
 * Experience, levels and the week, for the daily reading quest.
 *
 * Pure. No Firestore, no clock of its own, no React - every number this
 * screen shows is worked out here and checked in scripts/test-quest-xp.mjs,
 * which is the only reason a levelling curve can be argued about rather than
 * guessed at.
 *
 * THE ONE DESIGN DECISION WORTH KNOWING
 *
 * None of this is stored. XP is counted from the homework attempts the
 * student already has, every time it is shown.
 *
 * The quest has never kept a record of its own - "what has been sat is what
 * the homework record says has been sat, because two records of the same
 * attempt disagree the first time one of them fails to save". A stored XP
 * total would be exactly that second record: a number that can drift from the
 * work it is supposed to count, that needs a migration to introduce, a
 * backfill for every paper already sat, and a repair script for the first
 * time a write is lost. Derived, there is nothing to migrate, nothing to
 * backfill and nothing that can disagree. A child who sat six papers has
 * their XP for those six papers whether or not anything was written down.
 *
 * The cost is that it is recounted on every render. Six questions a paper and
 * a few hundred papers in a lifetime is a few thousand array elements, which
 * is not a cost.
 */

/** What one right answer is worth. */
export const XP_PER_CORRECT = 10

/** Papers set each day: one news, one essay, one chapter of fiction. */
export const PAPERS_PER_DAY = 3

/** A full week, and what the cosmetic is for. */
export const WEEK_TARGET = PAPERS_PER_DAY * 7

/**
 * Where the curve changes shape.
 *
 * Levels are meant to come quickly at first and never stop coming. Those two
 * wants pull against each other, so the curve is in two pieces, and this is
 * the join.
 */
export const EARLY_LEVELS = 100

/** XP from level 1 to level 2: six right answers, which is one paper. */
const BASE_STEP = 60

/** Added to the cost of each level, through the first hundred. */
const STEP_GROWTH = 4

/**
 * The XP needed to go from `level` to the next one.
 *
 * Two pieces:
 *
 * Through the first hundred the cost grows by a flat 4 XP a level - 60 to
 * reach level 2, 452 to reach level 100. That is deliberately gentle. A child
 * who finishes one paper levels up on their first day, and the whole of the
 * first hundred comes to about 25,000 XP, which is roughly a school year of
 * reading most days. The early levels are there to say "you came back", and a
 * reward a week away does not say that.
 *
 * From a hundred on the cost grows with the square of the level, so each one
 * is meaningfully harder than the last: 456 XP at level 100, 1,824 at 200,
 * 11,400 at 500. Quadratic rather than exponential on purpose - exponential
 * growth stops being a ladder and becomes a wall within a dozen levels, and
 * the brief was progressively harder, not finite. There is no maximum level,
 * and at this rate there does not need to be one.
 *
 * @param {number} level the level being left, 1 or more
 * @returns {number} XP, always a whole number and always at least 1
 */
export function xpToNextLevel(level) {
  const n = Math.max(1, Math.floor(Number(level) || 1))
  if (n < EARLY_LEVELS) return BASE_STEP + STEP_GROWTH * (n - 1)
  // The cost at the join, so the two pieces meet instead of stepping.
  const atJoin = BASE_STEP + STEP_GROWTH * (EARLY_LEVELS - 1)
  return Math.round(atJoin * ((n / EARLY_LEVELS) ** 2))
}

/**
 * The level a total of XP buys, and where it sits inside that level.
 *
 * Counted up rather than solved for, because the curve is in two pieces and a
 * closed form for it would be a second description of the same rule - the
 * kind that is right until somebody changes one of the constants above and
 * not the other.
 *
 * @param {number} totalXp
 * @returns {{level: number, into: number, span: number, floor: number,
 *   ceil: number, toNext: number}} `into` is XP earned inside the current
 *   level and `span` is how much that level costs, so a bar is `into / span`.
 */
export function levelFromXp(totalXp) {
  const total = Math.max(0, Math.floor(Number(totalXp) || 0))
  let level = 1
  let floor = 0
  let span = xpToNextLevel(1)

  // Bounded so a corrupt total cannot spin here. Level 5,000 is somewhere
  // past a billion XP, which is not a number this app can produce.
  for (let guard = 0; guard < 5000 && total - floor >= span; guard++) {
    floor += span
    level += 1
    span = xpToNextLevel(level)
  }

  const into = total - floor
  return { level, into, span, floor, ceil: floor + span, toNext: span - into }
}

/** Whether a quiz set is one of the quest's. */
export function isQuestSet(quizSetId) {
  return String(quizSetId || '').startsWith('quest-')
}

/**
 * The Sydney date a moment falls on.
 *
 * The quest is set on a Sydney date and attempts are stamped in UTC, so a
 * paper sat at 9pm on a Tuesday in Sydney is stamped Tuesday morning UTC and
 * would land on the wrong day of the week without this.
 *
 * @param {string|number|Date} when
 * @returns {string} YYYY-MM-DD, or '' if it could not be read
 */
export function dayKeyOf(when) {
  const d = when instanceof Date ? when : new Date(when)
  if (Number.isNaN(d.getTime())) return ''
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Australia/Sydney', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(d)
}

/** The Monday of the week a day key falls in, as a day key. */
export function weekStart(dayKey) {
  const [y, m, d] = String(dayKey || '').split('-').map(Number)
  if (!y || !m || !d) return ''
  // Built and stepped in UTC so no local offset can move the date underneath
  // the arithmetic. These are calendar days, not moments.
  const at = new Date(Date.UTC(y, m - 1, d))
  // getUTCDay is 0 for Sunday; the week runs Monday to Sunday.
  const back = (at.getUTCDay() + 6) % 7
  at.setUTCDate(at.getUTCDate() - back)
  return at.toISOString().slice(0, 10)
}

/** The seven day keys of the week a day key falls in, Monday first. */
export function weekDays(dayKey) {
  const start = weekStart(dayKey)
  if (!start) return []
  const [y, m, d] = start.split('-').map(Number)
  return Array.from({ length: 7 }, (_, i) => {
    const at = new Date(Date.UTC(y, m - 1, d + i))
    return at.toISOString().slice(0, 10)
  })
}

/**
 * Only the attempts that are quest papers, newest irrelevant - order is not
 * used. Anything without a quest quiz set id is somebody's ordinary homework
 * and has nothing to do with this screen.
 */
export function questAttempts(attempts) {
  return (attempts || []).filter((a) => a && isQuestSet(a.quizSetId))
}

/**
 * Total XP from a student's attempts.
 *
 * One paper counted once. A paper that somehow appears twice in the record -
 * which the trial produced, and which the duplicate-sittings screen exists to
 * sort out - would otherwise pay twice, and XP that can be earned twice by
 * reloading a tab is not XP.
 *
 * @param {Array<{quizSetId: string, score: number}>} attempts
 */
export function xpFromAttempts(attempts) {
  const best = new Map()
  for (const a of questAttempts(attempts)) {
    const score = Math.max(0, Math.floor(Number(a.score) || 0))
    const had = best.get(a.quizSetId)
    // The better of two sittings, so a duplicate never costs a child XP
    // they had already earned.
    if (had === undefined || score > had) best.set(a.quizSetId, score)
  }
  let xp = 0
  for (const score of best.values()) xp += score * XP_PER_CORRECT
  return xp
}

/**
 * What one paper was worth, for the "+85 XP" on the results screen.
 *
 * @param {number} score right answers
 */
export function xpForPaper(score) {
  return Math.max(0, Math.floor(Number(score) || 0)) * XP_PER_CORRECT
}

/**
 * The week, as seven days with a count of papers read on each.
 *
 * Counted on the day the paper was *sat*, not the day it was set for. Only
 * today's three papers are reachable from the quest board, so in practice
 * those are the same day - but when they differ, the day somebody actually
 * read is the honest one for a habit to be drawn from.
 *
 * Capped at three a day, which is all there is to read. The cap is what makes
 * twenty-one mean seven days rather than "a lot of papers at the weekend".
 *
 * @param {Array} attempts the student's homework attempts
 * @param {string} todayKey today's Sydney date
 * @returns {{days: Array<{key, done, future, today}>, done: number,
 *   target: number, complete: boolean}}
 */
export function weekFromAttempts(attempts, todayKey) {
  const keys = weekDays(todayKey)
  const counted = new Map()
  const seen = new Set()
  for (const a of questAttempts(attempts)) {
    // One paper counted once, for the same reason as the XP above.
    if (seen.has(a.quizSetId)) continue
    seen.add(a.quizSetId)
    const key = dayKeyOf(a.date)
    if (key) counted.set(key, (counted.get(key) || 0) + 1)
  }

  const days = keys.map((key) => ({
    key,
    done: Math.min(PAPERS_PER_DAY, counted.get(key) || 0),
    // Drawn dim rather than as a miss. A day that has not happened is not a
    // day somebody failed to read on.
    future: key > todayKey,
    today: key === todayKey,
  }))

  const done = days.reduce((n, d) => n + d.done, 0)
  return { days, done, target: WEEK_TARGET, complete: done >= WEEK_TARGET }
}

/**
 * The spread of scores on one paper, for the curve.
 *
 * Returns a count for every possible score from 0 to `total`, including the
 * ones nobody got - a histogram with gaps in it is not a distribution, and
 * the bar for "nobody got 2" has to be drawn as empty rather than missing.
 *
 * @param {Array<{score: number, total: number}>} cohort every sitting of it
 * @param {number} total marks available
 */
export function distribution(cohort, total) {
  const max = Math.max(0, Math.floor(Number(total) || 0))
  const counts = new Array(max + 1).fill(0)
  let n = 0
  let sum = 0
  for (const a of cohort || []) {
    const score = Math.floor(Number(a?.score))
    if (!Number.isFinite(score) || score < 0 || score > max) continue
    counts[score] += 1
    n += 1
    sum += score
  }
  return { counts, n, average: n ? sum / n : null }
}

/**
 * Where a score sits in the cohort: the share who did worse.
 *
 * Strictly worse. "Better than 70% of readers" should not be counting the
 * people who got exactly what you got, and a percentile that does is how a
 * paper everybody aced reports 90th for a middling score.
 *
 * @returns {number|null} 0-100, or null when nobody has sat it
 */
export function percentileOf(counts, score) {
  const list = counts || []
  const n = list.reduce((a, b) => a + (Number(b) || 0), 0)
  if (!n) return null
  let below = 0
  for (let i = 0; i < Math.min(score, list.length); i++) below += Number(list[i]) || 0
  return Math.round((below / n) * 100)
}
