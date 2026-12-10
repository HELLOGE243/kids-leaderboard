import { useEffect, useMemo, useRef, useState } from 'react'
import { getHomeworkAttemptsForStudent } from '../data/store.js'
import QuestWeek from './QuestWeek.jsx'
import {
  distribution, levelFromXp, percentileOf, xpFromAttempts,
} from '../data/questXp.js'

const GENRE_LABEL = { news: 'News', essay: 'Essay', fiction: 'Fiction' }
const BAND_LABEL = { y6: 'Year 6', y9: 'Year 9' }

/**
 * Counts up to a number, so it arrives rather than appears.
 *
 * Eased out, which is the whole trick: a linear count stops dead on the
 * final value and a decelerating one lands on it.
 */
function useCountUp(target, ms = 900) {
  const [n, setN] = useState(0)
  const frame = useRef(0)
  useEffect(() => {
    const to = Number(target) || 0
    const start = performance.now()
    const step = (now) => {
      const t = Math.min(1, (now - start) / ms)
      setN(to * (1 - (1 - t) ** 3))
      if (t < 1) frame.current = requestAnimationFrame(step)
    }
    frame.current = requestAnimationFrame(step)
    return () => cancelAnimationFrame(frame.current)
  }, [target, ms])
  return n
}

/**
 * The distribution of a paper's scores, with where this reader sits on it.
 *
 * Bars with a smoothed line over them, not a bell curve. Six questions means
 * seven possible scores, and a continuous curve drawn through seven discrete
 * values is a picture of a distribution that does not exist. The bars are
 * what was actually scored; the line is only there to make the shape
 * readable at a glance, and the shaded area under it is what stops the line
 * reading as a line chart.
 */
function Curve({ counts, score, average }) {
  // Drawn at the size it is actually on screen rather than in one fixed
  // viewBox scaled to fit. A 700x190 box on a phone either letterboxes into a
  // strip with unreadable labels, or - with preserveAspectRatio="none" -
  // stretches the type sideways. Measuring avoids both.
  const box = useRef(null)
  const [width, setWidth] = useState(700)
  useEffect(() => {
    const el = box.current
    if (!el || typeof ResizeObserver === 'undefined') return undefined
    const ro = new ResizeObserver(([entry]) => {
      setWidth(Math.max(260, Math.round(entry.contentRect.width)))
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const W = width
  // Taller, proportionally, when there is less width to spread across.
  const H = W < 420 ? 230 : W < 620 ? 210 : 190
  const PAD = { l: 8, r: 8, t: 26, b: 30 }
  const innerW = W - PAD.l - PAD.r
  const innerH = H - PAD.t - PAD.b
  const max = Math.max(1, ...counts)
  const bw = innerW / counts.length
  const cx = (i) => PAD.l + bw * (i + 0.5)
  const cy = (c) => PAD.t + innerH - (c / max) * innerH
  const base = PAD.t + innerH

  // A Catmull-Rom spline through the bar tops, written as cubic segments.
  const pts = counts.map((c, i) => [cx(i), cy(c)])
  let d = `M${pts[0][0]},${pts[0][1]}`
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] || pts[i]
    const p1 = pts[i]
    const p2 = pts[i + 1]
    const p3 = pts[i + 2] || p2
    d += ` C${p1[0] + (p2[0] - p0[0]) / 6},${p1[1] + (p2[1] - p0[1]) / 6}`
      + ` ${p2[0] - (p3[0] - p1[0]) / 6},${p2[1] - (p3[1] - p1[1]) / 6}`
      + ` ${p2[0]},${p2[1]}`
  }

  const ax = average === null ? null : PAD.l + bw * (average + 0.5)

  return (
    <svg
      ref={box}
      className="qr-curve"
      viewBox={`0 0 ${W} ${H}`}
      height={H}
      role="img"
      aria-label={`Scores today, with yours marked at ${score}`}
    >
      <path d={`${d} L${pts[pts.length - 1][0]},${base} L${pts[0][0]},${base} Z`} className="qr-curve-area" />
      {counts.map((c, i) => {
        const h = (c / max) * innerH
        return (
          <rect
            key={i}
            x={cx(i) - bw * 0.32}
            y={base - h}
            width={bw * 0.64}
            height={Math.max(1, h)}
            rx="3"
            className={`qr-bar${i === score ? ' is-you' : ''}`}
          />
        )
      })}
      <path d={d} className="qr-curve-line" />
      {ax !== null && (
        <>
          <line x1={ax} y1={PAD.t - 4} x2={ax} y2={base} className="qr-avg-line" />
          <text x={ax} y={PAD.t - 10} textAnchor="middle" className="qr-avg-label">
            avg {average.toFixed(1)}
          </text>
        </>
      )}
      <line x1={cx(score)} y1={PAD.t - 2} x2={cx(score)} y2={base} className="qr-you-line" />
      <text x={cx(score)} y={PAD.t - 10} textAnchor="middle" className="qr-you-label">YOU</text>
      {counts.map((c, i) => (
        <text
          key={i}
          x={cx(i)}
          y={H - 10}
          textAnchor="middle"
          className={`qr-bar-label${i === score ? ' is-you' : ''}`}
        >
          {i}
        </text>
      ))}
    </svg>
  )
}

/**
 * The reading quest's end screen.
 *
 * Why it is not the homework results report. That report answers "how did I
 * do on this paper, question by question" and answers it well - a sortable
 * breakdown, a class comparison, a historical percentile. It is the right
 * screen for a paper a teacher set and will go through in class.
 *
 * The quest is a different thing: six questions, every day, for the whole
 * school, and nobody is going through it in class. So this has one job - tell
 * a child what they got, how that compares and that it counted for something,
 * in about four seconds, because that is how long they will look at it before
 * pressing on to the next paper. Hence three numbers and a curve, and hence
 * the experience bar, which is the part that makes a daily habit feel like it
 * accumulates.
 *
 * The average and the curve are the *band*, not the class: everybody in Year
 * 6 reads the same three papers, which is the only reason a daily
 * distribution has enough people in it to mean anything. A single class of
 * eight would make a curve out of eight dots.
 *
 * @param {object} props
 * @param {string} props.title the paper's title
 * @param {string} [props.genre] news, essay or fiction
 * @param {string} [props.band] y6 or y9
 * @param {number} props.score right answers
 * @param {number} props.total marks available
 * @param {Array} props.cohort every sitting of this paper, for the curve
 * @param {string} props.studentId
 * @param {string} props.quizSetId the paper just sat
 * @param {string} props.todayKey the Sydney date
 * @param {{title: string, genre: string, minutes: number, quizSetId: string}|null}
 *   [props.next] the next paper of today's three, if one is unread
 * @param {(quizSetId: string) => void} [props.onOpenNext]
 * @param {() => void} props.onReview
 * @param {() => void} props.onExit
 */
function QuestResults({
  title, genre, band, score, total, cohort, studentId, quizSetId, todayKey,
  next, onOpenNext, onReview, onExit,
}) {
  // XP before and after, both counted from the record rather than tracked.
  //
  // `gained` is the difference rather than score x 10 on purpose: a paper sat
  // twice pays only for the better sitting, so a re-sit that went worse has
  // gained nothing and this says so instead of awarding XP twice.
  const { before, after, gained } = useMemo(() => {
    const mine = getHomeworkAttemptsForStudent(studentId)
    const now = xpFromAttempts(mine)
    const without = xpFromAttempts(mine.filter((a) => a.quizSetId !== quizSetId))
    return { before: without, after: now, gained: Math.max(0, now - without) }
  }, [studentId, quizSetId])

  const was = levelFromXp(before)
  const now = levelFromXp(after)
  const levelledUp = now.level > was.level

  const spread = useMemo(() => distribution(cohort, total), [cohort, total])
  const pct = total > 0 ? Math.round((score / total) * 100) : 0
  const percentile = percentileOf(spread.counts, score)
  const beat = spread.counts.slice(0, score).reduce((a, b) => a + b, 0)

  const shownScore = Math.round(useCountUp(score, 900))
  const shownPct = Math.round(useCountUp(pct, 900))
  const shownAvg = useCountUp(spread.average ?? 0, 1100)
  const shownPctile = Math.round(useCountUp(percentile ?? 0, 1400))
  const shownXp = Math.round(useCountUp(gained, 1200))

  // The bar is filled on a transition, and a transition needs a frame at the
  // old width first or it has nothing to animate from.
  const [filled, setFilled] = useState(false)
  useEffect(() => {
    const id = requestAnimationFrame(() => requestAnimationFrame(() => setFilled(true)))
    return () => cancelAnimationFrame(id)
  }, [])

  // Where the two segments of the bar sit. When the paper took them past a
  // level the bar is shown in the level they are *now* in, filled from its
  // floor - the alternative is a bar that runs off the end and comes back,
  // which reads as a bug rather than as a level-up.
  const oldPct = levelledUp ? 0 : Math.round((was.into / now.span) * 100)
  const newPct = Math.round((now.into / now.span) * 100)

  return (
    <div className="qr-backdrop">
      <div className="qr-sheet">

        <div className="qr-head">
          <span className="qr-kicker">QUEST COMPLETE</span>
          <h2 className="qr-title">{title}</h2>
          <p className="qr-sub">
            {[GENRE_LABEL[genre] || genre, BAND_LABEL[band] || band].filter(Boolean).join(' · ')}
          </p>
        </div>

        {/* The experience bar. */}
        <section className="qr-xp" aria-label="Experience">
          <div className="qr-xp-top">
            <div className={`qr-xp-badge${levelledUp ? ' is-up' : ''}`}>
              <span className="qr-xp-badge-n">{now.level}</span>
              <span className="qr-xp-badge-l">LEVEL</span>
            </div>
            <div className="qr-xp-meta">
              <span className="qr-xp-gain">+{shownXp} XP</span>
              <span className="qr-xp-next">
                {levelledUp
                  ? `Level ${now.level} reached · ${now.toNext.toLocaleString()} XP to ${now.level + 1}`
                  : `${now.toNext.toLocaleString()} XP to level ${now.level + 1}`}
              </span>
            </div>
          </div>
          <div className="qr-xp-track">
            <span className="qr-xp-old" style={{ width: `${oldPct}%` }} />
            {/* Anchored where the old fill ends and grown from nothing, so the
                bright part of the bar is exactly what was just earned. */}
            <span
              className="qr-xp-new"
              style={{ left: `${oldPct}%`, width: filled ? `${Math.max(0, newPct - oldPct)}%` : 0 }}
            />
          </div>
          <div className="qr-xp-nums">
            <span>{now.floor.toLocaleString()} XP</span>
            <span>{now.ceil.toLocaleString()} XP &middot; Level {now.level + 1}</span>
          </div>
        </section>

        {/* The three numbers. */}
        <section className="qr-stats">
          <div className="qr-stat is-you">
            <span className="qr-stat-label">YOUR SCORE</span>
            <span className="qr-stat-val">{shownScore}<small>/{total}</small></span>
            <span className="qr-stat-sub">{shownPct}% correct</span>
          </div>
          <div className="qr-stat">
            <span className="qr-stat-label">{(BAND_LABEL[band] || 'CLASS').toUpperCase()} AVERAGE</span>
            <span className="qr-stat-val">
              {spread.average === null ? '—' : shownAvg.toFixed(1)}
            </span>
            <span className="qr-stat-sub">
              {spread.n ? `from ${spread.n} who have read it` : 'you are the first'}
            </span>
          </div>
          <div className="qr-stat is-rank">
            <span className="qr-stat-label">WHERE YOU SIT</span>
            <span className="qr-stat-val">
              {percentile === null ? '—' : <>{shownPctile}<small>th</small></>}
            </span>
            <span className="qr-stat-sub">{percentile === null ? 'nobody else yet' : 'percentile'}</span>
          </div>
        </section>

        {/* The distribution. Held back until somebody else has sat it: a
            curve of one reader is a picture of nothing. */}
        {spread.n > 1 && (
          <section className="qr-dist">
            <div className="qr-dist-head">
              <span className="qr-dist-title">{(BAND_LABEL[band] || 'EVERYONE').toUpperCase()}, TODAY</span>
              <span className="qr-dist-legend">Your score <b>{score} / {total}</b></span>
            </div>
            <Curve counts={spread.counts} score={score} average={spread.average} />
            <p className="qr-dist-foot">
              You did better than <strong>{beat}</strong> of the <strong>{spread.n}</strong> readers
              who have finished it today.
            </p>
          </section>
        )}

        <QuestWeek studentId={studentId} todayKey={todayKey} compact />

        {next && onOpenNext && (
          <div className="qr-next">
            <span className="qr-next-txt">
              <b>Next: {/^[aeiou]/i.test(GENRE_LABEL[next.genre] || '') ? 'an' : 'a'}{' '}
                {(GENRE_LABEL[next.genre] || next.genre || 'paper').toLowerCase()}</b>
              <span>{next.title}{next.minutes ? ` · about ${next.minutes} minutes` : ''}</span>
            </span>
            <button className="btn" onClick={() => onOpenNext(next.quizSetId)}>READ IT</button>
          </div>
        )}

        {/* Stacked, not side by side. These are not a pair of equal choices:
            going through the answers is the one worth taking. */}
        <div className="qr-acts">
          <button className="btn btn-outline" onClick={onReview}>GO THROUGH THE ANSWERS</button>
          <button className="btn btn-outline" onClick={onExit}>BACK TO QUEST HOME</button>
        </div>
      </div>
    </div>
  )
}

export default QuestResults
