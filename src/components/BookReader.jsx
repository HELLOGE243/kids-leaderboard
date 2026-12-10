import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { getChapterPages } from '../data/books.js'
import { markChapterRead, CHAPTER_TOKENS } from '../data/store.js'
import { dwellSecondsFor } from '../data/bookReader.js'

/**
 * The reader: one chapter, a page at a time, paced.
 *
 * WHAT THE GATE IS AND IS NOT
 *
 * A page will not turn until it has been open long enough for the words on
 * it to have been read, at 400 words a minute - faster than any child in the
 * school reads, so it is never what is holding up somebody who is actually
 * reading. Reaching the last page is what earns the tick.
 *
 * It is worth being straight about what that buys. This is a timer in a
 * browser: a child who opens the developer tools can tick a chapter they
 * have not opened, and no amount of work here changes that, because the
 * clock, the page count and the button all have to be on their machine. The
 * gate is not a lock. It is there so that "I have read this" means something
 * to the child pressing it - the same reason the reading challenge made you
 * hold a piece open before you could mark it read. The honest ceiling on
 * client-side enforcement is that it stops skimming, not cheating.
 *
 * Two things it does do properly, because both are the ordinary case rather
 * than the adversarial one:
 *
 * The clock stops when the tab is hidden. Otherwise the whole gate is "open
 * the chapter, go and watch something, come back and press Next eleven
 * times", which is not even cheating - it is what a bored child would do
 * without meaning anything by it.
 *
 * A page already passed turns freely. Being made to sit through the dwell
 * again to look back at something two pages ago would teach a child never to
 * look back, which is the opposite of the point.
 *
 * @param {object} props
 * @param {{id: string, name: string}} props.student
 * @param {object} props.book the shelf record
 * @param {number} props.chapterNo which chapter
 * @param {boolean} [props.alreadyRead] true when they have finished it before
 * @param {() => void} props.onClose
 * @param {() => void} [props.onFinished] told when the tick is earned
 */
function BookReader({ student, book, chapterNo, alreadyRead = false, onClose, onFinished }) {
  const [chapter, setChapter] = useState(null)
  const [failed, setFailed] = useState(false)
  const [idx, setIdx] = useState(0)
  const [furthest, setFurthest] = useState(0)
  const [held, setHeld] = useState(0)          // seconds on this page, visible only
  const [done, setDone] = useState(alreadyRead)
  const spent = useRef(0)                       // seconds in the chapter, for the log
  const bodyRef = useRef(null)

  // Where they got to last time, so a closed tab does not cost a child the
  // whole chapter over again. Deliberately local: it is a convenience, and
  // writing a Firestore document on every page turn would be forty writes a
  // chapter per child to store something nothing else ever reads.
  const resumeKey = `cs_book_${student?.id || 'anon'}_${book?.id}_${chapterNo}`

  // Fetches once, and resets nothing. The caller gives this component a key
  // of the book and chapter, so opening a different chapter is a fresh mount
  // with fresh state rather than this effect clearing six pieces of it - the
  // version that did that cleared them in the effect body, which is a render
  // cascade and would have left a half-reset reader on screen for a frame.
  useEffect(() => {
    let alive = true
    getChapterPages(book?.id, chapterNo).then((got) => {
      if (!alive) return
      if (!got) { setFailed(true); return }
      setChapter(got)
      let at = 0
      try { at = Math.floor(Number(localStorage.getItem(resumeKey)) || 0) } catch { /* blocked */ }
      const start = Math.min(Math.max(0, at), got.pages.length - 1)
      setIdx(start)
      setFurthest(start)
    })
    return () => { alive = false }
  }, [book?.id, chapterNo, resumeKey])

  // The clock. Quarter-second ticks so the countdown does not visibly stutter,
  // and nothing is counted while the tab is in the background.
  useEffect(() => {
    if (!chapter || done) return undefined
    const t = setInterval(() => {
      if (document.visibilityState !== 'visible') return
      setHeld((s) => s + 0.25)
      spent.current += 0.25
    }, 250)
    return () => clearInterval(t)
  }, [chapter, done, idx])

  const pages = chapter?.pages || []
  const page = pages[idx] || { paragraphs: [], words: 0 }
  const needed = useMemo(() => dwellSecondsFor(page.words), [page.words])
  // A page seen before turns freely; one being read for the first time waits.
  const passed = idx < furthest
  const left = Math.max(0, Math.ceil(needed - held))
  const canTurn = passed || left === 0
  const onLast = idx >= pages.length - 1

  const go = useCallback((to) => {
    const at = Math.min(Math.max(0, to), pages.length - 1)
    setIdx(at)
    setHeld(0)
    setFurthest((f) => {
      const next = Math.max(f, at)
      try { localStorage.setItem(resumeKey, String(next)) } catch { /* blocked */ }
      return next
    })
    bodyRef.current?.scrollTo?.({ top: 0 })
  }, [pages.length, resumeKey])

  function finish() {
    if (!canTurn || done) return
    markChapterRead(student?.id, book?.id, chapterNo, Math.round(spent.current))
    try { localStorage.removeItem(resumeKey) } catch { /* blocked */ }
    setDone(true)
    onFinished?.()
  }

  // Page turning from the keyboard, which is how anybody reading on a laptop
  // will reach for it. The gate is checked here too rather than only on the
  // button - a shortcut that skipped it would be the whole feature undone.
  useEffect(() => {
    function onKey(e) {
      if (e.key === 'ArrowLeft' && idx > 0) { e.preventDefault(); go(idx - 1) }
      if (e.key === 'ArrowRight' && canTurn && !onLast) { e.preventDefault(); go(idx + 1) }
      if (e.key === 'Escape') onClose?.()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [idx, canTurn, onLast, go, onClose])

  if (failed) {
    return (
      <div className="kr">
        <div className="kr-shell">
          <p className="kr-empty">
            That chapter would not open. Tell a teacher which book and which chapter,
            and read something else in the meantime.
          </p>
          <button className="btn btn-outline" onClick={onClose}>&larr; Back to the shelf</button>
        </div>
      </div>
    )
  }

  if (!chapter) {
    return (
      <div className="kr">
        <div className="kr-shell"><p className="kr-empty">Opening the book&hellip;</p></div>
      </div>
    )
  }

  return (
    <div className="kr">
      <header className="kr-top">
        <button className="kr-close" onClick={onClose} aria-label="Back to the shelf">&larr;</button>
        <div className="kr-top-mid">
          <span className="kr-book">{book?.title}</span>
          <span className="kr-chapter">{chapter.title}</span>
        </div>
        <span className="kr-mins">{chapter.minutes} min</span>
      </header>

      <div className="kr-shell">
        <article className="kr-paper" ref={bodyRef}>
          {page.paragraphs.length
            ? page.paragraphs.map((p, i) => <p key={i} className="kr-para">{p}</p>)
            : <p className="kr-para kr-para-empty">(this page came through empty)</p>}
        </article>
      </div>

      <footer className="kr-foot">
        <div className="kr-pips" aria-hidden="true">
          {pages.map((_, i) => (
            <span key={i} className={`kr-pip${i <= furthest ? ' is-read' : ''}${i === idx ? ' is-here' : ''}`} />
          ))}
        </div>

        <div className="kr-controls">
          <button className="kr-turn" onClick={() => go(idx - 1)} disabled={idx === 0}>
            &larr; Back
          </button>

          <span className="kr-count">page {idx + 1} of {pages.length}</span>

          {done ? (
            <span className="kr-done">&#10003; Chapter read</span>
          ) : onLast ? (
            <button className="kr-finish" onClick={finish} disabled={!canTurn}>
              {canTurn
                ? `I have read this — collect ${CHAPTER_TOKENS} tokens`
                : `Keep reading… ${left}s`}
            </button>
          ) : (
            <button className="kr-turn kr-turn-on" onClick={() => go(idx + 1)} disabled={!canTurn}>
              {canTurn ? 'Next →' : `Next in ${left}s`}
            </button>
          )}
        </div>

        {/* Said once, on the first page that is actually waiting, and never
            again. A child who is reading normally should never learn there
            was a gate; one who is clicking straight through should be told
            why it will not let them, rather than left pressing a dead
            button. */}
        {!canTurn && !done && (
          <p className="kr-note">The page turns when there has been time to read it.</p>
        )}
      </footer>
    </div>
  )
}

export default BookReader
