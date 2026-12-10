import { useMemo } from 'react'
import { getHomeworkAttemptsForStudent } from '../data/store.js'
import { weekFromAttempts, PAPERS_PER_DAY, WEEK_TARGET } from '../data/questXp.js'

const DAY_NAMES = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN']

/**
 * The week, as seven days with up to three ticks on each.
 *
 * Why it exists: the quest sets three papers a day and has never shown the
 * shape of a week, and a daily habit nobody can see is a daily habit nobody
 * is keeping score of.
 *
 * Two decisions in here worth knowing, because both could reasonably have
 * gone the other way:
 *
 * It does not reset on a miss. A streak that resets punishes the child who
 * was ill on Wednesday by taking Monday and Tuesday away as well, and this is
 * three papers a day on top of ordinary homework. The week is a target, not a
 * tightrope.
 *
 * A day with one tick is drawn as a day with one tick, not as a failure. The
 * empty slots are the invitation; crossing them out is not. Days that have
 * not come round yet are dimmed for the same reason - a day nobody has
 * reached is not a day they failed to read on.
 *
 * Nothing here is stored. The ticks are counted out of the homework attempts
 * the student already has, which is how the quest has always worked out what
 * has been sat.
 *
 * @param {object} props
 * @param {string} props.studentId
 * @param {string} props.todayKey the Sydney date
 * @param {boolean} [props.compact] drawn tighter, for the results screen
 */
function QuestWeek({ studentId, todayKey, compact = false }) {
  const week = useMemo(
    () => weekFromAttempts(getHomeworkAttemptsForStudent(studentId), todayKey),
    [studentId, todayKey],
  )

  return (
    <section className={`qw${compact ? ' qw-compact' : ''}`} aria-label="This week">
      <div className="qw-head">
        <span className="qw-title">THIS WEEK</span>
        <span className="qw-count">
          <b>{week.done}</b> of {WEEK_TARGET} read
        </span>
      </div>

      <div className="qw-days">
        {week.days.map((d, i) => (
          <div
            key={d.key}
            className={`qw-day${d.done >= PAPERS_PER_DAY ? ' is-full' : ''}`
              + `${d.today ? ' is-today' : ''}${d.future ? ' is-ahead' : ''}`}
            aria-label={`${DAY_NAMES[i]}: ${d.future ? 'not yet' : `${d.done} of ${PAPERS_PER_DAY} read`}`}
          >
            <span className="qw-day-name">{DAY_NAMES[i]}</span>
            <span className="qw-ticks">
              {Array.from({ length: PAPERS_PER_DAY }, (_, t) => (
                <span key={t} className={`qw-tick${!d.future && t < d.done ? ' is-on' : ''}`} />
              ))}
            </span>
          </div>
        ))}
      </div>

      {/* Stated as a thing to get rather than a thing to lose, which is the
          whole difference between this and a streak counter. */}
      <div className={`qw-prize${week.complete ? ' is-won' : ''}`}>
        <span className="qw-prize-icon" aria-hidden="true">{week.complete ? '⭐' : '\u{1f381}'}</span>
        <span className="qw-prize-txt">
          <b>{week.complete
            ? 'A full week. Your reward is waiting.'
            : `All ${WEEK_TARGET} this week earns a cosmetic`}</b>
          {!week.complete && <span>{WEEK_TARGET - week.done} to go</span>}
        </span>
        <span className="qw-prize-bar">
          <span
            className="qw-prize-fill"
            style={{ width: `${Math.round((week.done / WEEK_TARGET) * 100)}%` }}
          />
        </span>
      </div>
    </section>
  )
}

export default QuestWeek
