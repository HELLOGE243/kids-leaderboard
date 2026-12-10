import { useCallback, useEffect, useMemo, useState } from 'react'
import BookReader from './BookReader.jsx'
import { getBooks, todayKey } from '../data/books.js'
import { getBookLog } from '../data/store.js'
import { weekDays } from '../data/questXp.js'
import {
  bookWeek, bookStreak, owedChapters, chapterDueFor, suitsBand, isRunning, isUpcoming,
  BOOK_WEEK_TARGET,
} from '../data/bookReader.js'

const DAY_NAMES = ['M', 'T', 'W', 'T', 'F', 'S', 'S']

/**
 * The books a child is reading this week.
 *
 * Covers first, deliberately. A child picks up a book because of what it
 * looks like, and a list of titles with a Read button is a homework
 * checklist - which is what this shelf is trying not to be. The cover is the
 * biggest thing on the card and the chapter number is small beside it.
 *
 * Its own count, not the quest's. The quest strip is three comprehension
 * papers a day and this is one chapter a day; folding them together would
 * mean a child who read every chapter and sat no papers looked like they had
 * done nothing, and the reward for one would be earned by doing the other.
 *
 * @param {object} props
 * @param {{id: string, name: string, yearGroup?: string}} props.student
 * @param {() => void} [props.onChanged] told when a chapter is finished, so a
 *   badge somewhere else can catch up
 */
function BookShelf({ student, onChanged }) {
  const [books, setBooks] = useState(null)
  const [tick, setTick] = useState(0)
  const [reading, setReading] = useState(null)   // {book, n}
  const today = todayKey()

  useEffect(() => {
    let alive = true
    getBooks().then((rows) => { if (alive) setBooks(rows) })
    return () => { alive = false }
  }, [])

  // `tick` is not read in here, and it is not a stale dependency either: the
  // log is read out of the mutable store, so finishing a chapter changes what
  // getBookLog returns without changing any argument to it. Bumping tick is
  // how this screen is told to look again - the same way the quest board
  // re-reads its attempts.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const log = useMemo(() => getBookLog(student?.id), [student?.id, tick])

  // Only this reader's band, and only books that have started or are about to.
  // A book that finished a fortnight ago is not this week's reading, and a
  // shelf that keeps everything ever set stops being a shelf.
  const mine = useMemo(() => (books || [])
    .filter((b) => suitsBand(b, student?.yearGroup))
    .filter((b) => isRunning(b, today) || isUpcoming(b, today))
    .filter((b) => isUpcoming(b, today)
      || chapterDueFor(b, today) > 0
      || owedChapters([b], log, today, student?.yearGroup).length > 0),
  [books, student?.yearGroup, today, log])

  const days = useMemo(() => weekDays(today), [today])
  const owed = useMemo(
    () => owedChapters(books || [], log, today, student?.yearGroup),
    [books, log, today, student?.yearGroup])
  const streak = useMemo(() => bookStreak(books || [], log, today), [books, log, today])

  // Read this week, across every book, which is what the strip counts to.
  const weekDone = useMemo(() => (books || [])
    .reduce((n, b) => n + bookWeek(b, log, days, today).done, 0), [books, log, days, today])

  const read = useMemo(
    () => new Set(log.map((e) => `${e.bookId}#${Number(e.n)}`)), [log])

  const finished = useCallback(() => { setTick((n) => n + 1); onChanged?.() }, [onChanged])

  if (reading) {
    return (
      <BookReader
        // Keyed on which chapter, so moving from one to another is a fresh
        // mount: the reader starts clean rather than clearing its own state.
        key={`${reading.book.id}-${reading.n}`}
        student={student}
        book={reading.book}
        chapterNo={reading.n}
        alreadyRead={read.has(`${reading.book.id}#${reading.n}`)}
        onClose={() => setReading(null)}
        onFinished={finished}
      />
    )
  }

  if (books === null) return <p className="lib-empty">Fetching the shelf&hellip;</p>

  if (!mine.length) {
    return (
      <p className="lib-empty">
        No book set for you just now. When a teacher puts one on the shelf, its cover
        appears here with a chapter a day.
      </p>
    )
  }

  return (
    <section className="bs">
      <div className="bs-week">
        <span className="bs-week-title">THIS WEEK</span>
        <span className="bs-week-count"><b>{weekDone}</b> of {BOOK_WEEK_TARGET} chapters</span>
        {streak > 0 && (
          <span className="bs-streak">{streak} day{streak === 1 ? '' : 's'} in a row</span>
        )}
      </div>

      <div className="bs-covers">
        {mine.map((book) => {
          const w = bookWeek(book, log, days, today)
          const todayN = chapterDueFor(book, today)
          const todayDone = todayN > 0 && read.has(`${book.id}#${todayN}`)
          const upcoming = isUpcoming(book, today)
          const chapter = (n) => book.chapters?.find((c) => Number(c.n) === n)

          return (
            <article key={book.id} className={`bs-card${todayDone ? ' is-done' : ''}`}>
              <div className="bs-cover-wrap">
                {book.cover
                  ? <img className="bs-cover" src={book.cover} alt={`${book.title} cover`} />
                  : (
                    <div className="bs-cover bs-cover-none">
                      <span className="bs-cover-title">{book.title}</span>
                      {book.author && <span className="bs-cover-author">{book.author}</span>}
                    </div>
                  )}
                {todayDone && <span className="bs-cover-tick" aria-label="Read today">&#10003;</span>}
              </div>

              <div className="bs-body">
                <h3 className="bs-title">{book.title}</h3>
                {book.author && <p className="bs-author">{book.author}</p>}

                {/* The week as the book sets it. A day the book sets nothing
                    on is drawn blank rather than as a miss - a book that
                    finishes on Thursday has not failed on Friday. */}
                <div className="bs-days" aria-label="This book this week">
                  {w.days.map((d, i) => (
                    <span
                      key={d.key}
                      className={`bs-day${d.n ? '' : ' is-blank'}${d.done ? ' is-done' : ''}`
                        + `${d.today ? ' is-today' : ''}${d.future ? ' is-ahead' : ''}`}
                      title={d.n ? `${d.key}: chapter ${d.n}${d.done ? ', read' : ''}` : d.key}
                    >
                      <span className="bs-day-name">{DAY_NAMES[i]}</span>
                      <span className="bs-day-mark">{d.done ? '✓' : (d.n || '·')}</span>
                    </span>
                  ))}
                </div>

                {upcoming ? (
                  <p className="bs-upcoming">Starts {prettyDay(book.startDate)}</p>
                ) : todayN > 0 ? (
                  <>
                    <p className="bs-chapter-name">
                      {chapter(todayN)?.title || `Chapter ${todayN}`}
                      {chapter(todayN)?.minutes ? ` · about ${chapter(todayN).minutes} min` : ''}
                    </p>
                    <button
                      className={todayDone ? 'bs-open' : 'bs-open is-primary'}
                      onClick={() => setReading({ book, n: todayN })}
                    >
                      {todayDone ? 'Read it again' : 'Read today’s chapter'}
                    </button>
                  </>
                ) : (
                  <p className="bs-chapter-name bs-none">Nothing set today</p>
                )}
              </div>
            </article>
          )
        })}
      </div>

      {/* Missed days, oldest first. Handed over rather than counted against
          them: a chapter read a day late is a chapter read. */}
      {owed.filter((o) => o.due < today).length > 0 && (
        <div className="bs-owed">
          <h4 className="bs-owed-title">Still to read</h4>
          <p className="bs-owed-note">Days you missed, oldest first. They still count.</p>
          {owed.filter((o) => o.due < today).slice(0, 8).map((o) => (
            <div key={`${o.book.id}-${o.n}`} className="bs-owed-row">
              <span className="bs-owed-what">
                <b>{o.book.title}</b>
                <span className="bs-owed-ch">
                  {o.book.chapters?.find((c) => Number(c.n) === o.n)?.title || `Chapter ${o.n}`}
                  {' · '}{prettyDay(o.due)}
                </span>
              </span>
              <button className="bs-open" onClick={() => setReading({ book: o.book, n: o.n })}>
                Read
              </button>
            </div>
          ))}
        </div>
      )}
    </section>
  )
}

/** "Monday 14 December", or the raw date if it will not parse. */
function prettyDay(iso) {
  const d = new Date(`${iso}T00:00:00`)
  if (Number.isNaN(d.getTime())) return iso || ''
  return d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' })
}

export default BookShelf
