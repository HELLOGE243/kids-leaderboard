import { useState } from 'react'
import DailyQuest from './DailyQuest.jsx'
import Library from './Library.jsx'

/**
 * Reading Quest: the daily quest and the Library, behind one door.
 *
 * "Reading Quest" is what it is called everywhere a student sees it. The file
 * and the component keep the older Reading Room name: renaming them would
 * touch every import for no change a student could notice.
 *
 * There were three tabs. The middle one, Set Readings, was the reading
 * challenge - one article a day, pasted in by a teacher, with a hold-it-open
 * timer before you could mark it read. It has gone, and the books on the
 * Library's shelf do that job now: a chapter a day out of a real novel, paced
 * page by page rather than by one timer over the whole piece, and chosen once
 * per book instead of typed in every day.
 *
 * Each page keeps its own screen whole; this draws the header and the Back
 * button once, and tells the page not to draw its own.
 *
 * @param {object} props
 * @param {object} props.student
 * @param {number} props.due how many chapters are outstanding, for the badge
 * @param {() => void} props.onBack
 * @param {(quizSetId: string) => void} props.onOpenQuiz opens one of today's
 *   papers in the homework player, which is what sits a quest paper
 */
function ReadingRoom({ student, due = 0, onBack, onOpenQuiz }) {
  // The quest first, because it is the thing with a deadline on it.
  const [tab, setTab] = useState('quest')

  return (
    <div className="rr-page">
      <header className="rr-top">
        <button className="btn btn-outline" onClick={onBack}>&larr; Back</button>
        <div className="rr-top-mid">
          <h2 className="rr-title rr-title-gilt">Reading Quest</h2>
          <span className="rr-sub">Today&rsquo;s three, and the shelf</span>
        </div>
      </header>

      <nav className="rr-tabs rr-tabs-gilt">
        <button
          className={`rr-tab${tab === 'quest' ? ' rr-tab-on' : ''}`}
          onClick={() => setTab('quest')}
        >
          Today&rsquo;s Quest
        </button>
        <button
          className={`rr-tab${tab === 'library' ? ' rr-tab-on' : ''}`}
          onClick={() => setTab('library')}
        >
          Library
          {due > 0 && <span className="rr-tab-badge">{due}</span>}
        </button>
      </nav>

      <div className="rr-body">
        {tab === 'quest' && <DailyQuest student={student} onBack={onBack} onOpenQuiz={onOpenQuiz} embedded />}
        {tab === 'library' && <Library student={student} onBack={onBack} embedded />}
      </div>
    </div>
  )
}

export default ReadingRoom
