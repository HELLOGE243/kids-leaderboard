import { useState, useEffect, useRef } from 'react'
import { loadOwnContact, refreshSharedData, ensureQuizSetsLoaded, loadDailyQuest } from '../data/firebase.js'
import QuestResults from '../components/QuestResults.jsx'
import { isQuestSet } from '../data/questXp.js'
import { extractTabLabel } from '../utils/extractLabel.js'
import { renderMath } from '../utils/renderMath.js'
import { prepareMath } from '../utils/mathify.js'
import {
  getCoursesForStudent,
  getCourseById,
  getClassesForStudent,
  getClassById,
  getImportedQuizSet,
  getHomeworkAttempt,
  getHomeworkAttemptsForQuiz,
  getHomeworkAttemptsForStudent,
  submitHomeworkAttempt,
  submitHomeworkRedo,
  sendBroadcast,
  getLatestHomeworkRedo,
  fixMojibake,
  unescapeHtml,
  getStudentById,
  addCoins,
  addTokens,
  saveHomeworkReviewState,
  getHomeworkReviewState,
  getHomeworkStart,
  startHomeworkCourse,
  getUnlockedModuleCount,
  snapshotAttempt,
  refreshQuizSetFromCloud,
  effectiveTimeLimit,
  quizResultsVisible,
  courseForQuizSet,
  attemptAwaitsMarking,
  getTrialCourseReport,
  reconcileAttemptWithArchive,
  getModuleDeadline,
  addDojoCard,
  getSharedExplanation,
  saveSharedExplanation,
  getSharedModelAnswers,
  saveSharedModelAnswer,
  getShortAnswerMark,
  markDojoAskTeacher,
  sendQuestionToTeachers,
  getStudentPercentile,
  getAllAttemptsForQuizSet,
  getWritingMark,
  isWritingType,
  saveWritingRewrite,
  getWritingRewrite,
  WRITING_RUBRIC,
  WRITING_SCORE_LABELS,
  WRITING_SCORE_FILL,
  WRITING_SCORE_INK,
  reportQuestionError,
  reportExplanation,
  addToVocabBank,
  saveHomeworkProgress,
  getHomeworkProgress,
  clearHomeworkProgress,
  resetQuizForStudent,
} from '../data/store.js'
import { RichText, stripPastedColours, default as RichTextEditor } from '../components/RichTextEditor.jsx'
import { playCoinSound } from '../utils/soundManager.js'
import { resolveImages } from '../data/imageStore.js'
import { remarkWritingRewrite, markShortAnswers } from '../utils/aiChat.js'
import { flushPendingWrites } from '../data/firebase.js'
import { pendingArchiveWrites, studentRecordReady } from '../data/store.js'
import { onDataChange } from '../data/firebase.js'
import { parseVideoUrl } from '../utils/video.js'
import { useScreenGuard } from '../utils/screenGuard.js'
import { setSittingActive } from '../utils/activeSitting.js'
import ReportIssueModal from '../components/ReportIssueModal.jsx'
import AskTeacherConfirm from '../components/AskTeacherConfirm.jsx'
import ClozeGapReview from '../components/ClozeGapReview.jsx'
import ClozeText from '../components/ClozeText.jsx'
import TrialReport from '../components/TrialReport.jsx'
import ReviewHelp from '../components/ReviewHelp.jsx'
import SpeakButton from '../components/SpeakButton.jsx'
import GuidedWriting from '../components/GuidedWriting.jsx'
import { askWritingCoach } from '../data/writingCoach.js'
import { writingSessionId, loadWritingSession, saveWritingSession } from '../data/firebase.js'
import { countSentences } from '../utils/writingText.js'
import { stopSpeaking } from '../utils/speech.js'
import { checkExplanation, parseExplanation, generateWordDefinition, generateExplanation } from '../utils/aiChat.js'
import { classCorrectPct } from '../data/classStats.js'
import TrainingDojoLauncher from '../components/TrainingDojoLauncher.jsx'
import { subjectOfQuizSet, isQuestionCorrect, isAnswered } from '../data/store.js'
import * as SA from '../data/shortAnswer.js'

const TRIAL_INSTRUCTIONS = {
  'sel-reading': { heading: 'Selective High School Placement Practice Test', subject: 'Reading', body: `<p><b>INSTRUCTIONS</b></p><p><b>Please read these instructions carefully.</b></p><p>You have <b>45 minutes</b> to complete <b>17 questions</b> in this test.</p><p>For Questions 1–8, choose <b>one</b> correct answer to each question.</p><p>For Question 9, choose the <b>eight</b> correct answers.</p><p>For Questions 10–15, choose <b>one</b> correct answer to each question.</p><p>For Question 16, choose the <b>six</b> correct answers.</p><p>For Question 17, choose the <b>ten</b> correct answers.</p><p>You will <b>not</b> lose marks for incorrect answers, so you should attempt <b>all</b> questions.</p><p>Please note that some words and phrases are in bold in the texts as they are referred to in some questions.</p><p>Calculators and dictionaries are not allowed.</p>` },
  'sel-math': { heading: 'Selective High School Placement Practice Test', subject: 'Mathematical Reasoning', body: `<p><b>INSTRUCTIONS</b></p><p><b>Please read these instructions carefully.</b></p><p>You have <b>40 minutes</b> to complete <b>35 questions</b> in this test.</p><p>For each question there are five possible answers. Choose the one correct answer.</p><p>You will <b>not</b> lose marks for incorrect answers, so you should attempt <b>all</b> questions.</p><p>Calculators and dictionaries are not allowed.</p>` },
  'sel-thinking': { heading: 'Selective High School Placement Practice Test', subject: 'Thinking Skills', body: `<p><b>INSTRUCTIONS</b></p><p><b>Please read these instructions carefully.</b></p><p>You have <b>40 minutes</b> to complete <b>40 questions</b> in this test.</p><p>For each question there are four possible answers. Choose the one correct answer.</p><p>You will <b>not</b> lose marks for incorrect answers, so you should attempt <b>all</b> questions.</p><p>Calculators and dictionaries are not allowed.</p>` },
  'sel-writing': { heading: 'Selective High School Placement Practice Test', subject: 'Writing', body: `<p><b>INSTRUCTIONS</b></p><p><b>Please read these instructions carefully.</b></p><p>You have <b>30 minutes</b> to complete this test.</p><p>This test contains one task.</p><p>The task provides an opportunity for you to show how well you can choose, develop and organise ideas and communicate them effectively in writing.</p><p>Before you begin writing, take time to think carefully about what you need to say and the ways in which the organisation and layout of your response might help express your message.</p><p>You will receive a higher mark if you produce an original and engaging response to the writing task.</p><p>You will receive a lower mark if your writing does not address the topic outlined in the writing task.</p><p>Calculators and dictionaries are not allowed.</p>` },
  'oc-reading': { heading: 'Opportunity Class Placement Practice Test', subject: 'Reading', body: `<p><b>INSTRUCTIONS</b></p><p><b>Please read these instructions carefully.</b></p><p>You have <b>40 minutes</b> to complete <b>14 questions</b> in this test.</p><p>For Questions 1–6, choose <b>one</b> correct answer to each question.</p><p>For Question 7, choose the <b>eight</b> correct answers.</p><p>For Questions 8–12, choose <b>one</b> correct answer to each question.</p><p>For Question 13, choose the <b>six</b> correct answers.</p><p>For Question 14, choose the <b>eight</b> correct answers.</p><p>You will <b>not</b> lose marks for incorrect answers, so you should attempt <b>all</b> questions.</p><p>Please note that some words and phrases are in bold in the texts as they are referred to in some questions.</p><p>Calculators and dictionaries are not allowed.</p>` },
  'oc-math': { heading: 'Opportunity Class Placement Practice Test', subject: 'Mathematical Reasoning', body: `<p><b>INSTRUCTIONS</b></p><p><b>Please read these instructions carefully.</b></p><p>You have <b>40 minutes</b> to complete <b>35 questions</b> in this test.</p><p>For each question there are five possible answers. Choose the one correct answer.</p><p>You will <b>not</b> lose marks for incorrect answers, so you should attempt <b>all</b> questions.</p><p>Calculators and dictionaries are not allowed.</p>` },
  'oc-thinking': { heading: 'Opportunity Class Placement Practice Test', subject: 'Thinking Skills', body: `<p><b>INSTRUCTIONS</b></p><p><b>Please read these instructions carefully.</b></p><p>You have <b>30 minutes</b> to complete <b>30 questions</b> in this test.</p><p>For each question there are four possible answers. Choose the one correct answer.</p><p>You will <b>not</b> lose marks for incorrect answers, so you should attempt <b>all</b> questions.</p><p>Calculators and dictionaries are not allowed.</p>` },
}

function AnimatedNumber({ target, duration = 1200 }) {
  const [value, setValue] = useState(0)
  const ref = useRef(null)
  useEffect(() => {
    const start = performance.now()
    function tick(now) {
      const elapsed = now - start
      const progress = Math.min(elapsed / duration, 1)
      const eased = 1 - Math.pow(1 - progress, 3)
      setValue(Math.round(eased * target))
      if (progress < 1) ref.current = requestAnimationFrame(tick)
    }
    ref.current = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(ref.current)
  }, [target, duration])
  return value
}

function ordinal(n) {
  if (n === 1) return '1st'
  if (n === 2) return '2nd'
  if (n === 3) return '3rd'
  return `${n}th`
}

/** The Sydney date, because the quest is set on a Sydney date. */
function questTodayKey() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Australia/Sydney', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date())
}

function rankColor(n) {
  if (n === 1) return '#FFDF00'
  if (n === 2) return '#c0c0c0'
  if (n === 3) return '#cd7f32'
  return '#fff'
}

function HwResults({ title, score, total, pct, coins, grade, gradeColor, rank, totalStudents, classAvgPct, classAvgScore, classMedianScore, classTopScore, totalBalance, awaitingMarking, percentile, historicalAttempts, timeTaken, avgTimeTaken, questionsCorrect, questionsSkipped, questionBreakdown, isRedo, onGoToQuestion, onReview, onExit }) {
  const [sortBy, setSortBy] = useState('number')
  const [sortAsc, setSortAsc] = useState(true)

  const sortedBreakdown = [...questionBreakdown].sort((a, b) => {
    if (sortBy === 'number') return sortAsc ? a.num - b.num : b.num - a.num
    // Questions nobody else has answered sort to the end either way, rather
    // than to wherever NaN happens to leave them.
    if (sortBy === 'classPct') {
      if (a.classPct == null || b.classPct == null) return (a.classPct == null ? 1 : 0) - (b.classPct == null ? 1 : 0)
      return sortAsc ? a.classPct - b.classPct : b.classPct - a.classPct
    }
    return 0
  })

  function toggleSort(col) {
    if (sortBy === col) setSortAsc(!sortAsc)
    else { setSortBy(col); setSortAsc(col === 'number') }
  }

  const pctBarColor = pct >= 80 ? '#00e676' : pct >= 55 ? '#66bb6a' : pct >= 40 ? '#ffab00' : '#ff9100'

  return (
    <div className="hw-res-backdrop">
      <div className="hw-res-content">
        {/* Actions — at the very top */}
        <div className="hw-res-actions">
          <button className="btn" onClick={onReview}>
            Review All
          </button>
          <button className="btn btn-outline" onClick={onExit}>
            Back to the Course
          </button>
        </div>

        {/* Separator */}
        <div className="hw-res-separator" />

        {/* Report box container */}
        <div className="hw-res-report-box">

        {/* Header banner */}
        <div className="hw-res-banner">
          <div className="hw-res-banner-left">
            <div className="hw-res-title-box">
              <span className="hw-res-title-text">
                {isRedo ? 'Revision — ' : ''}{title}
              </span>
            </div>
            {!isRedo && !awaitingMarking && grade && <div className="hw-res-grade-badge" style={{ '--grade-bg': gradeColor }}>
              <span className="hw-res-grade-text">{grade}</span>
            </div>}
            {!isRedo && awaitingMarking && <div className="hw-res-grade-badge" style={{ '--grade-bg': '#7c3aed' }}>
              <span className="hw-res-grade-text">Pending</span>
            </div>}
          </div>
          {!isRedo && !awaitingMarking && <div className="hw-res-banner-ring">
            <svg viewBox="0 0 120 120" className="hw-res-ring-svg">
              <circle cx="60" cy="60" r="52" fill="none" className="hw-res-ring-track" strokeWidth="10" />
              <circle cx="60" cy="60" r="52" fill="none" stroke={pctBarColor} strokeWidth="10" strokeLinecap="round" strokeDasharray={`${pct * 3.267} 326.7`} transform="rotate(-90 60 60)" className="hw-res-ring-fill" />
            </svg>
            <div className="hw-res-ring-inner">
              <span className="hw-res-ring-pct"><AnimatedNumber target={pct} />%</span>
              <span className="hw-res-ring-label">correct</span>
            </div>
          </div>}
        </div>

        {/* Summary metrics strip */}
        {!isRedo && <div className="hw-res-metrics">
          <div className="hw-res-metric">
            <span className="hw-res-metric-label">Score</span>
            {awaitingMarking
              ? <span className="hw-res-metric-val" style={{ color: '#b39ddb' }}>PENDING</span>
              : <span className="hw-res-metric-val">{score} / {total}</span>}
          </div>
          <div className="hw-res-metric-sep" />
          {!awaitingMarking && (
            <>
              <div className="hw-res-metric">
                <span className="hw-res-metric-label">Ranking</span>
                <span className="hw-res-metric-val" style={{ color: rankColor(rank) }}>{ordinal(rank)} <span style={{ color: 'var(--text-dim)' }}>/ {totalStudents}</span></span>
              </div>
              <div className="hw-res-metric-sep" />
            </>
          )}
          <div className="hw-res-metric">
            <span className="hw-res-metric-label">Time</span>
            <span className="hw-res-metric-val">{timeTaken}</span>
            {avgTimeTaken && <span className="hw-res-metric-sub">avg {avgTimeTaken}</span>}
          </div>
          <div className="hw-res-metric-sep" />
          <div className="hw-res-metric">
            <span className="hw-res-metric-label">Coins</span>
            <span className="hw-res-metric-val" style={{ color: '#ffab00' }}>+{coins} <span style={{ color: 'var(--text-dim)', fontSize: '0.45rem' }}>({totalBalance})</span></span>
          </div>
        </div>}

        {!isRedo && awaitingMarking && (
          <div className="hw-res-pending-note">
            Your writing goes to your teacher to mark. Your score, your ranking and the class figures
            appear here once they have marked it.
          </div>
        )}

        {/* Performance summary: Class comparison + Percentile side by side */}
        {!isRedo && !awaitingMarking && <div className="hw-res-perf-row">
          <div className="hw-res-perf-panel">
            <p className="hw-res-section-label">Class Comparison</p>
            <div className="hw-res-bar-group">
              {[
                { label: 'You', value: score, cls: score >= classAvgScore ? 'hw-res-bar-you-above' : 'hw-res-bar-you-below', colour: score >= classAvgScore ? '#00e676' : '#ff9100' },
                { label: 'Average', value: classAvgScore, cls: 'hw-res-bar-class' },
                { label: 'Median', value: classMedianScore, cls: 'hw-res-bar-median' },
                { label: 'Highest', value: classTopScore, cls: 'hw-res-bar-top', colour: '#00e5ff' },
              ].filter((row) => row.value != null).map((row) => (
                <div key={row.label} className="hw-res-bar-row">
                  <span className="hw-res-bar-label">{row.label}</span>
                  <div className="hw-res-bar-track">
                    <div className={`hw-res-bar-fill ${row.cls}`} style={{ width: `${total > 0 ? Math.round((row.value / total) * 100) : 0}%` }} />
                  </div>
                  <span className="hw-res-bar-val" style={row.colour ? { color: row.colour } : undefined}>{row.value} / {total}</span>
                </div>
              ))}
            </div>
            <div className="hw-res-correct-summary">
              <span className="hw-res-cs-item"><span style={{ color: '#00e676' }}>{questionsCorrect}</span> correct</span>
              <span className="hw-res-cs-dot" />
              <span className="hw-res-cs-item"><span style={{ color: '#ff9100' }}>{total - questionsCorrect - questionsSkipped}</span> wrong</span>
              <span className="hw-res-cs-dot" />
              <span className="hw-res-cs-item"><span style={{ color: 'var(--text-dim)' }}>{questionsSkipped}</span> skipped</span>
            </div>
          </div>
          <div className="hw-res-perf-panel">
            <p className="hw-res-section-label">Historical Percentile</p>
            {percentile !== null ? (
              <>
                <div className="hw-res-percentile-display">
                  <span className="hw-res-percentile-num"><AnimatedNumber target={percentile} duration={1800} /></span>
                  <span className="hw-res-percentile-suffix">th</span>
                  <span className="hw-res-percentile-pct">percentile</span>
                </div>
                <div className="hw-res-percentile-bar-wrap">
                  <div className="hw-res-percentile-bar-track">
                    <div className="hw-res-percentile-bar-fill" style={{ width: `${percentile}%` }} />
                    <div className="hw-res-percentile-marker" style={{ left: `${percentile}%` }} />
                  </div>
                  <div className="hw-res-percentile-labels">
                    <span>0</span><span>25</span><span>50</span><span>75</span><span>100</span>
                  </div>
                </div>
                <p className="hw-res-percentile-desc">
                  Better than <strong>{percentile}%</strong> of <strong>{historicalAttempts}</strong> attempts
                </p>
              </>
            ) : (
              <p className="hw-res-percentile-desc" style={{ marginTop: 8 }}>Not enough data yet</p>
            )}
          </div>
        </div>}

        {/* Question Breakdown Table */}
        {!awaitingMarking && <div className="hw-res-qtable-wrap">
          <p className="hw-res-section-label">Question Breakdown</p>
          <div className="hw-res-qtable">
            <div className="hw-res-qtable-header">
              <button className={`hw-res-qth hw-res-qth-num ${sortBy === 'number' ? 'active' : ''}`} onClick={() => toggleSort('number')}>
                Q# {sortBy === 'number' ? (sortAsc ? '▲' : '▼') : ''}
              </button>
              <span className="hw-res-qth hw-res-qth-tag">Category</span>
              <button className={`hw-res-qth hw-res-qth-class ${sortBy === 'classPct' ? 'active' : ''}`} onClick={() => toggleSort('classPct')}>
                Class % {sortBy === 'classPct' ? (sortAsc ? '▲' : '▼') : ''}
              </button>
              <span className="hw-res-qth hw-res-qth-action" />
            </div>
            <div className="hw-res-qtable-body">
              {sortedBreakdown.map(q => (
                <div key={q.num} className={`hw-res-qrow ${q.correct ? 'hw-res-qrow-correct' : q.skipped ? 'hw-res-qrow-skipped' : 'hw-res-qrow-wrong'}`}>
                  <span className="hw-res-qcell hw-res-qcell-num">Q{q.num}</span>
                  <span className="hw-res-qcell hw-res-qcell-tag">
                    {q.tag && <span className="hw-res-qtag">{q.tag}</span>}
                  </span>
                  <span className="hw-res-qcell hw-res-qcell-class">
                    {q.classPct == null ? (
                      <span className="hw-res-qclass-val" style={{ color: 'var(--text-dim)' }} title="Nobody else has sat this paper yet">—</span>
                    ) : (
                      <>
                        <span className="hw-res-qclass-bar">
                          <span className="hw-res-qclass-fill" style={{ width: `${q.classPct}%` }} />
                        </span>
                        <span className="hw-res-qclass-val">{q.classPct}%</span>
                      </>
                    )}
                  </span>
                  <span className="hw-res-qcell hw-res-qcell-action">
                    <button className="hw-res-qgo" onClick={() => onGoToQuestion(q.at)}>Review</button>
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>}

        </div>{/* end hw-res-report-box */}
      </div>
    </div>
  )
}

// isQuestionCorrect and isAnswered now live in the store, so that the
// per-question statistics mark an answer exactly as this paper did. They were
// private here, and a copy of a marking rule is a copy that can disagree.

function HomeworkDashboard({ user, onBack, initialNav }) {
  const [activeCourse, setActiveCourse] = useState(initialNav?.courseId || null)
  const [activeModuleId, setActiveModuleId] = useState(initialNav?.moduleId || null)
  const [highlightQuizId, setHighlightQuizId] = useState(initialNav?.quizSetId || null)
  const [showStartPopup, setShowStartPopup] = useState(null)
  const [takingQuiz, setTakingQuiz] = useState(null)
  const [quizAnswers, setQuizAnswers] = useState([])
  const [currentQ, setCurrentQ] = useState(0)
  const [resolvedQuestions, setResolvedQuestions] = useState(null)
  const [submittedResult, setSubmittedResult] = useState(null)
  // Today's three, read only when the paper being sat is one of them. It is
  // what the end screen needs to name the genre and to offer the next one,
  // and an ordinary homework paper should not pay for the read.
  const [questDay, setQuestDay] = useState(null)
  const [reviewMode, setReviewMode] = useState(false)
  const [reviewIndices, setReviewIndices] = useState([])
  const [showStatsPopup, setShowStatsPopup] = useState(true)
  const [showVocabHint, setShowVocabHint] = useState(false)
  const [showTrialReport, setShowTrialReport] = useState(false)
  const [sealedNotice, setSealedNotice] = useState(null)
  const [recoveredTick, setRecoveredTick] = useState(0)
  const [interruptedNotice, setInterruptedNotice] = useState(null)

  // Shown once, then never again on this device: a tip a student has read is
  // just clutter on top of their work.
  const VOCAB_HINT_KEY = `vocabHintSeen:${user.id}`
  function hasSeenVocabHint() {
    try { return localStorage.getItem(VOCAB_HINT_KEY) === '1' } catch { return false }
  }
  function markVocabHintSeen() {
    try { localStorage.setItem(VOCAB_HINT_KEY, '1') } catch { /* private window */ }
    setShowVocabHint(false)
  }
  // The banners above a question are a prompt, not a fixture: they show when the
  // student arrives at a question and step aside after a few seconds, returning
  // if they come back to it.
  const [bannersVisible, setBannersVisible] = useState(true)
  const [showWarning, setShowWarning] = useState(null)
  const [showSubmitConfirm, setShowSubmitConfirm] = useState(false)
  const [quizStartTime, setQuizStartTime] = useState(null)
  const [timeLeft, setTimeLeft] = useState(null)
  const [showTimerDisplay, setShowTimerDisplay] = useState(true)
  const [expandedLeft, setExpandedLeft] = useState(false)
  const [showQGrid, setShowQGrid] = useState(false)
  const [flagged, setFlagged] = useState(new Set())
  const [reviewChats, setReviewChats] = useState({})
  // Questions already sent to the teacher, so the button can confirm itself.
  const [askedTeacher, setAskedTeacher] = useState(() => new Set())
  // Draft explanations for matching sub-questions, kept out of state so typing
  // does not re-render the whole review screen on every keystroke.
  const mineDrafts = useRef({})
  useEffect(() => {
    let alive = true
    const id = takingQuiz?.id
    if (!id || !Array.isArray(resolvedQuestions)) return undefined
    if (!resolvedQuestions.some((q) => SA.isShortAnswer(q?.type))) return undefined
    getSharedModelAnswers(id, resolvedQuestions)
      .then((got) => { if (alive) setShortModels({ setId: id, map: got || {} }) })
      .catch(() => { if (alive) setShortModels({ setId: id, map: {} }) })
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [takingQuiz?.id])

  // Which question the Ask Teacher box is open for, or null. A number, not
  // a boolean, so the popup can name the question it will send.
  const [askConfirm, setAskConfirm] = useState(null)

  function sendQuestionToTeacher(idx, question) {
    if (!takingQuiz || askedTeacher.has(idx)) return
    // addDojoCard returns the card, not its id: passing the object straight on
    // meant the card was never flagged and never reached the Ask for Help deck.
    const card = addDojoCard(user.id, question, 'homework', takingQuiz.id, idx, { className: '', courseName: '', quizTitle: takingQuiz.friendlyTitle || '' })
    if (card?.id) markDojoAskTeacher(card.id)
    // The card is the student's own deck; this is the question actually
    // reaching a teacher, who until now never saw that it had been asked.
    sendQuestionToTeachers(user.id, question, takingQuiz.id, idx)
    setAskedTeacher((prev) => new Set(prev).add(idx))
  }
  // What the coach has said on each guided writing question, and whether one
  // is being asked right now. Kept per question index, because a paper may
  // hold more than one piece of writing.
  const [guidedSessions, setGuidedSessions] = useState({})
  const [guidedBusy, setGuidedBusy] = useState(null)

  // Pick up where the coach left off. Without this a child could reload the
  // page and be handed five fresh turns, which makes the cap a decoration.
  useEffect(() => {
    if (!takingQuiz || !user?.id) return undefined
    let alive = true
    const guided = (takingQuiz.questions || [])
      .map((q, i) => ((q.type === 'guided-writing') ? i : -1)).filter((i) => i >= 0)
    if (!guided.length) return undefined
    Promise.all(guided.map((i) =>
      loadWritingSession(writingSessionId(user.id, takingQuiz.id, i)).then((sess) => [i, sess])))
      .then((pairs) => {
        if (!alive) return
        const found = Object.fromEntries(pairs.filter(([, sess]) => sess))
        if (Object.keys(found).length) setGuidedSessions((prev) => ({ ...found, ...prev }))
      })
    return () => { alive = false }
  }, [takingQuiz?.id, user?.id])

  /** Keeps one question's session on the server, turns spent and all. */
  function persistGuided(index, session) {
    if (!takingQuiz || !user?.id) return
    saveWritingSession(writingSessionId(user.id, takingQuiz.id, index), {
      ...session,
      studentId: String(user.id),
      quizSetId: String(takingQuiz.id),
      questionIndex: index,
    })
  }

  async function askCoach(index, question, action) {
    if (guidedBusy !== null) return
    const draft = quizAnswers[index]
    const session = guidedSessions[index] || { turns: [], sentencesAtLastTurn: 0, cardsTaken: [] }
    setGuidedBusy(index)
    try {
      const turn = await askWritingCoach({
        action,
        question,
        draft: typeof draft === 'string' ? draft : '',
        session,
        student: { id: user.id, year: question.yearLevel || 5 },
      })
      if (!turn) return
      setGuidedSessions((prev) => {
        const was = prev[index] || { turns: [], sentencesAtLastTurn: 0, cardsTaken: [] }
        const next = {
          ...was,
          turns: [...was.turns, turn],
          // Only an evaluation spends a turn and resets the sentence count;
          // asking for ideas afterwards is part of the same turn.
          sentencesAtLastTurn: action === 'evaluate'
            ? countSentences(typeof draft === 'string' ? draft : '')
            : was.sentencesAtLastTurn,
          beatsMet: turn.beatsMet || was.beatsMet || [],
        }
        persistGuided(index, next)
        return { ...prev, [index]: next }
      })
    } finally {
      setGuidedBusy(null)
    }
  }

  /** A card the child chose as their starting point. They still write it. */
  function takeCoachCard(index, card) {
    setGuidedSessions((prev) => {
      const was = prev[index] || { turns: [], sentencesAtLastTurn: 0, cardsTaken: [] }
      const next = {
        ...was,
        cardsTaken: [...(was.cardsTaken || []), { id: card.id, text: card.text, at: Date.now() }],
        turns: was.turns.map((t) => ({
          ...t,
          cards: (t.cards || []).map((c) => (c.id === card.id ? { ...c, taken: true } : c)),
        })),
      }
      persistGuided(index, next)
      return { ...prev, [index]: next }
    })
  }

  const [reviewTokensAwarded, setReviewTokensAwarded] = useState({})
  const [reviewNudge, setReviewNudge] = useState(false)
  const [tokenPopup, setTokenPopup] = useState(null)

  /**
   * Earning a token is the point of the review, so it is announced across the
   * middle of the screen with a chime, and waits there until the student
   * clicks it away rather than disappearing while they are still reading.
   */
  function showTokenBanner(text) {
    setTokenPopup(text)
    playCoinSound()
  }
  const [isRedo, setIsRedo] = useState(false)
  // True while sitting a paper a teacher handed back: it behaves like homework
  // for saving and resuming, while keeping its clock.
  const [resumedByTeacher, setResumedByTeacher] = useState(false)
  // Which questions of the paper a revision sitting is made of: the ones the
  // student got wrong. Null for an ordinary attempt, which covers all of them.
  const [redoIndices, setRedoIndices] = useState(null)
  // A screen position turned into the paper's own question number.
  //
  // The two are the same for an ordinary sitting. For a revision they are not:
  // the screen holds only the questions the student got wrong, numbered from
  // zero, while the paper - and every other student's attempt at it - still
  // numbers them where they really are. Anything comparing this student with
  // the cohort, or naming a question to them, has to ask in the paper's terms.
  const paperQ = (i) => (isRedo && redoIndices ? (redoIndices[i] ?? i) : i)
  const [showReportModal, setShowReportModal] = useState(null)
  const [reportType, setReportType] = useState('')
  const [reportDetails, setReportDetails] = useState('')
  const [reportSent, setReportSent] = useState(false)
  const [vocabTooltip, setVocabTooltip] = useState(null)
  const [vocabSaved, setVocabSaved] = useState(null)
  const [vocabDefinition, setVocabDefinition] = useState(null)
  const [vocabDefLoading, setVocabDefLoading] = useState(false)
  const [studentDescTab, setStudentDescTab] = useState(0)
  const [dragShuffles, setDragShuffles] = useState({})
  const [dragSource, setDragSource] = useState(null)
  // Where the picked-up sentence is drawn while it is being carried.
  const [carryPos, setCarryPos] = useState({ x: 0, y: 0 })
  const dragScrollRef = useRef(null)
  // Watermark: student name plus their parent's email, so a shared screenshot
  // traces back to the family.
  const [watermarkEmail, setWatermarkEmail] = useState('')
  useEffect(() => {
    if (!user?.id) return
    let live = true
    loadOwnContact(user.id).then((c) => { if (live) setWatermarkEmail(c.parentEmail || '') })
    return () => { live = false }
  }, [user?.id])
  const autoScrollRef = useRef(null)
  const [trialScreen, setTrialScreen] = useState(null)
  const [trialNameInput, setTrialNameInput] = useState('')
  const [visitedQuestions, setVisitedQuestions] = useState(new Set())
  const [clickFlash, setClickFlash] = useState(null)
  const [showVideoQ, setShowVideoQ] = useState(null)
  const [resetModal, setResetModal] = useState(null)
  // A second go at a marked piece of writing: the words, and what came back.
  const [rewriteOpen, setRewriteOpen] = useState(null)
  const [rewriteText, setRewriteText] = useState('')
  const [rewriteBusy, setRewriteBusy] = useState(false)
  const [rewriteError, setRewriteError] = useState('')
  const [rewriteTick, setRewriteTick] = useState(0)
  // Model answers the assistant wrote for this paper, for the review screen.
  // Read once per paper rather than per question: it is one document.
  //
  // Keyed by the paper, and read back only when the key still matches. Held as
  // a bare map it would survive the move to the next paper for as long as the
  // fetch took, and "what it was looking for" is the one thing on that screen
  // a student would believe without question.
  const [shortModels, setShortModels] = useState({ setId: null, map: {} })
  const [markingShort, setMarkingShort] = useState(false)
  // This screen had nothing listening, so the student's own record could land
  // after the first paint and nothing redrew: the papers stayed as they were
  // drawn, which was before their results existed.
  const [, bumpDataTick] = useState(0)
  useEffect(() => onDataChange(() => bumpDataTick((t) => t + 1)), [])
  const recordReady = studentRecordReady(user.id)
  const [resetPw, setResetPw] = useState('')
  const [resetError, setResetError] = useState(false)
  const timerRef = useRef(null)
  const questionTimes = useRef([])
  const questionEnteredAt = useRef(Date.now())
  const doSubmitRef = useRef(null)
  // A sitting is handed in once. Leaving a page fires several events, and each
  // of them used to submit: the trial filed the same revision twice in the same
  // second, once as a normal hand-in and once as a locked one.
  const submittedOnceRef = useRef(false)
  const screenLeaves = useRef(0)

  useEffect(() => { refreshSharedData() }, [])

  const courses = getCoursesForStudent(user.id)
  const classes = getClassesForStudent(user.id)

  // Courses grouped by class, each group keeping backend creation order.
  const courseGroups = (() => {
    const groups = []
    const byClass = new Map()
    for (const cls of classes) {
      const g = { classId: cls.id, className: cls.name, courses: [] }
      byClass.set(cls.id, g)
      groups.push(g)
    }
    let orphans = null
    for (const c of courses) {
      const g = byClass.get(c.classId)
      if (g) { g.courses.push(c); continue }
      if (!orphans) { orphans = { classId: '__other', className: 'Other', courses: [] }; groups.push(orphans) }
      orphans.courses.push(c)
    }
    return groups.filter((g) => g.courses.length > 0)
  })()

  useEffect(() => {
    if (!quizStartTime || !takingQuiz) return
    // Revision is practice, not a sitting: no clock, and nothing auto-submits.
    if (takingQuiz.homeworkMode || isRedo) { setTimeLeft(null); return }
    const limitMs = effectiveTimeLimit(takingQuiz) * 60 * 1000
    function tick() {
      const elapsed = Date.now() - quizStartTime
      const remaining = Math.max(0, limitMs - elapsed)
      setTimeLeft(remaining)
      if (remaining <= 0) {
        clearInterval(timerRef.current)
        // Through the ref, never the closure: this effect is set up when the
        // paper opens and only re-runs if the clock is restarted, so calling
        // doSubmit directly would hand in the answers as they were at the very
        // start — every one of them blank — and mark the sitting zero.
        doSubmitRef.current?.()
      }
    }
    tick()
    timerRef.current = setInterval(tick, 1000)
    return () => clearInterval(timerRef.current)
  }, [quizStartTime, isRedo])

  useEffect(() => {
    if (!takingQuiz) return
    return () => {
      const spent = Date.now() - questionEnteredAt.current
      questionTimes.current[currentQ] = (questionTimes.current[currentQ] || 0) + spent
    }
  }, [currentQ, takingQuiz])

  useEffect(() => {
    if (takingQuiz) questionEnteredAt.current = Date.now()
  }, [currentQ, takingQuiz])

  // Turning the page onto a question the student already had right used to
  // pay a token. It no longer does, and the effect that did it is gone rather
  // than disabled: scrolling through the questions you got right is not
  // reviewing them, and it paid more for the ones that needed no review at
  // all. The token in Review All is for the explanation, below.

  useEffect(() => {
    if (!reviewMode || !submittedResult || !resolvedQuestions) { setReviewNudge(false); return }
    const q = resolvedQuestions[currentQ]
    if (!q) return
    const isCorrectR = isQuestionCorrect(q, submittedResult.answers[currentQ])
    const chat = reviewChats[currentQ] || {}
    setReviewNudge(!isCorrectR && chat.step !== 'done' && !isWritingType(q.type || 'multiple-choice'))
  }, [currentQ, reviewMode, submittedResult, reviewChats])

  useEffect(() => {
    setBannersVisible(true)
    const t = setTimeout(() => { setBannersVisible(false); if (reviewMode) markVocabHintSeen() }, 3000)
    // A click anywhere means the student has started working: the banners have
    // been read, or they are not wanted. Listening on the capture phase lets
    // that first click do its own job as well.
    const dismiss = () => setBannersVisible(false)
    document.addEventListener('pointerdown', dismiss, { capture: true })
    return () => {
      clearTimeout(t)
      document.removeEventListener('pointerdown', dismiss, { capture: true })
    }
  }, [reviewMode, takingQuiz])

  useEffect(() => { setStudentDescTab(0) }, [currentQ])
  // Moving to another question stops whatever was being read aloud.
  useEffect(() => { stopSpeaking() }, [currentQ])
  useEffect(() => { setVocabTooltip(null) }, [currentQ])


  function handleWordDoubleClick(e) {
    const sel = window.getSelection()
    if (!sel || sel.isCollapsed) return
    const word = sel.toString().trim()
    if (!word || word.includes(' ') || word.length < 2) return
    const range = sel.getRangeAt(0)
    const rect = range.getBoundingClientRect()
    setVocabTooltip({ word, x: rect.left + rect.width / 2, y: rect.top - 8 })
    setVocabSaved(null)
    setVocabDefinition(null)
    if (reviewMode) {
      setVocabDefLoading(true)
      generateWordDefinition(word).then(result => {
        setVocabDefinition(result)
        setVocabDefLoading(false)
      }).catch(() => setVocabDefLoading(false))
    }
  }

  function saveVocabWord() {
    if (!vocabTooltip || !user) return
    const context = ''
    const source = takingQuiz?.title || ''
    addToVocabBank(user.id, vocabTooltip.word, context, source)
    setVocabSaved(vocabTooltip.word)
    setTimeout(() => { setVocabTooltip(null); setVocabSaved(null) }, 1500)
  }

  useEffect(() => {
    if (takingQuiz && !reviewMode && !submittedResult) {
      setVisitedQuestions(prev => { const next = new Set(prev); next.add(currentQ); return next })
    }
  }, [currentQ, takingQuiz, reviewMode, submittedResult])

  function formatTimeSplit(ms) {
    const totalSec = Math.ceil(ms / 1000)
    const m = Math.floor((totalSec % 3600) / 60)
    const s = totalSec % 60
    return { m: String(m).padStart(2, '0'), s: String(s).padStart(2, '0') }
  }

  function cleanText(t) { return fixMojibake(unescapeHtml(t)) }

  async function prepareQuiz(quizSet) {
    const resolved = await Promise.all(
      quizSet.questions.map(async (q) => {
        const base = {
          ...q,
          type: q.type || 'multiple-choice',
          text: cleanText(await resolveImages(q.text || '')),
          // The statement is the one field shown without going through RichText,
          // so the type a paste left on it never got dropped: a handful of
          // papers set their statement at 14.4px against the 18.4px around it.
          prompt: stripPastedColours(cleanText(q.prompt || '')),
          options: (q.options || []).map((o) => cleanText(o)),
        }
        if (q.descriptions) {
          base.descriptions = await Promise.all(q.descriptions.map(async (d) => ({
            ...d,
            content: cleanText(await resolveImages(d.content || '')),
          })))
        }
        return base
      })
    )
    return resolved
  }

  function handleQuizCardClick(quizSet, hasAttempt) {
    // Opening a paper decides whether it has been sat. Deciding that from a
    // record that has not arrived is how a finished paper offered to start and
    // then declared itself sealed a moment later.
    if (!studentRecordReady(user.id)) return
    if (hasAttempt && !quizResultsVisible(quizSet.id, user.id)) {
      // A trial paper closes on submission and stays closed. Opening it would
      // show the questions and the answers given, which is most of the paper.
      setSealedNotice(quizSet.friendlyTitle || quizSet.rawTitle || 'This paper')
      return
    }
    if (hasAttempt) {
      // Re-read the paper first: a teacher writing explanations after the paper
      // was sat is the usual case, and without this the student reviews the
      // copy they downloaded when they signed in, explanations and all.
      refreshQuizSetFromCloud(quizSet.id).then((fresh) => prepareQuiz(fresh || quizSet).then((resolved) => {
        setResolvedQuestions(resolved)
        setTakingQuiz(fresh || quizSet)
        const attempt = getHomeworkAttempt(quizSet.id, user.id)
        setSubmittedResult(attempt)
        const saved = getHomeworkReviewState(quizSet.id, user.id)
        if (saved) {
          setReviewChats(saved.chats || {})
          setReviewTokensAwarded(saved.tokens || {})
        } else {
          setReviewChats({})
          setReviewTokensAwarded({})
        }
        setReviewMode(false)
        setCurrentQ(0)
      }))
    } else {
      // A timed paper does not normally resume, but one a teacher has handed back
      // after an interrupted sitting does: that is the whole point of handing it
      // back, and the time already used comes with it.
      const progress = getHomeworkProgress(quizSet.id, user.id)
      if (progress) {
        resumeHomeworkQuiz(quizSet, progress)
      } else {
        openWarning(quizSet)
      }
    }
  }

  // A card in the Reading Room hands one of today's reading papers straight to
  // this player, which is how a quest paper is sat without the quest owning a
  // reader of its own.
  //
  // Two things have to arrive before the door can open, and neither is here on
  // the first render. A quest set is assigned to nobody, so sign-in does not
  // download it; and the student's own record is what decides whether the paper
  // has already been sat, which handleQuizCardClick refuses to guess at. So
  // this waits for both, and gives up after ten seconds rather than spinning.
  const handedOver = useRef(false)
  useEffect(() => {
    const wanted = initialNav?.openQuizSetId
    if (!wanted || handedOver.current) return
    let alive = true
    let tries = 0
    const tryOpen = async () => {
      if (!alive || handedOver.current) return
      if (!studentRecordReady(user.id)) {
        if (++tries < 40) setTimeout(tryOpen, 250)
        return
      }
      await ensureQuizSetsLoaded([wanted])
      const set = getImportedQuizSet(wanted)
      if (!set) {
        if (++tries < 40) setTimeout(tryOpen, 250)
        else console.warn(`homework: ${wanted} was handed over but could not be found`)
        return
      }
      handedOver.current = true
      handleQuizCardClick(set, !!getHomeworkAttempt(wanted, user.id))
    }
    tryOpen()
    return () => { alive = false }
  }, [initialNav?.openQuizSetId])

  useEffect(() => {
    if (!takingQuiz || !isQuestSet(takingQuiz.id)) return undefined
    let alive = true
    loadDailyQuest(questTodayKey()).then((got) => { if (alive) setQuestDay(got) })
    return () => { alive = false }
  }, [takingQuiz?.id])

  /**
   * Leaves the paper just finished and opens another of today's three.
   *
   * The same door the Reading Room uses, rather than a second way in: the
   * paper is fetched, the current one is closed, and it is handed to the
   * ordinary card handler so a resumed or already-sat paper behaves exactly
   * as it would from the board.
   */
  async function openNextQuestPaper(setId) {
    await ensureQuizSetsLoaded([setId])
    const set = getImportedQuizSet(setId)
    if (!set) return
    exitQuiz()
    handleQuizCardClick(set, !!getHomeworkAttempt(setId, user.id))
  }

  // Quizzes are downloaded at sign-in, so a teacher's change since then - a new
  // time limit, a fixed answer - has not reached this device. Re-read the paper
  // before it starts, and fall back to the copy in hand if the read fails.
  function openWarning(quizSet) {
    setShowWarning(quizSet)
    refreshQuizSetFromCloud(quizSet.id).then((fresh) => {
      if (fresh) setShowWarning((cur) => (cur && cur.id === fresh.id ? fresh : cur))
    })
  }

  async function resumeHomeworkQuiz(quizSet, progress) {
    submittedOnceRef.current = false
    setResumedByTeacher(!!progress.returnedAt)
    setIsRedo(!!progress.isRedo)
    setRedoIndices(progress.redoIndices || null)
    const all = await prepareQuiz(quizSet)
    const resumeAsking = progress.isRedo && progress.redoIndices
      ? progress.redoIndices.filter((i) => all[i])
      : null
    if (resumeAsking && resumeAsking.length !== progress.redoIndices.length) {
      setRedoIndices(resumeAsking)
    }
    const resolved = resumeAsking
      ? resumeAsking.map((i) => all[i])
      : all
    setResolvedQuestions(resolved)
    setQuizAnswers(progress.answers || resolved.map(q => {
      const type = q.type || 'multiple-choice'
      if (type === 'dropdown-cloze') return new Array(q.blanks?.length || 1).fill(-1)
      if (type === 'drag-drop' || type === 'drag-sentence' || type === 'drag-summary') return new Array(q.correctOrder?.length || 6).fill(-1)
      if (type === 'multi-matching') return new Array(q.matchQuestions?.length || 1).fill(-1)
      if (isWritingType(type)) return ''
      return -1
    }))
    setCurrentQ(0)
    setFlagged(new Set(progress.flagged || []))
    questionTimes.current = progress.questionTimes || Array(resolved.length).fill(0)
    screenLeaves.current = progress.screenLeaves || 0
    setVisitedQuestions(new Set(progress.visited || []))
    if (progress.dragShuffles) setDragShuffles(progress.dragShuffles)
    setCurrentQ(progress.currentQ || 0)
    setTakingQuiz(quizSet)
    if (!progress.returnedAt) {
      setInterruptedNotice(quizSet.friendlyTitle || quizSet.rawTitle || 'your test')
    }
    // A paper a teacher handed back gets the time it had left; a paper the
    // student walked away from is measured against the clock on the wall, so
    // stepping out of the room is not a way to stop it.
    setQuizStartTime(
      progress.returnedAt || !progress.startedAtMs
        ? Date.now() - (progress.elapsedMs || 0)
        : progress.startedAtMs,
    )
  }

  // Revision is for what was got wrong, so an unanswered question counts and a
  // correct one does not. Free writing is left out: it is marked by a teacher,
  // never right or wrong here, and would land in every revision for ever.
  /**
   * Sends a rewrite to be marked against the first attempt.
   *
   * The teacher's mark on what was handed in does not move - this is the
   * student finding out whether reading the feedback made the writing better.
   */
  async function submitRewrite() {
    if (!rewriteOpen || rewriteBusy) return
    const words = rewriteText.trim()
    if (words.length < 20) {
      setRewriteError('Write a little more before asking for feedback.')
      return
    }
    setRewriteBusy(true)
    setRewriteError('')
    const result = await remarkWritingRewrite(
      rewriteOpen.originalText, words, WRITING_RUBRIC, rewriteOpen.mark)
    if (!result?.categories?.length) {
      setRewriteBusy(false)
      setRewriteError('Feedback could not be fetched just now. Your writing is safe — try again in a moment.')
      return
    }
    saveWritingRewrite({
      attemptId: rewriteOpen.attemptId,
      questionIndex: rewriteOpen.questionIndex,
      studentId: user.id,
      quizSetId: rewriteOpen.quizSetId,
      text: words,
      mark: result,
    })
    setRewriteBusy(false)
    setRewriteOpen(null)
    setRewriteText('')
    setRewriteTick((t) => t + 1)
  }

  function wrongQuestionIndices(quizSet) {
    const attempt = getHomeworkAttempt(quizSet.id, user.id)
    if (!attempt) return []
    return (quizSet.questions || []).reduce((acc, q, i) => {
      if (isWritingType(q.type || 'multiple-choice')) return acc
      if (!isQuestionCorrect(q, attempt.answers?.[i])) acc.push(i)
      return acc
    }, [])
  }

  function handleRedoClick(quizSet) {
    const wrong = wrongQuestionIndices(quizSet)
    if (wrong.length === 0) return
    setIsRedo(true)
    setRedoIndices(wrong)
    openWarning(quizSet)
  }

  async function confirmStartQuiz() {
    const quizSet = showWarning
    // Before a paper opens, ask the archive whether this student has already sat
    // it. Their own record can lose a hand-in when a tab reloads mid-write; the
    // archive cannot, and without this check the paper simply starts again.
    if (!isRedo) {
      const { alreadySat, recovered } = await reconcileAttemptWithArchive(quizSet.id, user.id)
      if (alreadySat) {
        setShowWarning(null)
        setSealedNotice(quizSet.friendlyTitle || quizSet.rawTitle || 'This paper')
        if (recovered) setRecoveredTick((t) => t + 1)
        return
      }
    }
    submittedOnceRef.current = false
    setShowWarning(null)
    const all = await prepareQuiz(quizSet)
    // A revision run asks the questions this student got wrong, by their
    // original numbers. Any number the paper no longer has is dropped from
    // the list of numbers as well as from the questions - dropping it from
    // only the questions leaves the two out of step, and the answers are
    // spread back over the paper by position, so everything after the gap
    // would be recorded against the wrong question.
    const asking = isRedo && redoIndices ? redoIndices.filter((i) => all[i]) : null
    if (asking && asking.length !== (redoIndices || []).length) {
      console.warn(`homework: ${(redoIndices || []).length - asking.length} revision `
        + `question(s) are no longer on ${quizSet.id} and have been left out`)
      setRedoIndices(asking)
    }
    const resolved = asking ? asking.map((i) => all[i]) : all
    setResolvedQuestions(resolved)
    setQuizAnswers(resolved.map(q => {
      const type = q.type || 'multiple-choice'
      if (type === 'dropdown-cloze') return new Array(q.blanks?.length || 1).fill(-1)
      if (type === 'drag-drop' || type === 'drag-sentence' || type === 'drag-summary') return new Array(q.correctOrder?.length || 6).fill(-1)
      if (type === 'multi-matching') return new Array(q.matchQuestions?.length || 1).fill(-1)
      if (isWritingType(type)) return ''
      if (type === 'free-response') return { text: '' }
      return -1
    }))
    setCurrentQ(0)
    setSubmittedResult(null)
    setReviewMode(false)
    setExpandedLeft(false)
    setShowQGrid(false)
    setFlagged(new Set())
    setShowTimerDisplay(true)
    setVisitedQuestions(new Set([0]))
    const shuffles = {}
    resolved.forEach((rq, qi) => {
      if (['drag-drop', 'drag-sentence', 'drag-summary'].includes(rq.type || 'multiple-choice') && rq.summaryOptions) {
        shuffles[qi] = rq.summaryOptions.map((_, i) => i)
      }
    })
    setDragShuffles(shuffles)
    questionTimes.current = Array(resolved.length).fill(0)
    screenLeaves.current = 0
    questionEnteredAt.current = Date.now()
    setTakingQuiz(quizSet)
    setShowVocabHint(false)
    if (quizSet.trialTest && quizSet.trialTestSubject) {
      setTrialScreen(0)
      setTrialNameInput('')
    } else {
      setQuizStartTime(Date.now())
    }
  }

  function startTrialQuiz() {
    setTrialScreen(null)
    setQuizStartTime(Date.now())
  }

  async function doSubmit({ lockedOut = false } = {}) {
    if (!takingQuiz) return
    if (submittedOnceRef.current) return
    submittedOnceRef.current = true
    clearInterval(timerRef.current)
    setShowSubmitConfirm(false)
    setShowSaveExitConfirm(false)
    const spent = Date.now() - questionEnteredAt.current
    questionTimes.current[currentQ] = (questionTimes.current[currentQ] || 0) + spent
    const finalAnswers = quizAnswers.map((a) => (a === -1 ? -1 : a))
    const times = questionTimes.current.map((t) => Math.round((t || 0) / 1000))
    const meta = { screenLeaves: screenLeaves.current, lockedOut }

    // A short written answer is marked now, against the answer the teacher
    // wrote for it - or, where the teacher wrote none, against one the model
    // writes and which is then kept for the whole paper so that every student
    // is marked against the same standard.
    //
    // The paper is filed either way: a hand-in must never wait on a network
    // call, so if the marking has not come back in twelve seconds the answers
    // are filed as written. Losing a mark is a nuisance; losing a paper is not.
    //
    // What changed: anything that comes back unmarked - a timeout, a refusal,
    // a question the model left out because it could not see the passage - is
    // now flagged and appears on a teacher's marking queue. It used to be
    // filed as nought with "waiting to be marked by a teacher" on the
    // student's screen and nothing anywhere actually waiting.
    const shortOnes = (resolvedQuestions || [])
      .map((q, i) => ({ q, i }))
      .filter(({ q }) => SA.isShortAnswer(q.type))
      .filter(({ i }) => SA.hasWriting(finalAnswers[i]))
    if (shortOnes.length) {
      setMarkingShort(true)
      // Model answers written for this paper earlier, so the second student to
      // hand in is marked against the same answer as the first and nobody pays
      // to write it twice.
      let shared = {}
      try {
        shared = await getSharedModelAnswers(takingQuiz.id, resolvedQuestions)
      } catch { shared = {} }

      const items = shortOnes.map(({ q, i }) => ({
        index: isRedo && redoIndices ? redoIndices[i] : i,
        question: q.text || q.prompt || '',
        modelAnswer: String(q.modelAnswer || '').trim() || shared[i] || '',
        marks: SA.marksFor(q),
        answer: String(finalAnswers[i]?.text || ''),
      }))
      let given = null
      try {
        given = await Promise.race([
          markShortAnswers(items),
          new Promise((resolve) => setTimeout(() => resolve(null), 12000)),
        ])
      } catch { given = null }

      shortOnes.forEach(({ q, i }, n) => {
        const got = given?.[items[n].index] || null
        const hadTeacherModel = !!String(q.modelAnswer || '').trim()
        const usedAiModel = !hadTeacherModel
        finalAnswers[i] = SA.settleAnswer(
          q, finalAnswers[i], got, { by: usedAiModel ? 'ai' : 'teacher' })
        // A model answer the AI had to write is published for the paper, so
        // the next hand-in reuses it instead of inventing another one.
        if (got?.modelAnswer && !hadTeacherModel && !shared[i]) {
          saveSharedModelAnswer(takingQuiz.id, q, i, got.modelAnswer)
        }
      })
      setMarkingShort(false)
    }

    let result
    if (isRedo) {
      // The student saw only their wrong questions, so their answers are spread
      // back out over the whole paper before marking: the store scores the ones
      // that were asked, and everything keeps its original question number.
      const spread = (arr, blank) => {
        if (!redoIndices) return arr
        const full = new Array(takingQuiz.questions?.length || arr.length).fill(blank)
        redoIndices.forEach((orig, i) => { full[orig] = arr[i] })
        return full
      }
      result = submitHomeworkRedo(
        takingQuiz.id,
        user.id,
        spread(finalAnswers, -1),
        spread(times, 0),
        { ...meta, questionIndices: redoIndices },
      )
    } else {
      result = submitHomeworkAttempt(takingQuiz.id, user.id, finalAnswers, times, meta)
    }
    // What the store filed and what this screen is holding are not the same
    // shape for a revision sitting, and the results screen was reading one as
    // if it were the other.
    //
    // The attempt spreads the answers back over the whole paper, with -1 where
    // a question was not asked, so that marks and analytics line up with the
    // paper's own question numbers. The screen is holding only the handful of
    // questions actually asked, numbered from zero. Every read below is by
    // screen position - submittedResult.answers[currentQ] against
    // resolvedQuestions[currentQ] - so a student revising questions 3 and 7 of
    // a paper had their answers looked up at positions 3 and 7 of a list where
    // they sat at 0 and 1, and found -1: not asked, which reads as skipped.
    //
    // The score was always right, because the store does that from the spread
    // copy. Everything the student saw afterwards was off: a revision sat
    // perfectly came back "2 out of 2" above a breakdown calling both
    // questions skipped. This is what students have been reporting as the
    // revision quiz marking them wrong.
    //
    // So the screen keeps the screen's copy. The spread one has already gone
    // to the store and the archive, which is where it belongs.
    setSubmittedResult(isRedo ? { ...result, answers: finalAnswers } : result)
    setQuizStartTime(null)
    setTimeLeft(null)
    // Any saved progress goes, homework or a returned paper alike: a submitted
    // paper must never offer to resume itself.
    clearHomeworkProgress(takingQuiz.id, user.id)
    setResumedByTeacher(false)
    if (result) {
      addCoins(user.id, result.score * 10)
      playCoinSound()
      const label = takingQuiz.friendlyTitle || takingQuiz.rawTitle || 'Homework'
      sendBroadcast(`${user.name} finished ${label}`)
    }
    // Push the hand-in out now rather than on the coalescing timer: the moment
    // after submitting is exactly when a student closes the tab. The archived
    // copy is part of that — it used to be started and forgotten, and a tab
    // closed in the same breath left the paper with no archive copy at all.
    Promise.all([flushPendingWrites(), pendingArchiveWrites()]).catch(() => {})
    if (!isRedo && result && resolvedQuestions) {
      const dojoCourse = activeCourse ? getCourseById(activeCourse) : null
      const dojoCourseName = dojoCourse?.name || ''
      const dojoClassName = dojoCourse?.classId ? (getClassById(dojoCourse.classId)?.name || '') : ''
      const dojoQuizTitle = takingQuiz.friendlyTitle || takingQuiz.rawTitle || ''
      resolvedQuestions.forEach((q, qi) => {
        if (!isQuestionCorrect(q, finalAnswers[qi])) {
          addDojoCard(user.id, q, 'homework', takingQuiz.id, qi, { className: dojoClassName, courseName: dojoCourseName, quizTitle: dojoQuizTitle })
        }
      })
    }
  }

  doSubmitRef.current = doSubmit

  // A paper in progress is snapshotted to its own document every ten seconds
  // and whenever an answer changes, so a closed tab, a flat battery or a crash
  // costs a student nothing. Quiet on failure: this is a safety net, not a
  // thing to interrupt a test for.
  useEffect(() => {
    if (!takingQuiz || !quizStartTime || submittedResult) return undefined
    let stopped = false
    const save = () => {
      if (stopped) return
      snapshotAttempt(user.id, takingQuiz.id, quizAnswers, questionTimes.current, {
        quizTitle: takingQuiz.friendlyTitle || takingQuiz.rawTitle || '',
        startedAt: new Date(quizStartTime).toISOString(),
        screenLeaves: screenLeaves.current,
        // Kept apart from the assignment's own record.
        kind: isRedo ? 'redo' : 'homework',
        questionIndices: isRedo ? redoIndices : null,
      })
    }
    const t = setTimeout(save, 1200)
    const interval = setInterval(save, 10000)
    return () => { stopped = true; clearTimeout(t); clearInterval(interval) }
  }, [takingQuiz, quizStartTime, submittedResult, quizAnswers, user.id, isRedo, redoIndices])

  useEffect(() => {
    const inProgress = !!(takingQuiz && quizStartTime && !submittedResult)
    if (!inProgress) return
    // Back, reload or close: the browser shows its own "leave site?" dialog.
    const warn = (e) => { e.preventDefault(); e.returnValue = ''; return '' }
    // A tap on the home button, a notification, a mistyped address: on a tablet
    // these fire the same events as deliberately leaving, and handing the paper
    // in at that point cost students their sitting. The paper is saved instead,
    // and waits for them. Handing in is left to the student, to the clock, and
    // to the screen guard when leaving becomes a habit.
    const keepOnLeave = () => {
      try { saveProgressRef.current?.({ interrupted: true }) } catch { /* going anyway */ }
    }
    // The browser's back button does not unload a single-page app, so a history
    // entry is pushed and popping it counts as leaving too.
    window.history.pushState({ quizGuard: true }, '')
    const onPop = () => {
      if (window.confirm('Leave the test? Your answers are saved and the test will be waiting where you left it.')) {
        keepOnLeave()
        exitQuiz()
      } else {
        window.history.pushState({ quizGuard: true }, '')
      }
    }
    window.addEventListener('beforeunload', warn)
    window.addEventListener('pagehide', keepOnLeave)
    window.addEventListener('popstate', onPop)
    return () => {
      window.removeEventListener('beforeunload', warn)
      window.removeEventListener('pagehide', keepOnLeave)
      window.removeEventListener('popstate', onPop)
    }
  }, [takingQuiz, quizStartTime, submittedResult])

  // While a sentence is being carried it follows the pointer, and Escape or a
  // tap on the background puts it back. Dragging proper is gone: on a tablet it
  // scrolled the page instead, and on a trackpad it needed a click held down
  // across the screen.
  useEffect(() => {
    if (dragSource == null) return undefined
    const move = (e) => {
      const p = e.touches?.[0] || e
      if (p) setCarryPos({ x: p.clientX, y: p.clientY })
    }
    const cancel = (e) => { if (e.key === 'Escape') setDragSource(null) }
    // The click that picked it up must not also put it down.
    const pickedUpAt = Date.now()
    const drop = () => { if (Date.now() - pickedUpAt > 250) setDragSource(null) }
    window.addEventListener('pointermove', move)
    window.addEventListener('touchmove', move, { passive: true })
    window.addEventListener('keydown', cancel)
    window.addEventListener('click', drop)
    return () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('touchmove', move)
      window.removeEventListener('keydown', cancel)
      window.removeEventListener('click', drop)
    }
  }, [dragSource])

  // While a paper is open the daily revision cards hold off: they are decided at
  // the top of the app and would otherwise take the screen mid-question.
  useEffect(() => {
    if (!takingQuiz || submittedResult) return undefined
    setSittingActive(true)
    return () => setSittingActive(false)
  }, [takingQuiz, submittedResult])

  // Leaving the screen too often submits the attempt (utils/screenGuard.js).
  useScreenGuard({
    active: !!(takingQuiz && quizStartTime && !submittedResult),
    countRef: screenLeaves,
    onLockout: () => doSubmitRef.current?.({ lockedOut: true }),
  })
  const saveProgressRef = useRef(null)
  saveProgressRef.current = ({ interrupted = false } = {}) => {
    // Every paper saves, not only homework. A timed paper used to save nothing,
    // so a tablet switching away had nothing to come back to.
    if (!takingQuiz || submittedResult) return
    const spent = Date.now() - questionEnteredAt.current
    questionTimes.current[currentQ] = (questionTimes.current[currentQ] || 0) + spent
    saveHomeworkProgress(takingQuiz.id, user.id, {
      answers: quizAnswers,
      currentQ,
      flagged: [...flagged],
      questionTimes: questionTimes.current.map(t => t || 0),
      visited: [...visitedQuestions],
      dragShuffles,
      screenLeaves: screenLeaves.current,
      isRedo,
      redoIndices: isRedo ? redoIndices : null,
      // How long they have been sitting it, so an interrupted paper resumes with
      // the time that was left rather than the whole limit over again.
      elapsedMs: quizStartTime ? Date.now() - quizStartTime : 0,
      // When the sitting began, in wall-clock terms. A timed paper resumes
      // against this, so stepping out of the room does not stop the clock.
      startedAtMs: quizStartTime || null,
      interruptedAt: interrupted ? new Date().toISOString() : undefined,
    })
  }

  // Periodic autosave. beforeunload/pagehide are unreliable - a crash, a lost
  // battery or a killed mobile tab never fire them - so a student could lose a
  // whole attempt. Progress goes to studentData/{their id}, a document only
  // they write, so this costs one small write every 30s per student and never
  // contends with anyone else.
  useEffect(() => {
    if (!takingQuiz || submittedResult) return
    const id = setInterval(() => {
      if (!saveProgressRef.current) return
      saveProgressRef.current()
      // saveProgress accumulates time-on-question without resetting the
      // marker; reset it here so the question-change handler does not count
      // the same interval a second time.
      questionEnteredAt.current = Date.now()
    }, 30000)
    return () => clearInterval(id)
  }, [takingQuiz, submittedResult])

  useEffect(() => {
    if (!takingQuiz || submittedResult) return
    // Saving only. Handing in on the way out is the leave guard's job, and when
    // both did it the paper was filed twice.
    function handleUnload() {
      if (saveProgressRef.current) saveProgressRef.current({ interrupted: true })
    }
    // iOS fires visibilitychange where it will not fire pagehide, and it is the
    // only signal when a student swipes to another app.
    const onHidden = () => { if (document.visibilityState === 'hidden') handleUnload() }
    window.addEventListener('beforeunload', handleUnload)
    window.addEventListener('pagehide', handleUnload)
    document.addEventListener('visibilitychange', onHidden)
    return () => {
      window.removeEventListener('beforeunload', handleUnload)
      window.removeEventListener('pagehide', handleUnload)
      document.removeEventListener('visibilitychange', onHidden)
    }
  }, [takingQuiz, submittedResult])

  function handleSubmitClick() {
    setShowSubmitConfirm(true)
  }

  function confirmSubmit() {
    setShowSubmitConfirm(false)
    doSubmit()
  }

  function toggleFlag() {
    setFlagged((prev) => {
      const next = new Set(prev)
      if (next.has(currentQ)) next.delete(currentQ)
      else next.add(currentQ)
      return next
    })
  }

  const [showSaveExitConfirm, setShowSaveExitConfirm] = useState(false)

  function saveAndExitHomework() {
    if (!(takingQuiz?.homeworkMode || resumedByTeacher) || submittedResult) return
    setShowSaveExitConfirm(true)
  }

  function confirmSaveAndExit() {
    setShowSaveExitConfirm(false)
    const spent = Date.now() - questionEnteredAt.current
    questionTimes.current[currentQ] = (questionTimes.current[currentQ] || 0) + spent
    saveHomeworkProgress(takingQuiz.id, user.id, {
      answers: quizAnswers,
      currentQ,
      flagged: [...flagged],
      questionTimes: questionTimes.current.map(t => t || 0),
      visited: [...visitedQuestions],
      dragShuffles,
      screenLeaves: screenLeaves.current,
      // How long they have been sitting it, so an interrupted paper resumes with
      // the time that was left rather than the whole limit over again.
      elapsedMs: quizStartTime ? Date.now() - quizStartTime : 0,
    })
    exitQuiz()
  }

  function exitQuiz() {
    if (reviewMode && takingQuiz) {
      saveHomeworkReviewState(takingQuiz.id, user.id, { chats: reviewChats, tokens: reviewTokensAwarded })
    }
    setTakingQuiz(null)
    setResolvedQuestions(null)
    setSubmittedResult(null)
    setReviewMode(false)
    setExpandedLeft(false)
    setShowQGrid(false)
    setReviewChats({})
    setReviewTokensAwarded({})
    setReviewNudge(false)
    setTokenPopup(null)
    setIsRedo(false)
    setRedoIndices(null)
    setResumedByTeacher(false)
    setTrialScreen(null)
    setTrialNameInput('')
    setVisitedQuestions(new Set())
  }

  // ===== PRE-QUIZ WARNING POPUP =====
  if (showWarning) {
    const tl = effectiveTimeLimit(showWarning)
    const isHwMode = showWarning.homeworkMode
    return (
      <div className="neon-overlay">
        <div className="neon-popup" style={{ maxWidth: 480, padding: '40px 36px' }}>
          <p className="pixel-heading" style={{ fontSize: '1.2rem', color: 'var(--accent)', marginBottom: 12 }}>{showWarning.friendlyTitle}</p>
          <div style={{ display: 'flex', justifyContent: 'center', gap: 24, marginBottom: 20 }}>
            <span style={{ fontSize: '0.95rem', fontWeight: 700, color: 'var(--text)' }}>
              {isRedo ? `${redoIndices?.length || 0} ${(redoIndices?.length || 0) === 1 ? 'question' : 'questions'} to revise` : `${showWarning.questions.length} questions`}
            </span>
            <span className={(isHwMode || isRedo) ? 'neon-popup-heading' : ''} style={{ fontSize: '0.95rem', fontWeight: 700, color: (isHwMode || isRedo) ? undefined : 'var(--warning)' }}>{(isHwMode || isRedo) ? 'No time limit' : `${tl} min`}</span>
          </div>
          {isRedo ? (
            <>
              <p style={{ fontSize: '1rem', color: 'var(--text)', marginBottom: 12, lineHeight: 1.6 }}>
                This is revision — only the questions you got wrong, with no clock.
              </p>
              <p style={{ fontSize: '0.85rem', color: 'var(--text-dim)', marginBottom: 28, lineHeight: 1.6 }}>
                Take as long as you need. It does not change the mark for the original test.
              </p>
            </>
          ) : isHwMode ? (
            <>
              <p style={{ fontSize: '1rem', color: 'var(--text)', marginBottom: 12, lineHeight: 1.6 }}>This is a homework quiz. You can save and exit at any time.</p>
              <div className="neon-popup-save-box">
                <p className="pixel-heading neon-popup-heading" style={{ fontSize: '1rem', margin: 0 }}>Your progress will be saved if you leave.</p>
              </div>
            </>
          ) : (
            <>
              <p style={{ fontSize: '1rem', color: 'var(--text)', marginBottom: 12, lineHeight: 1.6 }}>Stay on this tab until you have finished.</p>
              <p style={{ fontSize: '1rem', color: 'var(--danger)', marginBottom: 8, lineHeight: 1.6 }}>You only have one attempt.</p>
              <p style={{ fontSize: '0.85rem', color: 'var(--text-dim)', marginBottom: 28, lineHeight: 1.6 }}>If you do leave, your answers are saved and the test will be waiting — but the clock keeps running.</p>
            </>
          )}
          <div style={{ display: 'flex', gap: 16, justifyContent: 'center', flexWrap: 'wrap' }}>
            <button className="btn" style={{ padding: '14px 40px', fontSize: '0.7rem' }} autoFocus onClick={confirmStartQuiz}>Start Quiz</button>
            <button className="btn btn-outline" style={{ padding: '14px 40px', fontSize: '0.7rem' }} onClick={() => setShowWarning(null)}>Cancel</button>
          </div>
        </div>
      </div>
    )
  }

  // ===== QUIZ-TAKING / RESULTS / REVIEW =====
  // Shown over whichever screen is open, so it works both from the feedback
  // inside a paper and from the dashboard.
  const rewritePanel = rewriteOpen ? (
    <div className="qt-rewrite-overlay">
      <div className="qt-rewrite-panel">
        <div className="qt-rewrite-top">
          <span className="qt-rewrite-heading">Write it again</span>
          <button className="qt-rewrite-close" onClick={() => { setRewriteOpen(null); setRewriteText(''); setRewriteError('') }} disabled={rewriteBusy}>✕</button>
        </div>
        {rewriteOpen.prompt && (
          <div className="qt-rewrite-prompt" dangerouslySetInnerHTML={{ __html: rewriteOpen.prompt }} />
        )}
        <div className="qt-rewrite-advice">
          Your first version scored {rewriteOpen.mark.totalScore}/25. Use the feedback, change what you
          want, and send it when you are happy with it.
        </div>
        <textarea
          className="qt-rewrite-area"
          value={rewriteText}
          onChange={(e) => { setRewriteText(e.target.value); setRewriteError('') }}
          placeholder="Write your new version here..."
          disabled={rewriteBusy}
          autoFocus
        />
        <div className="qt-rewrite-foot">
          <span className="qt-rewrite-count">{rewriteText.trim() ? rewriteText.trim().split(/\s+/).length : 0} words</span>
          {rewriteError && <span className="qt-rewrite-error">{rewriteError}</span>}
          <button className="qt-rewrite-send" onClick={submitRewrite} disabled={rewriteBusy}>
            {rewriteBusy ? 'Marking your rewrite...' : 'Send for feedback'}
          </button>
        </div>
      </div>
    </div>
  ) : null

  if (takingQuiz && resolvedQuestions) {
    const questions = resolvedQuestions
    const total = questions.length

    // ===== TRIAL TEST PRE-SCREENS =====
    if (trialScreen !== null && takingQuiz.trialTest) {
      const subj = takingQuiz.trialTestSubject || 'sel-reading'
      const instrData = TRIAL_INSTRUCTIONS[subj] || TRIAL_INSTRUCTIONS['sel-reading']

      if (trialScreen === 0) {
        const nameMatch = trialNameInput.trim().toLowerCase() === user.name.trim().toLowerCase()
        return (
          <div className="tt-backdrop">
            <div className="tt-panel">
              <div className="tt-header-bar" />
              <div className="tt-content-center">
                <img src="/avant-logo.png" alt="Avant OC & Selective" className="tt-school-logo" />
                <h1 className="tt-welcome-title">Welcome</h1>
                <p className="tt-welcome-text">In AVANT online practice tests, type in your name to pass this stage. On test day, you will be required to enter the student access code that is on your Test Admission Ticket (TAT).</p>
                <div className="tt-name-entry">
                  <input
                    className="tt-name-input"
                    value={trialNameInput}
                    onChange={(e) => setTrialNameInput(e.target.value)}
                    placeholder="Type your full name..."
                    autoFocus
                    onKeyDown={(e) => { if (e.key === 'Enter' && nameMatch) setTrialScreen(1) }}
                  />
                  {trialNameInput.trim() && !nameMatch && <p className="tt-name-hint">Please type your name exactly: <strong>{user.name}</strong></p>}
                  {nameMatch && <p className="tt-name-ok">Identity confirmed</p>}
                </div>
                <button className="tt-nav-btn tt-nav-next" disabled={!nameMatch} onClick={() => setTrialScreen(1)}>Next</button>
              </div>
            </div>
          </div>
        )
      }

      if (trialScreen === 1) {
        return (
          <div className="tt-backdrop">
            <div className="tt-panel">
              <div className="tt-header-bar"><span className="tt-header-title">Instructions</span></div>
              <div className="tt-content-scroll">
                <img src="/avant-logo.png" alt="Avant OC & Selective" className="tt-school-logo" />
                <h2 className="tt-section-title">How to navigate the test?</h2>

                <div className="tt-instr-card">
                  <div className="tt-instr-text">
                    <p><b>Next and Back</b></p>
                    <p>Once you've selected your answer, you will need to click 'Next' to go to the next question. The test won't automatically take you to the next question.</p>
                    <p>You can use the 'Back' button to review previous questions or change your answers.</p>
                  </div>
                  <div className="tt-instr-visual">
                    <div style={{ display: 'flex', gap: 12 }}>
                      <span className="tt-demo-btn tt-demo-back">&#9664; Back</span>
                      <span className="tt-demo-btn tt-demo-next">Next &#9654;</span>
                    </div>
                  </div>
                </div>

                <div className="tt-instr-card">
                  <div className="tt-instr-text">
                    <p><b>Flag feature</b></p>
                    <p>If you are finding a question difficult to answer, select your best guess and then click the flag icon to remind yourself to go back to it if you have time.</p>
                    <p>You can check which questions you flagged using the progress summary (the grid at the top of the page).</p>
                  </div>
                  <div className="tt-instr-visual">
                    <span className="tt-demo-flag">Flag &#9873;</span>
                  </div>
                </div>

                <div className="tt-instr-card">
                  <div className="tt-instr-text">
                    <p><b>Question number and progress summary</b></p>
                    <p>You will always be able to see which question you are up to and how many questions there are in total.</p>
                    <p>If you click this grid, it takes you to the progress summary. This shows you where you are up to in the test and reminds you which questions you have flagged to come back to.</p>
                    <p>The progress summary also lets you jump to any question at any time.</p>
                    <p><b>If you have time, don't forget to check it before you finish the test.</b></p>
                  </div>
                  <div className="tt-instr-visual">
                    <div className="tt-demo-progress">
                      <div className="tt-demo-q-indicator">Question 5 of {total}</div>
                      <p style={{ fontWeight: 600, fontSize: '0.85rem', textAlign: 'center', margin: '6px 0 4px' }}>Progress summary</p>
                      <div className="tt-demo-legend">
                        <span><span className="tt-legend-box tt-legend-answered"></span> Answered</span>
                        <span><span className="tt-legend-box tt-legend-unanswered"></span> Not answered</span>
                        <span><span className="tt-legend-box tt-legend-unread"></span> Not read</span>
                        <span><span className="tt-legend-box tt-legend-flagged">&#9873;</span> Flagged</span>
                      </div>
                      <div className="tt-demo-grid">
                        {Array.from({ length: Math.min(total, 17) }, (_, i) => {
                          let cls = 'tt-demo-grid-btn'
                          if (i < 4) cls += ' tt-demo-grid-answered'
                          else if (i === 4) cls += ' tt-demo-grid-unanswered'
                          return <span key={i} className={cls}>{i === 2 ? <><span className="tt-demo-grid-flag">&#9873;</span>{i + 1}</> : i + 1}</span>
                        })}
                      </div>
                    </div>
                  </div>
                </div>

              </div>
              <div className="tt-bottom-bar">
                <button className="tt-nav-btn tt-nav-back" onClick={() => setTrialScreen(0)}>&#9664; Back</button>
                <div />
                <button className="tt-nav-btn tt-nav-next" onClick={() => setTrialScreen(2)}>Next &#9654;</button>
              </div>
            </div>
          </div>
        )
      }

      if (trialScreen === 2) {
        return (
          <div className="tt-backdrop">
            <div className="tt-panel">
              <div className="tt-header-bar" />
              <div className="tt-content-scroll" style={{ padding: '40px 60px' }}>
                <img src="/avant-logo.png" alt="Avant OC & Selective" className="tt-school-logo" />
                <h2 className="tt-subject-heading">{instrData.heading}</h2>
                <h3 className="tt-subject-name">{instrData.subject}</h3>
                <div className="tt-subject-body" dangerouslySetInnerHTML={{ __html: instrData.body }} />
                <p className="tt-copyright">Every reasonable effort has been made by the publisher to trace copyright holders, but if any items requiring clearance have unwittingly been included, the publisher will be pleased to make amends at the earliest possible opportunity.</p>
              </div>
              <div className="tt-bottom-bar">
                <button className="tt-nav-btn tt-nav-back" onClick={() => setTrialScreen(1)}>&#9664; Back</button>
                <div />
                <button className="tt-nav-btn tt-nav-next" onClick={() => setTrialScreen(3)}>Next &#9654;</button>
              </div>
            </div>
          </div>
        )
      }

      if (trialScreen === 3) {
        return (
          <div className="tt-backdrop">
            <div className="tt-panel">
              <div className="tt-header-bar" />
              <div className="tt-content-center">
                <img src="/avant-logo.png" alt="Avant OC & Selective" className="tt-school-logo" />
                <div className="tt-confirm-card">
                  <h2 className="tt-confirm-heading">{instrData.heading} - {instrData.subject}</h2>
                  <p className="tt-confirm-name">{user.name}</p>
                  <p className="tt-confirm-question">Are you sure you have finished reading the instructions?</p>
                  <p className="tt-confirm-note">You will not be able to read them again until the test begins.</p>
                  <div className="tt-confirm-actions">
                    <button className="tt-nav-btn tt-nav-back" onClick={() => setTrialScreen(2)}>No, go back</button>
                    <button className="tt-nav-btn tt-nav-next" onClick={startTrialQuiz}>Yes, start test</button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        )
      }
    }

    // Results screen
    if (submittedResult && !reviewMode) {
      const score = submittedResult.score
      const markTotal = submittedResult.total
      const coins = score * 10
      const pct = markTotal > 0 ? Math.round((score / markTotal) * 100) : 0
      const allAttempts = getHomeworkAttemptsForQuiz(takingQuiz.id)
      const sorted = [...allAttempts].sort((a, b) => b.score - a.score)
      const rank = sorted.findIndex((a) => a.studentId === user.id) + 1
      const totalStudents = allAttempts.length
      const classAvgPct = totalStudents > 0 ? Math.round(allAttempts.reduce((sum, a) => sum + Math.round((a.score / a.total) * 100), 0) / totalStudents) : 0
      // The spread matters as much as the average: a 60% average with a 95%
      // top mark says something different from one where nobody passed 65%.
      const cohortScores = allAttempts.filter((a) => a.total > 0).map((a) => a.score).sort((x, y) => x - y)
      const classAvgScore = cohortScores.length ? Math.round(cohortScores.reduce((s, v) => s + v, 0) / cohortScores.length) : null
      const classMedianScore = cohortScores.length
        ? (cohortScores.length % 2
            ? cohortScores[(cohortScores.length - 1) / 2]
            : Math.round((cohortScores[cohortScores.length / 2 - 1] + cohortScores[cohortScores.length / 2]) / 2))
        : null
      const classTopScore = cohortScores.length ? cohortScores[cohortScores.length - 1] : null
      const cohortPcts = allAttempts.filter((a) => a.total > 0).map((a) => Math.round((a.score / a.total) * 100)).sort((x, y) => x - y)
      const classMedianPct = cohortPcts.length
        ? (cohortPcts.length % 2
            ? cohortPcts[(cohortPcts.length - 1) / 2]
            : Math.round((cohortPcts[cohortPcts.length / 2 - 1] + cohortPcts[cohortPcts.length / 2]) / 2))
        : null
      const classTopPct = cohortPcts.length ? cohortPcts[cohortPcts.length - 1] : null

      const isTrialPaper = !!(courseForQuizSet(takingQuiz.id, user.id)?.trialTest)
      let grade, gradeColor
      if (isTrialPaper) { grade = ''; gradeColor = 'var(--text)' }
      else if (pct === 100) { grade = 'Mastery'; gradeColor = '#b464ff' }
      else if (pct >= 80) { grade = 'High Distinction'; gradeColor = '#00e5ff' }
      else if (pct >= 55) { grade = 'Distinction'; gradeColor = '#66bb6a' }
      else if (pct >= 40) { grade = 'Satisfactory'; gradeColor = '#ffab00' }
      else if (pct >= 20) { grade = 'Credit'; gradeColor = '#ff9100' }
      else { grade = 'Needs Review'; gradeColor = '#ff1744' }

      const studentNow = getStudentById(user.id)
      const totalBalance = studentNow ? studentNow.coins : 0

      const percentile = getStudentPercentile(user.id, takingQuiz.id)
      const historicalAll = getAllAttemptsForQuizSet(takingQuiz.id)
      const historicalAttempts = historicalAll.length

      const qTimes = submittedResult.questionTimes || []
      const totalSec = qTimes.reduce((s, t) => s + (t || 0), 0)
      const fmtTime = (s) => { const m = Math.floor(s / 60); return m > 0 ? `${m}m ${s % 60}s` : `${s}s` }
      const timeTaken = fmtTime(totalSec)

      // The cohort figures come from the per-quiz aggregate, which keeps one
      // number for how long a sitting took rather than the per-question list.
      // Reading the list here is why the average time never once appeared.
      const allTimeTotals = allAttempts
        .map((a) => Number(a.seconds) || (a.questionTimes || []).reduce((n, t) => n + (t || 0), 0))
        .filter((t) => t > 0)
      const avgTimeTaken = allTimeTotals.length > 0 ? fmtTime(Math.round(allTimeTotals.reduce((a, b) => a + b, 0) / allTimeTotals.length)) : null

      const questionsCorrect = score
      const questionsSkipped = submittedResult.answers.filter(a => a === -1 || a === null || a === undefined).length

      const questionBreakdown = questions.map((q, qi) => {
        const answer = submittedResult.answers[qi]
        const correct = isQuestionCorrect(q, answer)
        const skipped = answer === -1 || answer === null || answer === undefined
        // The cohort answered the whole paper, so their answers are looked up
        // by the paper's question number rather than by this screen's.
        //
        // This divided a count of correct answers by every attempt, and the
        // attempts served from the quizStats aggregate carry no answers - so
        // every one of them counted as wrong and the column read 0% on every
        // question, which was not missing data but a false statement about the
        // class. null now means nobody could be counted, and the column says so.
        const classPct = classCorrectPct(allAttempts, paperQ(qi), (ans) => isQuestionCorrect(q, ans))
        const tag = q.tag || ''
        // Numbered as the student sat it. A revision is its own short paper -
        // the header during the sitting says "Question 1 of 2" - so the
        // breakdown saying Q3 and Q7 would be the only place those numbers
        // appeared. `at` is carried separately because review is opened by
        // position, and the two part company the moment they stop matching.
        return { num: qi + 1, at: qi, correct, skipped, classPct, tag }
      })

      const enterReview = (startQ) => {
        const saved = getHomeworkReviewState(takingQuiz.id, user.id)
        if (saved) {
          setReviewChats(saved.chats || {})
          setReviewTokensAwarded(saved.tokens || {})
        } else {
          setReviewChats({})
          setReviewTokensAwarded({})
        }
        // The whole paper is reviewable, in the order it was sat. Reviewing only
        // the wrong ones renumbered them 1, 2, 3 — so question 12 was headed
        // "Question 3" and the questions in between were missing altogether.
        const wrongIdxs = questions
          .map((qq, i) => (isQuestionCorrect(qq, submittedResult.answers[i]) ? -1 : i))
          .filter((i) => i !== -1)
        const indices = questions.map((_, i) => i)
        setReviewIndices(indices)
        // Opened without a question in mind, review starts at the first one they
        // got wrong: that is what a student is there for.
        const actualStart = (startQ !== undefined && indices.includes(startQ))
          ? startQ
          : (wrongIdxs.length > 0 ? wrongIdxs[0] : 0)
        setCurrentQ(actualStart)
        setShowStatsPopup(true)
        setShowVocabHint(!hasSeenVocabHint())
        setReviewMode(true)
      }

      if (!quizResultsVisible(takingQuiz.id, user.id)) {
        return (
          <div className="page-center" style={{ minHeight: '100dvh' }}>
            <div className="card" style={{ maxWidth: 520, textAlign: 'center', padding: '36px 32px' }}>
              <p className="pixel-heading" style={{ fontSize: '0.9rem', marginBottom: 14 }}>Paper submitted</p>
              <p style={{ fontSize: '1.05rem', lineHeight: 1.7, marginBottom: 10 }}>
                <strong>{takingQuiz.friendlyTitle}</strong> has been handed in.
              </p>
              <p className="text-dim" style={{ fontSize: '0.85rem', lineHeight: 1.7, marginBottom: 24 }}>
                This is a trial test. Your paper is closed now — no marks, no answers, and no review —
                until your teacher releases the results for the whole sitting.
              </p>
              <button className="btn" onClick={() => { exitQuiz(); setActiveModuleId(null) }}>Back to my dashboard</button>
            </div>
          </div>
        )
      }

      // A writing answer is marked by a teacher, so nothing about this
      // paper's score, rank or class figures means anything until they have.
      // Once the mark is in, it is part of the score like any other question.
      const awaitingMarking = attemptAwaitsMarking(takingQuiz.id, user.id)

      // The quest gets its own end screen. The report below answers "how did
      // I do, question by question", which is the right question for a paper a
      // teacher set and will go through in class. The quest is six questions a
      // day for the whole school and nobody is going through it in class, so it
      // gets three numbers, a curve and the week instead.
      //
      // A revision redo keeps the ordinary report: it is a short paper made out
      // of questions already sat, it has no cohort and no XP, and the quest
      // screen would have nothing to put in any of its three panels.
      if (isQuestSet(takingQuiz.id) && !isRedo && !awaitingMarking) {
        const papers = questDay?.papers || []
        const mine = papers.find((p) => p.quizSetId === takingQuiz.id)
        // The next of today's three in the same band that has not been sat.
        const next = papers.find((p) => p.band === mine?.band
          && p.quizSetId !== takingQuiz.id
          && !getHomeworkAttempt(p.quizSetId, user.id)) || null
        return <QuestResults
          title={mine?.title || takingQuiz.friendlyTitle}
          genre={mine?.genre}
          band={mine?.band}
          score={score}
          total={markTotal}
          cohort={allAttempts}
          studentId={user.id}
          quizSetId={takingQuiz.id}
          todayKey={questTodayKey()}
          next={next}
          onOpenNext={openNextQuestPaper}
          onReview={() => enterReview(0)}
          onExit={exitQuiz}
        />
      }

      return <HwResults
        awaitingMarking={awaitingMarking}
        title={takingQuiz.friendlyTitle}
        score={score} total={markTotal} pct={pct} coins={coins}
        grade={grade} gradeColor={gradeColor}
        rank={rank} totalStudents={totalStudents} classAvgPct={classAvgPct}
        classAvgScore={classAvgScore} classMedianScore={classMedianScore} classTopScore={classTopScore} totalBalance={totalBalance}
        percentile={percentile} historicalAttempts={historicalAttempts}
        timeTaken={timeTaken} avgTimeTaken={avgTimeTaken} questionsCorrect={questionsCorrect} questionsSkipped={questionsSkipped}
        questionBreakdown={questionBreakdown}
        isRedo={isRedo}
        onGoToQuestion={(qi) => enterReview(qi)}
        onReview={() => enterReview(0)}
        onExit={exitQuiz}
      />
    }

    // Quiz-taking or review mode
    const q = questions[currentQ]
    const isReview = reviewMode
    const selectedAnswer = quizAnswers[currentQ] ?? (submittedResult ? submittedResult.answers[currentQ] : -1)
    const answered = isReview ? total : quizAnswers.filter((a, ai) => isAnswered(a, (questions[ai]?.type || 'multiple-choice'))).length
    const isLow = timeLeft !== null && timeLeft < 60000
    const time = timeLeft !== null ? formatTimeSplit(timeLeft) : null

    return (
      <div className="qt-backdrop" onClick={() => setShowQGrid(false)}>
        {interruptedNotice && (
          <div className="neon-overlay" style={{ zIndex: 4000 }} onClick={() => setInterruptedNotice(null)}>
            <div className="neon-popup" style={{ maxWidth: 460, padding: '36px 32px' }} onClick={(e) => e.stopPropagation()}>
              <h2 style={{ marginTop: 0 }}>Welcome back</h2>
              <p style={{ fontSize: '1rem', lineHeight: 1.7, marginBottom: 10 }}>
                You left <strong>{interruptedNotice}</strong> and your answers were kept. Carry on from where you
                were — the clock has kept running, so go straight back to it.
              </p>
              <button className="btn" onClick={() => setInterruptedNotice(null)}>Keep going</button>
            </div>
          </div>
        )}
        <div className="qt-panel" onClick={() => setShowQGrid(false)} onCopy={(e) => e.preventDefault()} onCut={(e) => e.preventDefault()} onContextMenu={(e) => e.preventDefault()} style={{ userSelect: 'none' }}>
          {/* Top bar */}
          <div className="qt-topbar">
            <div className="qt-timer-area">
              {!isReview && showTimerDisplay && time ? (
                <div className={`qt-timer ${isLow ? 'qt-timer-low' : ''}`}>
                  <span className="qt-timer-num">{time.m}</span>
                  <span className="qt-timer-sep">:</span>
                  <span className="qt-timer-num">{time.s}</span>
                  <span className="qt-timer-labels"><span>Min</span><span>Sec</span></span>
                </div>
              ) : null}
              {!isReview && (
                <button className="qt-hide-timer" onClick={() => setShowTimerDisplay(!showTimerDisplay)}>
                  {showTimerDisplay ? 'Hide time' : 'Show time'}
                </button>
              )}
              {isReview && (() => {
                const reviewPct = submittedResult.total > 0 ? Math.round((submittedResult.score / submittedResult.total) * 100) : 0
                const reviewIsTrial = !!(courseForQuizSet(takingQuiz.id, user.id)?.trialTest)
                let reviewGrade, reviewGradeColor
                if (reviewIsTrial) { reviewGrade = ''; reviewGradeColor = '#fff' }
                else if (reviewPct === 100) { reviewGrade = 'Mastery'; reviewGradeColor = '#b464ff' }
                else if (reviewPct >= 80) { reviewGrade = 'High Distinction'; reviewGradeColor = '#00e5ff' }
                else if (reviewPct >= 55) { reviewGrade = 'Distinction'; reviewGradeColor = '#76ff03' }
                else if (reviewPct >= 40) { reviewGrade = 'Satisfactory'; reviewGradeColor = '#ffab00' }
                else if (reviewPct >= 20) { reviewGrade = 'Credit'; reviewGradeColor = '#ff9100' }
                else { reviewGrade = 'Needs Review'; reviewGradeColor = '#ff1744' }
                return (
                  <div className="qt-review-score" style={{ color: reviewGradeColor }}>
                    {submittedResult.score}/{submittedResult.total} ({reviewPct}%){reviewGrade ? ` — ${reviewGrade}` : ''}
                  </div>
                )
              })()}
            </div>

            <div className="qt-center-group">
              <div className="qt-question-indicator">
                Question <strong>{currentQ + 1}</strong> of <strong>{total}</strong>{isReview ? ' — Review' : ''}
                {/* Reviewing the whole paper means most questions are ones they
                    got right, so each says which it is. */}
                {isReview && submittedResult && (
                  isQuestionCorrect(q, submittedResult.answers[currentQ])
                    ? <span className="qt-review-mark qt-review-mark-right">Correct</span>
                    : <span className="qt-review-mark qt-review-mark-wrong">Not correct</span>
                )}
              </div>
              <div className="qt-grid-trigger-wrap">
                <button className="qt-grid-trigger" onClick={(e) => { e.stopPropagation(); setShowQGrid(!showQGrid) }} title="Jump to question">
                  {[...Array(6)].map((_, i) => <span key={i} className="qt-grid-sq" />)}
                </button>
                {showQGrid && (
                  <div className="qt-grid-dropdown qt-progress-summary" onClick={(e) => e.stopPropagation()}>
                    {!isReview && (
                      <div className="qt-progress-legend">
                        <span className="qt-progress-legend-item"><span className="qt-legend-swatch qt-legend-answered"></span> {quizAnswers.filter((a, ai) => isAnswered(a, questions[ai]?.type || 'multiple-choice')).length} Answered</span>
                        <span className="qt-progress-legend-item"><span className="qt-legend-swatch qt-legend-unanswered"></span> {questions.filter((_, i) => visitedQuestions.has(i) && !isAnswered(quizAnswers[i], questions[i]?.type || 'multiple-choice')).length} Not answered</span>
                        <span className="qt-progress-legend-item"><span className="qt-legend-swatch qt-legend-unread"></span> {questions.filter((_, i) => !visitedQuestions.has(i)).length} Not read</span>
                        <span className="qt-progress-legend-item"><span className="qt-legend-swatch qt-legend-flagged">&#9873;</span> {flagged.size} Flagged</span>
                      </div>
                    )}
                    <p style={{ textAlign: 'center', fontWeight: 600, fontSize: '0.95rem', color: '#333', margin: '6px 0 8px' }}>Progress summary</p>
                    <div className="qt-progress-grid">
                      {questions.map((qq, i) => {
                        let cls = 'qt-grid-btn'
                        if (i === currentQ) cls += ' qt-grid-btn-current'
                        if (isReview) {
                          const ans = submittedResult.answers[i]
                          cls += isQuestionCorrect(qq, ans) ? ' qt-grid-btn-correct' : (isAnswered(ans, qq.type || 'multiple-choice') ? ' qt-grid-btn-wrong' : '')
                        } else {
                          if (isAnswered(quizAnswers[i], qq.type || 'multiple-choice')) cls += ' qt-grid-btn-navy'
                          else if (visitedQuestions.has(i)) cls += ' qt-grid-btn-grey'
                          else cls += ' qt-grid-btn-unread'
                        }
                        const isFlagged = !isReview && flagged.has(i)
                        return (
                          <button key={i} className={cls} onClick={() => { setCurrentQ(i); setShowQGrid(false) }}>
                            {isFlagged && <span className="qt-grid-flag-icon">&#9873;</span>}
                            {i + 1}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )}
              </div>
            </div>
            <div style={{ justifySelf: 'end' }}>
              <button className="qt-report-error-btn" onClick={() => { setShowReportModal('question'); setReportType(''); setReportDetails(''); setReportSent(false) }}>{'⚠'} Report Error</button>
            </div>
          </div>

          {/* Banners: the review prompt, then the vocabulary tip beneath it. */}
          {(
            <div className="qt-banner-anchor">
            <div className={`qt-banner-stack${bannersVisible ? '' : ' is-hidden'}`} aria-hidden={!bannersVisible}>
              {isReview && reviewNudge && (
                <div className="qt-review-nudge" key={currentQ}>Take a look at the help below — explain this one in your own words for a token!</div>
              )}
              {isReview && submittedResult && isQuestionCorrect(q, submittedResult.answers[currentQ]) && (
                <div className="qt-review-nudge qt-review-nudge-correct" key={`correct-${currentQ}`}>+10 Coins — Correct answer!</div>
              )}
              {isReview && showVocabHint && (
                <div className="qt-vocab-hint" onClick={markVocabHintSeen}>
                  <span className="qt-vocab-hint-icon">{'\u{1F4D6}'}</span>
                  <span>Double-click any word to look it up and add it to your <strong>Vocabulary Bank</strong></span>
                </div>
              )}
            </div>
            </div>
          )}

          {/* Two-panel content */}
          {(() => {
            const qType = q.type || 'multiple-choice'
            const isGuidedActive = qType === 'guided-writing' && !isReview
            if (isGuidedActive) {
              return (
                <div className="qt-guided-fullwidth">
                  <GuidedWriting
                    question={q}
                    value={typeof quizAnswers[currentQ] === 'string' ? quizAnswers[currentQ] : ''}
                    onChange={(html) => { setQuizAnswers(prev => { const next = [...prev]; next[currentQ] = html; return next }) }}
                    session={guidedSessions[currentQ]}
                    busy={guidedBusy === currentQ}
                    onAsk={(action) => askCoach(currentQ, q, action)}
                    onTakeCard={(card) => takeCoachCard(currentQ, card)}
                  />
                </div>
              )
            }
            const isClozeActive = qType === 'dropdown-cloze' && !isReview
            if (isClozeActive) {
              return (
                <div className="qt-cloze-fullwidth">
                  <div className="qt-watermark" aria-hidden="true">
                    <div className="qt-watermark-inner">
                      {Array.from({ length: 6 }, (_, i) => (
                        <div key={i} className="qt-watermark-row">
                          <img src="/avant-logo.png" className="qt-watermark-logo" alt="" />
                          <span className="qt-watermark-name">{user.name}{watermarkEmail && <span className="qt-watermark-email">{watermarkEmail}</span>}</span>
                          <img src="/avant-logo.png" className="qt-watermark-logo" alt="" />
                          <span className="qt-watermark-name">{user.name}{watermarkEmail && <span className="qt-watermark-email">{watermarkEmail}</span>}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                  {q.prompt && <div className="qt-prompt-display" style={{ fontWeight: 700, marginBottom: 12 }} dangerouslySetInnerHTML={{ __html: q.prompt }} />}
                  <div className="qt-cloze-instructions">Read the text below and select the correct word or phrase for each gap from the drop-down list.</div>
                  <div className="qt-cloze-passage-text">
                    {(() => {
                      const blanks = q.blanks || []
                      const answers = Array.isArray(selectedAnswer) ? selectedAnswer : new Array(blanks.length).fill(-1)
                      return (
                        <ClozeText
                          html={q.text || ''}
                          blanks={blanks}
                          answers={answers}
                          onPick={(gap, val) => setQuizAnswers((prev) => {
                            const next = [...prev]
                            const arr = Array.isArray(next[currentQ]) ? [...next[currentQ]] : new Array(blanks.length).fill(-1)
                            arr[gap] = val
                            next[currentQ] = arr
                            return next
                          })}
                        />
                      )
                    })()}
                  </div>
                </div>
              )
            }
            return null
          })()}
          {(() => {
            const qType = q.type || 'multiple-choice'
            if (qType === 'guided-writing' && !isReview) return null
            const isClozeActive = qType === 'dropdown-cloze' && !isReview
            if (isClozeActive) return null
            const hasExtracts = q.descriptions && q.descriptions.length > 0 && (qType === 'multi-description' || qType === 'multi-matching')
            return (
          <div className={`qt-split ${expandedLeft ? 'qt-split-expanded' : ''}`}>
            <div className="qt-split-left" style={{ '--wm-name': `"${user.name}"`, userSelect: 'text' }} onDoubleClick={handleWordDoubleClick}>
              <div className="qt-watermark" aria-hidden="true">
                <div className="qt-watermark-inner">
                {Array.from({ length: 6 }, (_, i) => (
                  <div key={i} className="qt-watermark-row">
                    <img src="/avant-logo.png" className="qt-watermark-logo" alt="" />
                    <span className="qt-watermark-name">{user.name}{watermarkEmail && <span className="qt-watermark-email">{watermarkEmail}</span>}</span>
                    <img src="/avant-logo.png" className="qt-watermark-logo" alt="" />
                    <span className="qt-watermark-name">{user.name}{watermarkEmail && <span className="qt-watermark-email">{watermarkEmail}</span>}</span>
                  </div>
                ))}
                </div>
              </div>
              {isReview && q.videoUrl && (() => {
                // YouTube, Vimeo, Loom, Google Drive and direct video files embed;
                // any other link opens in a new tab rather than silently vanishing.
                const video = parseVideoUrl(q.videoUrl)
                if (!video) return null
                if (!video.embedUrl) {
                  return (
                    <a className="qt-video-btn" href={video.url} target="_blank" rel="noopener noreferrer">
                      <span className="qt-video-btn-icon">↗</span>
                      <span>Open Explanation Video</span>
                    </a>
                  )
                }
                const isOpen = showVideoQ === currentQ
                return (
                  <>
                    <button className="qt-video-btn" onClick={() => setShowVideoQ(isOpen ? null : currentQ)}>
                      <span className="qt-video-btn-icon">{isOpen ? '▼' : '▶'}</span>
                      <span>{isOpen ? 'Hide Explanation Video' : 'Show Explanation Video'}</span>
                    </button>
                    {isOpen && (
                      <div className="qt-video-embed">
                        {video.kind === 'file' ? (
                          <video src={video.embedUrl} controls preload="metadata" />
                        ) : (
                          <iframe src={video.embedUrl} allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; fullscreen" allowFullScreen />
                        )}
                      </div>
                    )}
                  </>
                )
              })()}
              {q.descriptions && q.descriptions.length > 0 && (
                <>
                  <div className="qt-desc-tabs">
                    {q.descriptions.map((d, di) => (
                      <button key={di} className={`qt-desc-tab${studentDescTab === di ? ' qt-desc-tab-active' : ''}`} onClick={() => setStudentDescTab(di)}>
                        {extractTabLabel(d.title, di)}
                      </button>
                    ))}
                  </div>
                  <div className="qt-desc-content">
                    <RichText html={q.descriptions[studentDescTab]?.content || ''} />
                  </div>
                </>
              )}
              {!hasExtracts && (
                <div className="qt-question-text">
                  <RichText html={q.text} />
                  {isWritingType(qType) && !isReview && q.prompt && (
                    <div className="qt-prompt-display" style={{ marginTop: 20 }} dangerouslySetInnerHTML={{ __html: q.prompt }} />
                  )}
                </div>
              )}
            </div>
            <div className="qt-split-divider" onClick={() => setExpandedLeft((e) => !e)} />
            <div className="qt-split-right" ref={dragScrollRef} onDragOver={e => {
              e.preventDefault()
              if (!dragScrollRef.current) return
              const rect = dragScrollRef.current.getBoundingClientRect()
              const y = e.clientY
              const EDGE = 60, SPEED = 6
              if (y > rect.bottom - EDGE) dragScrollRef.current.scrollTop += SPEED
              else if (y < rect.top + EDGE) dragScrollRef.current.scrollTop -= SPEED
            }}>
              {isReview ? (() => {
                const picked = submittedResult.answers[currentQ]
                const qType = q.type || 'multiple-choice'
                const isCorrectQ = isQuestionCorrect(q, picked)
                const skipped = isWritingType(qType) ? (typeof picked !== 'string' || !picked.trim()) : (Array.isArray(picked) ? picked.every(x => x === -1) : picked === -1)
                const allAttempts = getHomeworkAttemptsForQuiz(takingQuiz.id)
                // Attempts served from the quizStats aggregate carry a score and
                // a per-question right/wrong list, but no answers - so the share
                // of the class who got this right is read from that list, and
                // only falls back to marking answers for attempts held locally.
                const classPct = classCorrectPct(allAttempts, currentQ, (ans) => isQuestionCorrect(q, ans))
                const timesForQ = allAttempts.map(a => a.questionTimes?.[currentQ]).filter(t => t != null && t > 0)
                const avgTimeSec = timesForQ.length > 0 ? Math.round(timesForQ.reduce((a, b) => a + b, 0) / timesForQ.length) : null
                const studentTimeSec = submittedResult.questionTimes?.[currentQ]
                function formatTime(s) { return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s` }

                const reviewStats = (
                  <div className="qt-stats-strip">
                    <button className="qt-stats-strip-toggle" onClick={() => setShowStatsPopup(p => !p)}>
                      {showStatsPopup ? '▾ Hide stats' : '▸ Show stats'}
                    </button>
                    {showStatsPopup && (
                      <div className="qt-stats-strip-body">
                        <div className={`qt-review-stat-cell ${isCorrectQ ? 'qt-review-stat-correct' : 'qt-review-stat-wrong'}`}>
                          <span className="qt-review-stat-icon">{isCorrectQ ? '✓' : '✗'}</span>
                          <span className="qt-review-stat-label">{isWritingType(qType) ? 'Written' : isCorrectQ ? 'Correct' : (Array.isArray(submittedResult.answers[currentQ]) ? submittedResult.answers[currentQ].every(x => x === -1) : submittedResult.answers[currentQ] === -1) ? 'Skipped' : 'Incorrect'}</span>
                        </div>
                        <div className="qt-review-stat-cell">
                          {classPct == null ? (
                            <>
                              <span className="qt-review-stat-big" style={{ color: '#90a0b0' }}>—</span>
                              <span className="qt-review-stat-label">no class data yet</span>
                            </>
                          ) : (() => {
                            let diff, diffColor
                            if (classPct <= 10) { diff = 'Challenging'; diffColor = '#ff1744' }
                            else if (classPct <= 40) { diff = 'Separator'; diffColor = '#ff9100' }
                            else if (classPct <= 80) { diff = 'Average'; diffColor = '#ffab00' }
                            else { diff = 'Must Get Right'; diffColor = '#43a047' }
                            return <>
                              <span className="qt-review-stat-big" style={{ color: diffColor }}>{classPct}%</span>
                              <span className="qt-review-stat-label">answered correctly</span>
                              <span className="qt-review-stat-diff" style={{ color: diffColor }}>{diff}</span>
                            </>
                          })()}
                        </div>
                        <div className="qt-review-stat-cell">
                          {studentTimeSec != null && (
                            <div className="qt-review-time-row">
                              <span className="qt-review-stat-big">{formatTime(studentTimeSec)}</span>
                              <span className="qt-review-stat-label">your time</span>
                            </div>
                          )}
                          {avgTimeSec != null && (
                            <div className="qt-review-time-row">
                              <span className="qt-review-stat-big" style={{ color: '#1a1a2e' }}>{formatTime(avgTimeSec)}</span>
                              <span className="qt-review-stat-label">class avg</span>
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                )

                if (qType === 'multiple-choice' || qType === 'multi-description') {
                  const exp = parseExplanation(q.explanation)
                  return <>
                    <div className="qt-review-scroll">
                    {!isCorrectQ && !isWritingType(qType) && (() => {
                      const chat = reviewChats[currentQ] || { step: 'ask', messages: [] }
                      const qIdx = currentQ
                      function updateChat(next) { setReviewChats(prev => ({ ...prev, [qIdx]: next })) }
                      const correctText = q.options[q.correctIndex] || ''
                      const questionText = (q.text || '').replace(/<[^>]*>/g, '')
                      const correctLetter = String.fromCharCode(65 + q.correctIndex)
                      const myLetter = picked != null && picked >= 0 ? String.fromCharCode(65 + picked) : null
                      const isDone = chat.step === 'done'
                      // The teacher's own explanation comes first; the AI only fills
                      // the gap, and what it writes is shared with everyone else.
                      async function openHelp() {
                        const written = exp.general || exp.options?.[correctLetter]
                        if (written) return written
                        const pick = (src) => src.general || src.options?.[correctLetter]
                        const shared = await getSharedExplanation(takingQuiz.id, q, qIdx)
                        const fromShared = shared ? pick(shared) : ''
                        if (fromShared) return fromShared
                        const ai = await generateExplanation({ questionText, options: q.options, correctIndex: q.correctIndex })
                        saveSharedExplanation(takingQuiz.id, q, qIdx, ai)
                        return pick(ai)
                      }
                      async function handleExplanationSubmit(e) {
                        e.preventDefault()
                        const input = e.target.elements.explanation.value.trim()
                        if (!input) return
                        const base = { ...chat, panel: 'mine', step: 'checking', mine: input, feedback: '' }
                        updateChat(base)
                        const result = await checkExplanation({ questionText, correctAnswer: correctText, officialExplanation: [exp.general, ...Object.values(exp.options || {})].filter(Boolean).join(' '), studentReason: chat.reason || '', studentExplanation: input })
                        if (result.coherent) {
                          const doneChat = { ...base, step: 'done', feedback: result.reply }
                          updateChat(doneChat)
                          const newTokens = { ...reviewTokensAwarded }
                          if (!newTokens[`chat-${qIdx}`]) { addTokens(user.id, 1); newTokens[`chat-${qIdx}`] = true; setReviewTokensAwarded(newTokens); showTokenBanner('+1 Token — Great explanation!') }
                          saveHomeworkReviewState(takingQuiz.id, user.id, { chats: { ...reviewChats, [qIdx]: doneChat }, tokens: newTokens })
                        } else {
                          updateChat({ ...base, step: 'explain', feedback: result.reply })
                        }
                      }
                      return (
                        <ReviewHelp
                          chat={chat}
                          onChange={updateChat}
                          fetchConcept={openHelp}
                          isDone={isDone}
                          onAskTeacher={() => setAskConfirm(qIdx)}
                          asked={askedTeacher.has(qIdx)}
                          renderMine={() => (
                            <div className="qt-help-form">
                              <div className="qt-help-lead">Look at the correct answer — <b>{correctLetter}) {correctText}</b> — then say in your own words why it is right.</div>
                              {isDone ? (
                                <>
                                  {chat.mine && <div className="qt-help-mine">{chat.mine}</div>}
                                  <div className="qt-help-feedback">{chat.feedback || 'Nice work — token claimed.'}</div>
                                </>
                              ) : chat.step === 'checking' ? (
                                <div className="qt-help-loading">Reading your explanation…</div>
                              ) : (
                                <form className="qt-help-form" onSubmit={handleExplanationSubmit}>
                                  {chat.feedback && <div className="qt-help-feedback qt-help-feedback-retry">{chat.feedback}</div>}
                                  <textarea name="explanation" className="qt-help-input" rows={3} defaultValue={chat.mine || ''} placeholder="Because…" autoFocus />
                                  <button type="submit" className="qt-help-send qt-click-flash">Submit explanation</button>
                                </form>
                              )}
                            </div>
                          )}
                        />
                      )
                    })()}
                    {q.prompt && <div className="qt-prompt-display" dangerouslySetInnerHTML={{ __html: q.prompt }} />}
                    <div className="qt-options">
                      {q.options.map((opt, oi) => {
                        if (!opt) return null
                        let optClass = 'qt-option qt-option-review'
                        if (oi === q.correctIndex) optClass += ' qt-option-correct'
                        if (oi === picked && oi !== q.correctIndex) optClass += ' qt-option-wrong'
                        const letter = String.fromCharCode(65 + oi)
                        const optExp = exp.options?.[letter]
                        return (
                          <div key={oi}>
                            <div className={optClass} style={{ cursor: 'default' }}>
                              <span className={`qt-option-radio ${oi === q.correctIndex ? 'qt-radio-correct' : oi === picked ? 'qt-radio-wrong' : ''}`} />
                              <span className="qt-option-text" dangerouslySetInnerHTML={{ __html: renderMath(prepareMath(opt)) }} />
                            </div>
                            {optExp && <div className="qt-exp-wrap">
                              <div className="qt-option-explanation" dangerouslySetInnerHTML={{ __html: renderMath(optExp) }} />
                              <div className="qt-exp-actions">
                                <SpeakButton text={optExp} speechKey={`opt-${currentQ}-${oi}`} className="qt-exp-speak" />
                                <button className="qt-exp-report" title="Report explanation issue" onClick={() => { setShowReportModal('explanation'); setReportType(''); setReportDetails(''); setReportSent(false) }}>🚩</button>
                              </div>
                            </div>}
                          </div>
                        )
                      })}
                    </div>
                    </div>
                    {reviewStats}
                  </>
                }

                if (qType === 'dropdown-cloze') {
                  const blanks = q.blanks || []
                  const answers = Array.isArray(picked) ? picked : []
                  const correctCount = blanks.filter((b, i) => answers[i] === b.correctIndex).length
                  const wrongGaps = blanks.map((b, i) => (answers[i] === b.correctIndex ? -1 : i)).filter((i) => i >= 0)
                  const parts = (q.text || '').split('___')
                  const plain = (html) => (html || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
                  // The sentence around a gap, for the AI to explain against.
                  const sentenceFor = (bi) => plain(`${parts[bi] || ''} ___ ${parts[bi + 1] || ''}`)
                  // A gap behaves like a small multiple-choice question, which is
                  // what both the explanation cache and the AI prompt expect.
                  const gapQuestion = (bi) => ({
                    id: q.id ? `${q.id}#g${bi}` : null,
                    text: sentenceFor(bi),
                    options: blanks[bi].options || [],
                    correctIndex: blanks[bi].correctIndex,
                  })
                  const gapChatKey = (bi) => `${currentQ}:g${bi}`
                  const gapDone = (bi) => {
                    const gchat = reviewChats[gapChatKey(bi)] || {}
                    const words = (blanks[bi].options || []).filter((w) => w && w.trim())
                    return words.length > 0 && words.every((_, oi) => gchat.defs?.[oi]?.ok)
                  }
                  const allGapsDone = wrongGaps.length > 0 && wrongGaps.every(gapDone)
                  return <>
                    <div className="qt-review-scroll">
                    {q.prompt && <div className="qt-prompt-display" dangerouslySetInnerHTML={{ __html: q.prompt }} />}
                    <div className="qt-review-sub-score">{correctCount}/{blanks.length} blanks correct</div>
                    <div className="qt-cloze-review-split">
                      <div className="qt-cloze-review-left">
                        <div className="qt-cloze-review-heading">The passage</div>
                        <div className="qt-cloze-passage-text">
                          {parts.map((part, pi) => (
                            <span key={pi}>
                              <span dangerouslySetInnerHTML={{ __html: part }} />
                              {pi < parts.length - 1 && pi < blanks.length && (
                                <span className={`qt-cloze-gapmark ${answers[pi] === blanks[pi].correctIndex ? 'is-right' : 'is-wrong'}`}>
                                  <span className="qt-cloze-gapmark-num">{pi + 1}</span>
                                  {blanks[pi].options[blanks[pi].correctIndex] || '—'}
                                </span>
                              )}
                            </span>
                          ))}
                        </div>
                      </div>
                      <div className="qt-cloze-review-right">
                        <div className="qt-cloze-review-heading">Every gap, every choice</div>
                        {blanks.map((blank, bi) => {
                          const studentPick = answers[bi] ?? -1
                          const isRight = studentPick === blank.correctIndex
                          return (
                            <div key={bi} className={`qt-cloze-gap-card ${isRight ? 'is-right' : 'is-wrong'}`}>
                              <div className="qt-cloze-gap-card-head">
                                <span className="qt-cloze-gap-card-num">Gap {bi + 1}</span>
                                <span className="qt-cloze-gap-card-icon">{isRight ? '✓' : '✗'}</span>
                              </div>
                              <div className="qt-cloze-gap-options">
                                {(blank.options || []).map((opt, oi) => {
                                  if (!opt) return null
                                  const isCorrect = oi === blank.correctIndex
                                  const isYours = oi === studentPick && !isCorrect
                                  return (
                                    <span key={oi} className={`qt-cloze-gap-option${isCorrect ? ' is-correct' : ''}${isYours ? ' is-yours' : ''}`}>
                                      {opt}
                                      {isCorrect && <span className="qt-cloze-gap-tag">correct</span>}
                                      {isYours && <span className="qt-cloze-gap-tag">your answer</span>}
                                    </span>
                                  )
                                })}
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    </div>
                    {wrongGaps.length > 0 && (
                      <div className="qt-cloze-review-help">
                        <div className="qt-cloze-review-heading">
                          Work through the gaps you missed
                          <span className="qt-cloze-review-token">{allGapsDone ? '1 token earned ✓' : 'Define every word of each missed gap to earn 1 token'}</span>
                        </div>
                        {wrongGaps.map((bi) => {
                          const key = gapChatKey(bi)
                          const gchat = reviewChats[key] || {}
                          const gq = gapQuestion(bi)
                          const setChat = (next) => {
                            const merged = { ...reviewChats, [key]: next }
                            setReviewChats(merged)
                            const everyGapDone = wrongGaps.every((gi) => {
                              const cc = gi === bi ? next : (merged[gapChatKey(gi)] || {})
                              const words = (blanks[gi].options || []).filter((w) => w && w.trim())
                              return words.length > 0 && words.every((_, oi) => cc.defs?.[oi]?.ok)
                            })
                            let tokens = reviewTokensAwarded
                            if (everyGapDone && !tokens[`chat-${currentQ}`]) {
                              tokens = { ...tokens, [`chat-${currentQ}`]: true }
                              addTokens(user.id, 1)
                              setReviewTokensAwarded(tokens)
                              showTokenBanner('+1 Token — every word defined!')
                            }
                            saveHomeworkReviewState(takingQuiz.id, user.id, { chats: merged, tokens })
                          }
                          const fetchFor = async (kind) => {
                            const letterOf = (i) => String.fromCharCode(65 + i)
                            const pickText = (src) => kind === 'wrong'
                              ? ((answers[bi] >= 0 && src.options?.[letterOf(answers[bi])]) || src.general)
                              : (src.general || src.options?.[letterOf(blanks[bi].correctIndex)])
                            const shared = await getSharedExplanation(takingQuiz.id, gq, `${currentQ}g${bi}`)
                            if (shared) {
                              const got = pickText(shared)
                              if (got) return got
                            }
                            const ai = await generateExplanation({ questionText: gq.text, options: gq.options, correctIndex: gq.correctIndex })
                            saveSharedExplanation(takingQuiz.id, gq, `${currentQ}g${bi}`, ai)
                            return pickText(ai)
                          }
                          return (
                            <ClozeGapReview
                              key={bi}
                              gap={blanks[bi]}
                              gapIndex={bi}
                              sentence={sentenceFor(bi)}
                              chat={gchat}
                              onChange={setChat}
                              studentPick={answers[bi] ?? -1}
                              fetchConcept={() => fetchFor('concept')}
                              onAskTeacher={() => setAskConfirm(currentQ)}
                              asked={askedTeacher.has(currentQ)}
                            />
                          )
                        })}
                      </div>
                    )}
                    </div>
                    {reviewStats}
                  </>
                }

                if (qType === 'drag-drop' || qType === 'drag-sentence' || qType === 'drag-summary') {
                  const order = q.correctOrder || []
                  const opts = q.summaryOptions || []
                  const correctCount = order.filter((c, i) => Array.isArray(picked) && picked[i] === c).length
                  return <>
                    <div className="qt-review-scroll">
                    {q.prompt && <div className="qt-prompt-display" dangerouslySetInnerHTML={{ __html: q.prompt }} />}
                    <div className="qt-review-sub-score">{correctCount}/{order.length} positions correct</div>
                    {(() => {
                      // The sentences the student chose from, in the order they saw
                      // them: without the bank in front of them, the gap-by-gap list
                      // below is a list of sentences with nothing to compare against.
                      const shuffled = dragShuffles[currentQ] || opts.map((_, i) => i)
                      const visible = shuffled.filter((i) => opts[i])
                      const letterOf = (oi) => String.fromCharCode(65 + visible.indexOf(oi))
                      const usedCorrectly = new Set(order.filter((cIdx, si) => Array.isArray(picked) && picked[si] === cIdx))
                      const unused = visible.filter((oi) => !order.includes(oi))
                      return <>
                        <div className="qt-drag-sentences qt-drag-sentences-review">
                          {visible.map((oi) => (
                            <div key={oi} className={`qt-drag-sentence qt-drag-sentence-review${usedCorrectly.has(oi) ? ' is-right' : ''}${unused.includes(oi) ? ' is-extra' : ''}`}>
                              <span className="qt-drag-letter">{letterOf(oi)}</span>
                              <span>{opts[oi]}</span>
                              {unused.includes(oi) && <span className="qt-drag-extra-tag">not needed</span>}
                            </div>
                          ))}
                        </div>
                        <div className="qt-sub-review-list">
                          {order.map((correctIdx, si) => {
                            const studentPick = Array.isArray(picked) ? picked[si] : -1
                            const isRight = studentPick === correctIdx
                            return (
                              <div key={si} className={`qt-sub-review-row ${isRight ? 'qt-sub-correct' : 'qt-sub-wrong'}`}>
                                <span className="qt-sub-review-label">Gap {q.gapNumbers && q.gapNumbers[si] != null ? q.gapNumbers[si] : si + 1}.</span>
                                <span className="qt-sub-review-icon">{isRight ? '✓' : '✗'}</span>
                                {!isRight && <span className="qt-sub-review-picked">Your answer: {studentPick >= 0 ? `${letterOf(studentPick)} — ${opts[studentPick] || '—'}` : 'Skipped'}</span>}
                                <span className="qt-sub-review-correct">Correct: {opts[correctIdx] ? `${letterOf(correctIdx)} — ${opts[correctIdx]}` : '—'}</span>
                              </div>
                            )
                          })}
                        </div>
                      </>
                    })()}
                    </div>
                    {reviewStats}
                  </>
                }

                if (qType === 'multi-matching') {
                  const mqs = q.matchQuestions || []
                  const descs = q.descriptions || []
                  const answers = Array.isArray(picked) ? picked : []
                  const correctCount = mqs.filter((mq, i) => answers[i] === mq.correctExtract).length
                  const extractLabel = (i) => `Extract ${String.fromCharCode(65 + i)}`
                  const plain = (html) => (html || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
                  const wrongOnes = mqs.map((mq, i) => (answers[i] === mq.correctExtract ? -1 : i)).filter((i) => i >= 0)
                  return <>
                    <div className="qt-review-scroll">
                    {q.prompt && <div className="qt-prompt-display" dangerouslySetInnerHTML={{ __html: q.prompt }} />}
                    <div className="qt-review-sub-score">{correctCount}/{mqs.length} matches correct</div>
                    <div className="qt-match-review-extracts">
                      {descs.map((d, di) => (
                        <details key={di} className="qt-match-extract">
                          <summary>{extractLabel(di)}{d.title ? ` — ${plain(d.title)}` : ''}</summary>
                          <div className="qt-desc-content" dangerouslySetInnerHTML={{ __html: d.content }} />
                        </details>
                      ))}
                    </div>
                    {mqs.map((mq, mi) => {
                      const studentPick = answers[mi] ?? -1
                      const isRight = studentPick === mq.correctExtract
                      const key = `${currentQ}:m${mi}`
                      const mchat = reviewChats[key] || {}
                      // Each statement is its own little question: which extract
                      // it belongs to, and why the one they picked was not it.
                      const subQuestion = {
                        id: q.id ? `${q.id}#m${mi}` : null,
                        text: `${plain(q.prompt)} ${plain(mq.question)}`.trim(),
                        options: descs.map((d, di) => `${extractLabel(di)}: ${plain(d.content).slice(0, 400)}`),
                        correctIndex: mq.correctExtract,
                      }
                      const setChat = (next) => {
                        const merged = { ...reviewChats, [key]: next }
                        setReviewChats(merged)
                        saveHomeworkReviewState(takingQuiz.id, user.id, { chats: merged, tokens: reviewTokensAwarded })
                      }
                      const fetchFor = async (kind) => {
                        const letterOf = (i) => String.fromCharCode(65 + i)
                        const pickText = (src) => kind === 'wrong'
                          ? ((studentPick >= 0 && src.options?.[letterOf(studentPick)]) || src.general)
                          : (src.general || src.options?.[letterOf(mq.correctExtract)])
                        const shared = await getSharedExplanation(takingQuiz.id, subQuestion, `${currentQ}m${mi}`)
                        if (shared) {
                          const got = pickText(shared)
                          if (got) return got
                        }
                        const ai = await generateExplanation({ questionText: subQuestion.text, options: subQuestion.options, correctIndex: subQuestion.correctIndex })
                        saveSharedExplanation(takingQuiz.id, subQuestion, `${currentQ}m${mi}`, ai)
                        return pickText(ai)
                      }
                      async function submitMine(text) {
                        const input = (text || '').trim()
                        if (!input) return
                        setChat({ ...mchat, panel: 'mine', step: 'checking', mine: input, feedback: '' })
                        const result = await checkExplanation({
                          questionText: subQuestion.text,
                          correctAnswer: extractLabel(mq.correctExtract),
                          officialExplanation: [mchat.help?.wrong, mchat.help?.concept].filter(Boolean).join(' '),
                          studentReason: mchat.reason || '',
                          studentExplanation: input,
                        })
                        if (result.coherent) {
                          const doneChat = { ...mchat, panel: 'mine', step: 'done', mine: input, feedback: result.reply }
                          const merged = { ...reviewChats, [key]: doneChat }
                          setReviewChats(merged)
                          let tokens = reviewTokensAwarded
                          if (!tokens[`chat-${key}`]) {
                            tokens = { ...tokens, [`chat-${key}`]: true }
                            addTokens(user.id, 1)
                            setReviewTokensAwarded(tokens)
                            showTokenBanner('+1 Token — Great explanation!')
                          }
                          saveHomeworkReviewState(takingQuiz.id, user.id, { chats: merged, tokens })
                        } else {
                          setChat({ ...mchat, panel: 'mine', step: 'explain', mine: input, feedback: result.reply })
                        }
                      }
                      return (
                        <div key={mi} className={`qt-match-review-item ${isRight ? 'is-right' : 'is-wrong'}`}>
                          <div className="qt-match-review-head">
                            <span className="qt-match-review-num">{mi + 1}</span>
                            <span className="qt-match-review-q" dangerouslySetInnerHTML={{ __html: mq.question }} />
                            <span className="qt-match-review-icon">{isRight ? '✓' : '✗'}</span>
                          </div>
                          <div className="qt-match-review-answers">
                            {!isRight && <span className="qt-sub-review-picked">You chose: {studentPick >= 0 ? extractLabel(studentPick) : 'Skipped'}</span>}
                            <span className="qt-sub-review-correct">Correct: {extractLabel(mq.correctExtract)}</span>
                          </div>
                          {!isRight && (
                            <ReviewHelp
                              chat={mchat}
                              onChange={setChat}
                              wrongLabel="Why did I get this wrong?"
                              conceptLabel="Why is this the answer?"
                              mineLabel="Explain it yourself"
                              fetchConcept={() => fetchFor('concept')}
                              isDone={mchat.step === 'done'}
                              onAskTeacher={() => setAskConfirm(currentQ)}
                              asked={askedTeacher.has(currentQ)}
                              compact
                              renderMine={() => (
                                <div className="qt-help-form">
                                  <div className="qt-help-lead">Say in your own words why <b>{extractLabel(mq.correctExtract)}</b> is the one that matches this statement.</div>
                                  {mchat.step === 'done' ? (
                                    <>
                                      {mchat.mine && <div className="qt-help-mine">{mchat.mine}</div>}
                                      <div className="qt-help-feedback">{mchat.feedback || 'Nice work — token claimed.'}</div>
                                    </>
                                  ) : mchat.step === 'checking' ? (
                                    <div className="qt-help-loading">Reading your explanation…</div>
                                  ) : (
                                    <>
                                      {mchat.feedback && <div className="qt-help-feedback qt-help-feedback-retry">{mchat.feedback}</div>}
                                      <textarea
                                        className="qt-help-input"
                                        rows={3}
                                        defaultValue={mchat.mine || ''}
                                        placeholder="Because the extract says…"
                                        onChange={(e) => { mineDrafts.current[key] = e.target.value }}
                                      />
                                      <button className="qt-help-send" onClick={() => submitMine(mineDrafts.current[key] ?? mchat.mine)}>Submit explanation</button>
                                    </>
                                  )}
                                </div>
                              )}
                            />
                          )}
                        </div>
                      )
                    })}
                    </div>
                    {reviewStats}
                  </>
                }

                if (qType === 'free-response') {
                  const given = submittedResult?.answers?.[currentQ]
                  const written = String(given?.text || '')
                  // The teacher's mark wins wherever there is one. All three
                  // outcomes - marked, queued, nothing written - are decided in
                  // data/shortAnswer.js so this screen and the score agree by
                  // construction rather than by both remembering the rule.
                  const saMark = submittedResult
                    ? getShortAnswerMark(submittedResult.id || '', currentQ) : null
                  const st = SA.statusOf(q, given, saMark)
                  const resultsOut = quizResultsVisible(takingQuiz.id, user.id)
                  // A model answer written by the AI because the teacher wrote
                  // none. Shown, because what was being looked for is the most
                  // useful thing on this screen - but labelled, because a child
                  // should know whose standard they were measured against.
                  const aiModel = !String(q.modelAnswer || '').trim()
                    && shortModels.setId === takingQuiz.id
                    && shortModels.map[currentQ]
                  return (
                    <div className="qt-review-scroll">
                      <div className="qt-shortanswer-review">
                        {q.prompt && <div className="qt-prompt-display" dangerouslySetInnerHTML={{ __html: q.prompt }} />}
                        <div className="qt-shortanswer-label">Your answer</div>
                        <div className="qt-shortanswer-given">{written || <em>(nothing written)</em>}</div>
                        {st.state === 'queued' ? (
                          <div className="qt-shortanswer-waiting">
                            Your teacher is marking this one. It is on their list
                            &mdash; it does not count against you until they have.
                          </div>
                        ) : st.state === 'marked' ? (
                          <div className={`qt-shortanswer-mark ${st.score >= st.marks ? 'is-full' : st.score > 0 ? 'is-part' : 'is-none'}`}>
                            <strong>{st.score} out of {st.marks}</strong>
                            {st.by === 'teacher' && <span className="qt-shortanswer-by">marked by your teacher</span>}
                            {st.comment && <span className="qt-shortanswer-comment">{st.comment}</span>}
                          </div>
                        ) : null}
                        {resultsOut && (q.modelAnswer || aiModel) && (
                          <div className="qt-shortanswer-model">
                            <div className="qt-shortanswer-label">What it was looking for</div>
                            {q.modelAnswer
                              ? <RichText html={q.modelAnswer} />
                              : <p className="qt-shortanswer-model-text">{aiModel}</p>}
                            {!q.modelAnswer && aiModel && (
                              <p className="qt-shortanswer-model-note">
                                Written by the marking assistant, not by your teacher.
                                Ask them if it does not look right.
                              </p>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  )
                }

                if (isWritingType(qType)) {
                  void rewriteTick  // re-read the rewrite once one is filed
                  const writingMark = submittedResult ? getWritingMark(submittedResult.id || '', currentQ) : null
                  // Bright for bars, dark for text. Every card below is a
                  // white or cream paper surface, and the bright set cannot
                  // be read on it - 'Advanced' measured 1.5:1 against the
                  // 4.5:1 text needs. See WRITING_SCORE_INK in store.js.
                  const SCORE_LABELS_W = WRITING_SCORE_LABELS
                  const SCORE_COLORS_W = WRITING_SCORE_FILL
                  const SCORE_INK_W = WRITING_SCORE_INK
                  const scoreStep = (n) => Math.max(1, Math.min(5, Math.ceil((Number(n) || 0) / 5)))
                  const rawAnswer = typeof picked === 'string' && picked.trim() ? picked : ''
                  const TOOL_ICONS = { highlight: '🖍️', strikethrough: '~~', comment: '💬', insertion: '➕', correction: '🔤' }
                  const OLD_ICONS = { spelling: '🔤', grammar: '📝', punctuation: '✏️', vocabulary: '📖', structure: '🏗️' }

                  function stripHtmlStudent(html) {
                    let h = html.replace(/<br\s*\/?>/gi, '\n')
                    h = h.replace(/<\/p>/gi, '\n\n')
                    h = h.replace(/<\/div>/gi, '\n')
                    const d = document.createElement('div')
                    d.innerHTML = h
                    return (d.textContent || '').replace(/\n{3,}/g, '\n\n').trim()
                  }
                  function renderStudentAnnotated(html, annots) {
                    const plain = stripHtmlStudent(html || '')
                    if (!plain) return <div><em>(No answer submitted)</em></div>
                    if (!annots?.length) return <div className="qt-wr-annotated-text">{plain}</div>
                    const sorted = [...annots].filter(a => a.startOffset != null).sort((a, b) => a.startOffset - b.startOffset)
                    if (!sorted.length) return <div className="qt-wr-annotated-text">{plain}</div>
                    const commentAnnots = annots.filter(a => a.action === 'comment')
                    const parts = []
                    let cursor = 0
                    for (const ann of sorted) {
                      if (ann.startOffset < cursor) continue
                      if (ann.startOffset > cursor) parts.push(<span key={`t${cursor}`}>{plain.slice(cursor, ann.startOffset)}</span>)
                      const seg = plain.slice(ann.startOffset, ann.endOffset)
                      if (ann.action === 'highlight') parts.push(<mark key={ann.id} className="qt-wr-highlight" style={{ '--hl-color': ann.color }}>{seg}</mark>)
                      else if (ann.action === 'strikethrough') parts.push(<span key={ann.id} className="qt-wr-strike">{seg}</span>)
                      else if (ann.action === 'comment') {
                        const cIdx = commentAnnots.findIndex(a => a.id === ann.id)
                        parts.push(<span key={ann.id} className="qt-wr-comment-mark" data-comment-idx={cIdx + 1}>{seg}</span>)
                      }
                      else if (ann.action === 'insertion') parts.push(<span key={ann.id} className="qt-wr-insertion-wrap">{seg}<span className="qt-wr-insertion-text">{ann.insertionText}</span></span>)
                      else if (ann.action === 'correction') parts.push(<span key={ann.id} className="qt-wr-correction-mark"><span className="qt-wr-correction-original">{seg}</span>{ann.suggestion && <span className="qt-wr-correction-suggestion"><span className="qt-wr-correction-suggestion-label">Suggestion:</span> {ann.suggestion}</span>}</span>)
                      else parts.push(<span key={ann.id}>{seg}</span>)
                      cursor = ann.endOffset
                    }
                    if (cursor < plain.length) parts.push(<span key="end">{plain.slice(cursor)}</span>)
                    return <div className="qt-wr-annotated-wrap">
                      <div className="qt-wr-annotated-text">{parts}</div>
                      {commentAnnots.length > 0 && (
                        <div className="qt-wr-margin-comments">
                          {commentAnnots.map((ann, i) => (
                            <div key={ann.id} className="qt-wr-margin-comment">
                              <span className="qt-wr-margin-num">{i + 1}</span>
                              <span className="qt-wr-margin-text">{ann.comment}</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  }

                  return <>
                    <div className="qt-review-scroll qt-wr-review-scroll">
                    {writingMark && (
                      <div className="qt-wr-score-banner" style={{ '--banner-color': SCORE_COLORS_W[scoreStep(writingMark.totalScore)] }}>
                        <span className="qt-wr-score-banner-num">{writingMark.totalScore}</span>
                        <span className="qt-wr-score-banner-of">/25</span>
                      </div>
                    )}
                    {q.prompt && <div className="qt-prompt-display" dangerouslySetInnerHTML={{ __html: q.prompt }} />}
                    <div className="qt-freewrite-review">
                      <div className="qt-freewrite-review-label">Your Response</div>
                      <div className="qt-freewrite-review-text">
                        {renderStudentAnnotated(rawAnswer, writingMark?.annotations)}
                      </div>
                    </div>
                    {writingMark && (
                      <div className="qt-wr-feedback">
                        <div className="qt-wr-feedback-header">
                          <span className="qt-wr-feedback-title">Teacher Feedback</span>
                          <span className="qt-wr-feedback-score" style={{ color: SCORE_INK_W[scoreStep(writingMark.totalScore)] }}>{writingMark.totalScore}/25</span>
                        </div>
                        <div className="qt-wr-rubric-grid">
                          {WRITING_RUBRIC.map(cat => {
                            const mc = writingMark.categories.find(c => c.key === cat.key)
                            if (!mc) return null
                            return (
                              <div key={cat.key} className="qt-wr-rubric-item">
                                <div className="qt-wr-rubric-bar-wrap">
                                  <div className="qt-wr-rubric-bar" style={{ width: `${(mc.score / 5) * 100}%`, background: SCORE_COLORS_W[mc.score] }} />
                                </div>
                                <div className="qt-wr-rubric-label">{cat.name}</div>
                                <div className="qt-wr-rubric-score" style={{ color: SCORE_INK_W[mc.score] }}>{mc.score}/5 <span className="qt-wr-rubric-level">{SCORE_LABELS_W[mc.score]}</span></div>
                                {mc.comment && <div className="qt-wr-rubric-comment">{mc.comment}</div>}
                              </div>
                            )
                          })}
                        </div>
                        {writingMark.overallComment && (
                          <div className="qt-wr-overall">
                            <div className="qt-wr-overall-label">Overall</div>
                            <div className="qt-wr-overall-text">{writingMark.overallComment}</div>
                          </div>
                        )}
                      </div>
                    )}
                    {writingMark && (() => {
                      const done = getWritingRewrite(submittedResult?.id || '', currentQ, user.id)
                      const plainOriginal = stripHtmlStudent(rawAnswer || '')
                      if (done) {
                        const moved = done.totalScore - writingMark.totalScore
                        return (
                          <div className="qt-wr-rewrite-done">
                            <div className="qt-wr-rewrite-head">
                              <span className="qt-wr-rewrite-title">Your rewrite</span>
                              <span className="qt-wr-rewrite-score" style={{ color: SCORE_INK_W[scoreStep(done.totalScore)] }}>
                                {done.totalScore}/25
                                <span className={`qt-wr-rewrite-delta ${moved > 0 ? 'is-up' : moved < 0 ? 'is-down' : ''}`}>
                                  {moved > 0 ? `+${moved}` : moved < 0 ? moved : 'same'}
                                </span>
                              </span>
                            </div>
                            {done.improvement && <p className="qt-wr-rewrite-note">{done.improvement}</p>}
                            {done.improved?.length > 0 && (
                              <div className="qt-wr-rewrite-list">
                                <span className="qt-wr-rewrite-list-label">You did better at</span>
                                <ul>{done.improved.map((t, i) => <li key={i}>{t}</li>)}</ul>
                              </div>
                            )}
                            {done.stillToWork?.length > 0 && (
                              <div className="qt-wr-rewrite-list">
                                <span className="qt-wr-rewrite-list-label">Next time</span>
                                <ul>{done.stillToWork.map((t, i) => <li key={i}>{t}</li>)}</ul>
                              </div>
                            )}
                            <div className="qt-wr-rewrite-text">{done.text}</div>
                            <p className="qt-wr-rewrite-foot">Your mark for the test is still {writingMark.totalScore}/25 — the rewrite is practice.</p>
                            <button className="qt-wr-rewrite-btn" onClick={() => {
                              setRewriteOpen({
                                attemptId: submittedResult?.id || '',
                                questionIndex: currentQ,
                                quizSetId: takingQuiz.id,
                                originalText: plainOriginal,
                                mark: writingMark,
                                prompt: q.prompt || '',
                              })
                              setRewriteText(done.text || plainOriginal)
                              setRewriteError('')
                            }}>Try again</button>
                          </div>
                        )
                      }
                      return (
                        <div className="qt-wr-rewrite-offer">
                          <span className="qt-wr-rewrite-offer-text">
                            Read the feedback, then write this piece again. You will find out straight away what got better.
                          </span>
                          <button className="qt-wr-rewrite-btn" onClick={() => {
                            setRewriteOpen({
                              attemptId: submittedResult?.id || '',
                              questionIndex: currentQ,
                              quizSetId: takingQuiz.id,
                              originalText: plainOriginal,
                              mark: writingMark,
                              prompt: q.prompt || '',
                            })
                            setRewriteText(plainOriginal)
                            setRewriteError('')
                          }}>Rewrite this piece</button>
                        </div>
                      )
                    })()}
                    {!writingMark && (
                      <div className="qt-wr-pending">Your writing is awaiting teacher feedback.</div>
                    )}
                    </div>
                  </>
                }

                return <>{reviewStats}</>
              })() : (() => {
                const qType = q.type || 'multiple-choice'

                if (qType === 'multiple-choice' || qType === 'multi-description') {
                  return <>
                    {q.prompt && <div className="qt-prompt-display" dangerouslySetInnerHTML={{ __html: q.prompt }} />}
                    <div className="qt-options">
                      {q.options.map((opt, oi) => {
                        if (!opt) return null
                        const isSelected = selectedAnswer === oi
                        return (
                          <button key={oi} className={`qt-option qt-click-flash-option${isSelected ? ' qt-option-selected' : ''}`} onClick={() => setQuizAnswers(prev => { const next = [...prev]; next[currentQ] = oi; return next })} style={{ cursor: 'pointer' }}>
                            <span className="qt-option-radio qt-click-flash-radio" />
                            <span className="qt-option-text" dangerouslySetInnerHTML={{ __html: renderMath(prepareMath(opt)) }} />
                          </button>
                        )
                      })}
                    </div>
                  </>
                }

                if (qType === 'dropdown-cloze') {
                  return <>
                    {q.prompt && <div className="qt-prompt-display" dangerouslySetInnerHTML={{ __html: q.prompt }} />}
                    <div className="qt-cloze-blanks">
                      {(q.blanks || []).map((blank, bi) => (
                        <div key={bi} className="qt-cloze-blank-row">
                          <span className="qt-cloze-blank-label">Blank {bi + 1}:</span>
                          <select className="qt-cloze-select" value={Array.isArray(selectedAnswer) ? selectedAnswer[bi] : -1} onChange={e => {
                            const val = parseInt(e.target.value)
                            setQuizAnswers(prev => { const next = [...prev]; const arr = Array.isArray(next[currentQ]) ? [...next[currentQ]] : new Array(q.blanks.length).fill(-1); arr[bi] = val; next[currentQ] = arr; return next })
                          }}>
                            <option value={-1}>Select...</option>
                            {blank.options.map((opt, oi) => opt ? <option key={oi} value={oi}>{opt}</option> : null)}
                          </select>
                        </div>
                      ))}
                    </div>
                  </>
                }

                if (qType === 'drag-drop' || qType === 'drag-sentence' || qType === 'drag-summary') {
                  const opts = q.summaryOptions || []
                  // correctOrder[gap] = option index, so the gaps are its entries. Gaps
                  // used to equal the option count, which added a phantom gap for the
                  // extra (unused) sentence.
                  const numGaps = (q.correctOrder && q.correctOrder.length) || opts.filter(Boolean).length
                  const answers = Array.isArray(selectedAnswer) ? selectedAnswer : new Array(numGaps).fill(-1)
                  const shuffled = dragShuffles[currentQ] || opts.map((_, i) => i)
                  const dragLabel = (qType === 'drag-sentence' || q.dragType === 'sentence') ? 'sentence' : 'summary'
                  const gapLabels = shuffled.filter(i => opts[i]).map((_, g) => String.fromCharCode(65 + g))
                  const gapName = (si) => (q.gapNumbers && q.gapNumbers[si] != null ? q.gapNumbers[si] : si + 1)
                  return <>
                    {q.prompt && <div className="qt-prompt-display" dangerouslySetInnerHTML={{ __html: q.prompt }} />}
                    <p className="qt-drag-instructions">Choose from the {dragLabel === 'sentence' ? 'sentences' : 'summaries'} ({gapLabels.join(', ')}) the one which fits each gap.</p>
                    <p className="qt-drag-instructions-sub">Tap a {dragLabel} to pick it up, then tap the gap you want it in. Tap a filled gap to take it back out.</p>
                    {(() => {
                      const visible = shuffled.filter(i => opts[i])
                      const labelOf = (oi) => gapLabels[visible.indexOf(oi)]
                      // Placing a sentence moves it out of any other gap it was in.
                      const place = (si, oi) => setQuizAnswers(prev => {
                        const next = [...prev]
                        const arr = Array.isArray(next[currentQ]) ? [...next[currentQ]] : new Array(numGaps).fill(-1)
                        for (let k = 0; k < arr.length; k++) if (arr[k] === oi) arr[k] = -1
                        arr[si] = oi
                        next[currentQ] = arr
                        return next
                      })
                      const clear = (si) => setQuizAnswers(prev => {
                        const next = [...prev]
                        const arr = Array.isArray(next[currentQ]) ? [...next[currentQ]] : new Array(numGaps).fill(-1)
                        arr[si] = -1
                        next[currentQ] = arr
                        return next
                      })
                      return <>
                        {dragSource != null && opts[dragSource] && (
                          <div
                            className="qt-drag-carry"
                            style={{ left: carryPos.x, top: carryPos.y }}
                            aria-hidden="true"
                          >
                            <span className="qt-drag-letter">{labelOf(dragSource)}</span>
                            <span>{opts[dragSource]}</span>
                          </div>
                        )}
                        <div className="qt-drag-sentences">
                          {visible.map((oi) => {
                            const isPlaced = answers.includes(oi)
                            return (
                              <div
                                key={oi}
                                className={`qt-drag-sentence${dragSource === oi ? ' qt-drag-sentence-selected' : ''}${isPlaced ? ' qt-drag-sentence-used' : ''}`}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  setCarryPos({ x: e.clientX, y: e.clientY })
                                  setDragSource(dragSource === oi ? null : oi)
                                }}
                              >
                                <span className="qt-drag-letter">{labelOf(oi)}</span>
                                <span>{opts[oi]}</span>
                              </div>
                            )
                          })}
                        </div>
                        <div className="qt-drag-gaps-table">
                          {Array.from({ length: numGaps }, (_, si) => {
                            const placed = answers[si]
                            return (
                              <div
                                key={si}
                                className={`qt-drag-gap-row${dragSource != null ? ' qt-drag-gap-ready' : ''}`}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  if (dragSource != null) { place(si, dragSource); setDragSource(null) }
                                  else if (placed != null && placed !== -1) clear(si)
                                }}
                              >
                                <span className="qt-drag-gap-label">Gap {gapName(si)}</span>
                                <span className="qt-drag-gap-content">
                                  {placed != null && placed !== -1 && opts[placed]
                                    ? <span className="qt-drag-gap-filled"><b>{labelOf(placed)}</b> {opts[placed]} <span className="qt-drag-gap-remove">✕</span></span>
                                    : <span className="qt-drag-gap-empty">{dragSource != null ? `Tap to put ${dragLabel} ${labelOf(dragSource)} here` : `Tap a ${dragLabel}, then tap here`}</span>}
                                </span>
                              </div>
                            )
                          })}
                        </div>
                      </>
                    })()}
                  </>
                }

                if (qType === 'multi-matching') {
                  return <>
                    {q.prompt && <div className="qt-prompt-display" dangerouslySetInnerHTML={{ __html: q.prompt }} />}
                    <div className="qt-matching-instructions">
                      For the questions below, choose the correct extract ({(q.descriptions || []).map((_, di) => String.fromCharCode(65 + di)).join(', ')}).
                      The extracts may be chosen more than once.<br /><br />
                      Which extract…
                    </div>
                    <div className="qt-matching-questions">
                      {(q.matchQuestions || []).map((mq, mi) => (
                        <div key={mi} className="qt-matching-row">
                          <span className="qt-matching-num">{mi + 1}.</span>
                          <span className="qt-matching-question" dangerouslySetInnerHTML={{ __html: mq.question }} />
                          <select className="qt-cloze-select" value={Array.isArray(selectedAnswer) ? selectedAnswer[mi] : -1} onChange={e => {
                            const val = parseInt(e.target.value)
                            setQuizAnswers(prev => { const next = [...prev]; const arr = Array.isArray(next[currentQ]) ? [...next[currentQ]] : new Array(q.matchQuestions.length).fill(-1); arr[mi] = val; next[currentQ] = arr; return next })
                          }}>
                            <option value={-1} disabled hidden></option>
                            {(q.descriptions || []).map((d, di) => <option key={di} value={di}>{String.fromCharCode(65 + di)}</option>)}
                          </select>
                        </div>
                      ))}
                    </div>
                  </>
                }

                if (qType === 'guided-writing') {
                  return <GuidedWriting
                    question={q}
                    value={typeof selectedAnswer === 'string' ? selectedAnswer : ''}
                    onChange={(html) => { setQuizAnswers(prev => { const next = [...prev]; next[currentQ] = html; return next }) }}
                    session={guidedSessions[currentQ]}
                    busy={guidedBusy === currentQ}
                    onAsk={(action) => askCoach(currentQ, q, action)}
                    onTakeCard={(card) => takeCoachCard(currentQ, card)}
                  />
                }

                if (isWritingType(qType)) {
                  return <div className="qt-freewrite-editor-wrap">
                    <RichTextEditor
                      extended
                      value={typeof selectedAnswer === 'string' ? selectedAnswer : ''}
                      onChange={(html) => { setQuizAnswers(prev => { const next = [...prev]; next[currentQ] = html; return next }) }}
                      placeholder="Write your answer here..."
                    />
                  </div>
                }

                if (qType === 'free-response') {
                  // The answer carries its mark once the paper is handed in, so
                  // what the student types lives on .text rather than being the
                  // whole value.
                  const written = typeof selectedAnswer === 'object' && selectedAnswer
                    ? (selectedAnswer.text || '') : ''
                  const worth = q.marks && q.marks > 1 ? `${q.marks} marks` : '1 mark'
                  return <>
                  {/* The statement, as every other type shows it. */}
                  {q.prompt && <div className="qt-prompt-display" dangerouslySetInnerHTML={{ __html: q.prompt }} />}
                  <div className="qt-shortanswer-wrap">
                    <div className="qt-shortanswer-label">Your answer <span>· {worth}</span></div>
                    <textarea
                      className="qt-shortanswer-box"
                      value={written}
                      rows={4}
                      placeholder="Write your answer in a sentence or two..."
                      onChange={(e) => {
                        const text = e.target.value
                        setQuizAnswers(prev => {
                          const next = [...prev]
                          next[currentQ] = { text }
                          return next
                        })
                      }}
                    />
                  </div>
                  </>
                }

                return null
              })()}
            </div>
          </div>
            )
          })()}

          {/* Stats popup removed — now inline strip */}

          {/* The action band: its own full-width row above the nav row.
              Three full-size buttons will not fit in the left third of the
              bar - Back was being squeezed and the row overflowed - and a
              band gives Ask Teacher and the dojo an exact half each, which
              is what "the same width, flush" asked for in the first place.

              Ask Teacher only on a question they got wrong, the dojo on any
              maths or thinking skills question in Review All: a student who
              guessed one right still wants the method behind it.

              Never on writing or a short written answer. Ask Teacher sends the
              question to a teacher as something the student did not follow,
              and on these two there is nothing left to send: the writing has
              already been read and marked by a teacher, and their feedback is
              the screen the button would be pressed from; the short answer has
              the teacher's own model answer printed just above it.

              It was not a judgement call that put it there, either. Both types
              fall through isQuestionCorrect to false - there is no single
              right answer for it to compare against - so "a question they got
              wrong" was true of every piece of writing ever submitted,
              including one marked 25 out of 25. */}
          {isReview && submittedResult && (
            <div className="qt-action-band">
              {!isWritingType(q.type || 'multiple-choice')
                && (q.type || 'multiple-choice') !== 'free-response'
                && !isQuestionCorrect(q, submittedResult.answers[currentQ]) && (
                <button
                  className={`qt-ask-teacher-btn qt-click-flash${askedTeacher.has(currentQ) ? ' is-sent' : ''}`}
                  disabled={askedTeacher.has(currentQ)}
                  onClick={() => setAskConfirm(currentQ)}
                >{askedTeacher.has(currentQ) ? 'Sent to your teacher ✓' : 'Ask Teacher'}</button>
              )}
              <TrainingDojoLauncher
                key={`${takingQuiz?.id}-${currentQ}`}
                question={q}
                sourceId={takingQuiz?.id}
                questionIndex={currentQ}
                subject={subjectOfQuizSet(takingQuiz)}
                student={user}
                setTitle={takingQuiz?.friendlyTitle || ''}
                year={takingQuiz?.year || ''}
                className="qt-click-flash"
              />
            </div>
          )}

          {/* Bottom bar */}
          <div className="qt-bottombar">
            <div className="qt-bottom-left">
              <button className="qt-nav-btn qt-nav-back qt-click-flash" onClick={() => {
                if (isReview && reviewIndices.length > 0) {
                  const idx = reviewIndices.indexOf(currentQ)
                  if (idx > 0) setCurrentQ(reviewIndices[idx - 1])
                } else {
                  setCurrentQ((c) => Math.max(0, c - 1))
                }
              }} disabled={isReview ? reviewIndices.indexOf(currentQ) <= 0 : currentQ === 0}>
                &#9664; Back
              </button>
              {!isReview && takingQuiz.homeworkMode && (
                <button className="qt-save-exit-btn qt-click-flash" onClick={saveAndExitHomework}>Save &amp; Exit</button>
              )}
            </div>
            <div className="qt-bottom-center">
              {isReview ? (
                <button className="qt-nav-btn qt-nav-done qt-click-flash" onClick={exitQuiz}>Done</button>
              ) : (
                <button className="qt-submit-btn qt-click-flash" onClick={handleSubmitClick}>
                  Submit ({answered}/{total})
                </button>
              )}
            </div>
            <div className="qt-bottom-right">
              {!isReview && (
                <button className={`qt-flag-btn qt-click-flash ${flagged.has(currentQ) ? 'qt-flag-btn-active' : ''}`} onClick={toggleFlag}>
                  {flagged.has(currentQ) ? 'Flagged' : 'Flag'} &#9873;
                </button>
              )}
              {isReview && reviewIndices.indexOf(currentQ) === reviewIndices.length - 1 ? (
                <span style={{ visibility: 'hidden', padding: '22px 48px' }} />
              ) : !isReview && currentQ === total - 1 ? (
                <button className="qt-submit-btn qt-click-flash" onClick={handleSubmitClick}>
                  Submit &#9654;
                </button>
              ) : (
                <button className="qt-nav-btn qt-nav-next qt-click-flash" onClick={() => {
                  if (isReview && reviewIndices.length > 0) {
                    const idx = reviewIndices.indexOf(currentQ)
                    if (idx < reviewIndices.length - 1) setCurrentQ(reviewIndices[idx + 1])
                  } else {
                    setCurrentQ((c) => Math.min(total - 1, c + 1))
                  }
                }}>
                  Next &#9654;
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Submit confirmation popup */}
        {showSaveExitConfirm && (
          <div className="neon-overlay">
            <div className="neon-popup" style={{ maxWidth: 420 }}>
              <p className="neon-popup-heading" style={{ marginBottom: 28 }}>
                Save your progress and exit?
              </p>
              <p className="neon-popup-sub" style={{ marginBottom: 24 }}>
                You can return to finish this quiz later.
              </p>
              <div className="neon-popup-actions">
                <button className="btn" style={{ background: '#4caf50', color: '#fff' }} autoFocus onClick={confirmSaveAndExit}>Yes, Save &amp; Exit</button>
                <button className="btn btn-outline" onClick={() => setShowSaveExitConfirm(false)}>Cancel</button>
              </div>
            </div>
          </div>
        )}
        {showSubmitConfirm && (() => {
          const answeredCount = quizAnswers.filter((a, ai) => isAnswered(a, resolvedQuestions[ai]?.type || 'multiple-choice')).length
          const unansweredCount = quizAnswers.length - answeredCount
          const flaggedCount = flagged.size
          const total = quizAnswers.length || 1
          const pct = Math.round((answeredCount / total) * 100)
          const unansweredIdx = quizAnswers.map((a, ai) => ai).filter((ai) => !isAnswered(quizAnswers[ai], resolvedQuestions[ai]?.type || 'multiple-choice'))
          const flaggedIdx = [...flagged].sort((a, b) => a - b)
          const jump = (i) => { setCurrentQ(i); setShowSubmitConfirm(false) }
          return (
            <div className="neon-overlay">
              <div className="submit-card" role="dialog" aria-labelledby="submit-card-title">
                <h2 id="submit-card-title" className="submit-card-title">{unansweredCount === 0 ? 'All done — ready to submit?' : 'Ready to submit?'}</h2>
                <div className="submit-card-bar" aria-hidden="true"><div className="submit-card-bar-fill" style={{ width: `${pct}%` }} /></div>
                <div className="submit-card-stats">
                  <div className="submit-stat submit-stat-done"><b>{answeredCount}</b><span>Answered</span></div>
                  <div className={`submit-stat ${unansweredCount ? 'submit-stat-todo' : 'submit-stat-clear'}`}><b>{unansweredCount}</b><span>Unanswered</span></div>
                  {flaggedCount > 0 && <div className="submit-stat submit-stat-flag"><b>{flaggedCount}</b><span>Flagged</span></div>}
                </div>
                {unansweredIdx.length > 0 && (
                  <div className="submit-card-group">
                    <div className="submit-card-label">Not answered — tap to go back</div>
                    <div className="submit-card-chips">
                      {unansweredIdx.map((i) => <button key={i} className="submit-chip submit-chip-todo" onClick={() => jump(i)}>{i + 1}</button>)}
                    </div>
                  </div>
                )}
                {flaggedIdx.length > 0 && (
                  <div className="submit-card-group">
                    <div className="submit-card-label">Flagged for review</div>
                    <div className="submit-card-chips">
                      {flaggedIdx.map((i) => <button key={i} className="submit-chip submit-chip-flag" onClick={() => jump(i)}>{i + 1}</button>)}
                    </div>
                  </div>
                )}
                <p className="submit-card-note">You can't change your answers after submitting.</p>
                <div className="submit-card-actions">
                  <button className="submit-btn submit-btn-back" onClick={() => setShowSubmitConfirm(false)}>Keep working</button>
                  <button className="submit-btn submit-btn-go" autoFocus onClick={confirmSubmit}>Submit quiz</button>
                </div>
              </div>
            </div>
          )
        })()}
        {tokenPopup && (
          <div className="qt-token-burst" onClick={() => setTokenPopup(null)}>
            <div className="qt-token-strip">
              <span className="qt-token-shimmer" aria-hidden="true" />
              <span className="qt-token-text">{tokenPopup}</span>
            </div>
          </div>
        )}
        {vocabTooltip && (
          <>
            <div style={{ position: 'fixed', inset: 0, zIndex: 199 }} onClick={() => { setVocabTooltip(null); setVocabSaved(null); setVocabDefinition(null) }} />
            <div className="qt-vocab-tooltip" style={{ left: vocabTooltip.x, top: vocabTooltip.y }} onMouseDown={e => e.stopPropagation()} onClick={e => e.stopPropagation()}>
              {vocabSaved ? (
                <span className="qt-vocab-tooltip-saved">Added "{vocabSaved}"</span>
              ) : (
                <>
                  {reviewMode && (
                    <div style={{ marginBottom: 6, fontSize: '0.8rem', lineHeight: 1.4 }}>
                      {vocabDefLoading ? (
                        <span style={{ color: '#888', fontStyle: 'italic' }}>Looking up...</span>
                      ) : vocabDefinition ? (
                        <>
                          <span style={{ fontWeight: 700 }}>{vocabTooltip.word}</span>
                          {vocabDefinition.partOfSpeech && <span style={{ color: '#888', fontStyle: 'italic', marginLeft: 4 }}>({vocabDefinition.partOfSpeech})</span>}
                          <div style={{ color: '#444', marginTop: 3 }}>{vocabDefinition.definition}</div>
                        </>
                      ) : null}
                    </div>
                  )}
                  <button className="qt-vocab-tooltip-btn" onClick={saveVocabWord}>Add '{vocabTooltip.word}' to Vocab Bank</button>
                </>
              )}
            </div>
          </>
        )}
        {/* Old vocab onboarding removed — replaced by bottom-slide hint */}
        {markingShort && (
        <div className="qt-marking-overlay">
          <div className="qt-marking-note">
            <span className="qt-marking-spinner" />
            Marking your written answers…
          </div>
          </div>
        )}
        {rewritePanel}
        {showReportModal && (
          <ReportIssueModal
            kind={showReportModal}
            question={resolvedQuestions?.[currentQ]}
            questionLabel={`Question ${currentQ + 1}`}
            onClose={() => setShowReportModal(null)}
            onSubmit={({ type, details, option }) => {
              const extra = { source: reviewMode || submittedResult ? 'review' : 'quiz', option, questionId: resolvedQuestions?.[currentQ]?.id }
              if (showReportModal === 'question') reportQuestionError(takingQuiz.id, currentQ, user.id, type, details, extra)
              else reportExplanation(takingQuiz.id, currentQ, user.id, type, details, extra)
            }}
          />
        )}
        {askConfirm !== null && (
          <AskTeacherConfirm
            questionLabel={`Question ${askConfirm + 1}`}
            onClose={() => setAskConfirm(null)}
            onConfirm={() => sendQuestionToTeacher(askConfirm, resolvedQuestions?.[askConfirm] || questions?.[askConfirm])}
          />
        )}
      </div>
    )
  }

  // ===== COURSE DETAIL VIEW =====
  if (activeCourse) {
    const course = getCourseById(activeCourse)
    if (!course) { setActiveCourse(null); return null }

    const cls = classes.find((c) => c.id === course.classId)
    const unlocked = getUnlockedModuleCount(user.id, course.id)
    const activeModule = (() => {
      if (activeModuleId) {
        const idx = course.modules.findIndex((m) => m.id === activeModuleId)
        if (idx >= 0 && idx < unlocked) return course.modules[idx]
      }
      return unlocked > 0 ? course.modules[0] : null
    })()

    const quizSets = activeModule
      ? activeModule.quizSetIds.map((id) => getImportedQuizSet(id)).filter(Boolean)
      : []

    if (showTrialReport) {
      return <TrialReport courseId={course.id} studentId={user.id} studentName={user.name} onBack={() => setShowTrialReport(false)} />
    }

    return (
      <div className="hw-page">
        {false && interruptedNotice && (
          <div className="neon-overlay" onClick={() => setInterruptedNotice(null)}>
            <div className="neon-popup" style={{ maxWidth: 460, padding: '36px 32px' }} onClick={(e) => e.stopPropagation()}>
              <h2 style={{ marginTop: 0 }}>Welcome back</h2>
              <p style={{ fontSize: '1rem', lineHeight: 1.7, marginBottom: 10 }}>
                You left <strong>{interruptedNotice}</strong> and your answers were kept. Carry on from where
                you were — the clock has kept running, so go straight back to it.
              </p>
              <button className="btn" onClick={() => setInterruptedNotice(null)}>Keep going</button>
            </div>
          </div>
        )}
        {sealedNotice && (
          <div className="neon-overlay" onClick={() => setSealedNotice(null)}>
            <div className="neon-popup" style={{ maxWidth: 460, padding: '36px 32px' }} onClick={(e) => e.stopPropagation()}>
              <p className="pixel-heading" style={{ fontSize: '0.9rem', marginBottom: 14 }}>Results sealed</p>
              <p style={{ fontSize: '1rem', lineHeight: 1.7, marginBottom: 10 }}><strong>{sealedNotice}</strong> is finished and locked.</p>
              <p className="text-dim" style={{ fontSize: '0.85rem', lineHeight: 1.7, marginBottom: 24 }}>
                Your teacher releases the results for the whole trial at once. Come back then to see your
                marks, your report and your review.
              </p>
              <button className="btn" onClick={() => setSealedNotice(null)}>Got it</button>
            </div>
          </div>
        )}

        <div className="header">
          <div>
            <div className="hw-course-title-row">
              <h1 className="pixel-title">{course.name}</h1>
              {/* The report itself lives in My Reports, with every other report
                  a student has; this is the way in from the course. */}
              {course.trialTest && course.resultsReleased && (
                <button className="hw-trial-report-btn" onClick={() => setShowTrialReport(true)}>
                  View trial report
                </button>
              )}
            </div>
            {cls && <p style={{ fontSize: '0.8rem', color: 'var(--accent)', marginTop: 2 }}>Class: <strong>{cls.name}</strong></p>}
            {course.trialTest && (
              <p style={{ fontSize: '0.75rem', color: course.resultsReleased ? 'var(--success)' : 'var(--accent)', marginTop: 4 }}>
                {course.resultsReleased
                  ? 'Trial test · results released'
                  : 'Trial test · marks stay sealed until your teacher releases them'}
              </p>
            )}
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <button className="btn-logout" onClick={() => { setActiveCourse(null); setActiveModuleId(null) }}>
              Back to Courses
            </button>
          </div>
        </div>

        {(() => {
          const unlockedCount = getUnlockedModuleCount(user.id, course.id)
          const hwStart = getHomeworkStart(user.id, course.id)
          const weeksSinceStart = hwStart ? Math.floor((Date.now() - new Date(hwStart.startedDate).getTime()) / (7 * 24 * 60 * 60 * 1000)) : 0
          // A trial is sat paper after paper, not a module a week, so NOW points
          // at the first paper still to be done rather than at this week's.
          const firstUnfinished = course.modules.findIndex(
            (m) => (m.quizSetIds || []).some((qid) => !getHomeworkAttempt(qid, user.id))
          )
          const currentWeekIdx = course.trialTest
            ? (firstUnfinished === -1 ? course.modules.length - 1 : firstUnfinished)
            : Math.min(weeksSinceStart, course.modules.length - 1)

          return (
            <>
            <div className="hw-layout">
              <div className="hw-timeline">
                {course.modules.map((m, i) => {
                  const isLocked = i >= unlockedCount
                  const isActive = !isLocked && activeModule && m.id === activeModule.id
                  const isCurrent = i === currentWeekIdx && hwStart
                  const quizCount = m.quizSetIds.length
                  const completedCount = m.quizSetIds.filter(qid => getHomeworkAttempt(qid, user.id)).length
                  const allDone = !isLocked && quizCount > 0 && completedCount === quizCount
                  const pendingCount = !isLocked ? quizCount - completedCount : 0
                  const isOverdue = !course.trialTest && pendingCount > 0 && i < currentWeekIdx
                  const deadline = getModuleDeadline(user.id, course.id, i)
                  const deadlineMs = deadline ? deadline.getTime() - Date.now() : null
                  const deadlineExpired = deadlineMs !== null && deadlineMs <= 0
                  const deadlineDays = deadlineMs !== null && deadlineMs > 0 ? Math.floor(deadlineMs / (1000 * 60 * 60 * 24)) : null
                  const deadlineHours = deadlineMs !== null && deadlineMs > 0 ? Math.floor((deadlineMs % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60)) : null
                  return (
                    <div key={m.id} className={`hw-timeline-arrow-card ${isActive ? 'hw-timeline-arrow-active' : ''} ${allDone ? 'hw-timeline-arrow-done' : ''} ${isCurrent && !isLocked ? 'hw-timeline-arrow-current' : ''} ${isLocked ? 'hw-timeline-arrow-locked' : ''}`} style={{ position: 'relative' }} onClick={() => { if (!isLocked) setActiveModuleId(m.id) }}>
                      {pendingCount > 0 && <span className={isOverdue ? 'hw-badge-overdue' : 'hw-badge-warn'} style={{ position: 'absolute', top: -6, right: -6, zIndex: 2 }}>{isOverdue ? '⏰' : pendingCount}</span>}
                      {isCurrent && !isLocked && <div className="hw-timeline-now-label"><span className="hw-now-text">N<br/>O<br/>W</span><span className="hw-now-arrow">▶</span></div>}
                      <span className="hw-timeline-week-num">{isLocked ? '🔒' : i + 1}</span>
                      <div className="hw-timeline-arrow-body">
                        <div className="hw-timeline-name-row">
                          <span className="hw-timeline-name">{m.name}</span>
                        </div>
                        <span className="hw-timeline-info">
                          {isLocked ? 'Locked' : (quizCount > 0 ? `${completedCount}/${quizCount} assignments done` : '0 assignments')}
                        </span>
                      </div>
                      <div className="hw-timeline-arrow-point" />
                    </div>
                  )
                })}
                {course.modules.length === 0 && (
                  <p className="text-dim" style={{ fontSize: '0.7rem', padding: '12px 0' }}>No modules yet.</p>
                )}
              </div>

              <div className="hw-content">
                {activeModule ? (() => {
                  const activeModIdx = course.modules.findIndex(m => m.id === activeModule.id)
                  const moduleOverdue = activeModIdx >= 0 && activeModIdx < currentWeekIdx
                  const modDeadline = getModuleDeadline(user.id, course.id, activeModIdx)
                  const modDeadlineMs = modDeadline ? modDeadline.getTime() - Date.now() : null
                  const modExpired = modDeadlineMs !== null && modDeadlineMs <= 0
                  const modDays = modDeadlineMs !== null && modDeadlineMs > 0 ? Math.floor(modDeadlineMs / (1000 * 60 * 60 * 24)) : null
                  const modHours = modDeadlineMs !== null && modDeadlineMs > 0 ? Math.floor((modDeadlineMs % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60)) : null
                  return <>
                    <div className="hw-content-header">
                      <h2 className="pixel-heading" style={{ fontSize: '1rem', margin: 0 }}>{activeModule.name}</h2>
                      {modDeadline && (
                        <span className={`hw-content-timer ${modExpired ? 'hw-content-timer-expired' : modDays !== null && modDays <= 1 ? 'hw-content-timer-urgent' : ''}`}>
                          {modExpired ? 'Ended — Marks Tallied' : `${modDays}d ${modHours}h remaining`}
                        </span>
                      )}
                    </div>
                    <p className="hw-section-label">Assignments</p>
                    {!recordReady ? (
                      <p className="hw-cards-loading">Fetching your results…</p>
                    ) : quizSets.length === 0 ? (
                      <p className="text-dim" style={{ fontSize: '0.8rem' }}>No assignments for this module yet.</p>
                    ) : (
                      <div className="hw-quiz-grid">
                        {quizSets.map((s) => {
                          const attempt = getHomeworkAttempt(s.id, user.id)
                          const hasAttempt = !!attempt
                          // In a trial test course a mark stays sealed until the
                          // teacher releases the sitting.
                          const resultsOut = quizResultsVisible(s.id, user.id)
                          // A paper handed back by a teacher shows as in progress too,
                          // so the student can see there is work of theirs waiting in it.
                          const savedProgress = hasAttempt ? null : getHomeworkProgress(s.id, user.id)
                          const hwProgress = savedProgress || null
                          const pct = hasAttempt ? Math.round((attempt.score / attempt.total) * 100) : 0
                          const cardIsTrial = !!course.trialTest
                          let cardGrade = '', cardGradeClass = ''
                          if (hasAttempt && !cardIsTrial) {
                            if (pct === 100) { cardGrade = 'Mastery'; cardGradeClass = 'hw-quiz-status-mastery' }
                            else if (pct >= 80) { cardGrade = 'High Distinction'; cardGradeClass = 'hw-quiz-status-hd' }
                            else if (pct >= 55) { cardGrade = 'Distinction'; cardGradeClass = 'hw-quiz-status-done' }
                            else if (pct >= 40) { cardGrade = 'Satisfactory'; cardGradeClass = 'hw-quiz-status-sat' }
                            else if (pct >= 20) { cardGrade = 'Credit'; cardGradeClass = 'hw-quiz-status-credit' }
                            else { cardGrade = 'Needs Review'; cardGradeClass = 'hw-quiz-status-needs-work' }
                          }
                          const hwProgressPct = hwProgress ? Math.round(((hwProgress.answers || []).filter((a, ai) => {
                            const qt = s.questions[ai]?.type || 'multiple-choice'
                            if (qt === 'writing') return typeof a === 'string' && a.trim().length > 0
                            if (Array.isArray(a)) return a.some(v => v !== -1 && v !== '')
                            return a !== -1 && a !== null && a !== undefined
                          }).length / s.questions.length) * 100) : 0
                          return (
                            <div
                              key={s.id}
                              className={`hw-quiz-card${hasAttempt && pct === 100 ? ' hw-quiz-card-mastery' : ''}${hwProgress ? ' hw-quiz-card-inprogress' : ''}${highlightQuizId === s.id ? ' hw-quiz-card-highlight' : ''}`}
                              style={{ position: 'relative' }}
                              onClick={() => { setHighlightQuizId(null); handleQuizCardClick(s, hasAttempt) }}
                            >
                              {!hasAttempt && !hwProgress && <span className={moduleOverdue ? 'hw-badge-overdue' : 'hw-badge-warn'} style={{ position: 'absolute', top: -6, left: -6, right: 'auto' }}>{moduleOverdue ? '⏰' : '!'}</span>}
                              {hwProgress && <span className="hw-badge-progress" style={{ position: 'absolute', top: -6, left: -6, right: 'auto' }}>▶</span>}
                              <div className="hw-quiz-paper" />
                              <div className="hw-quiz-title-row">
                                <span className="hw-quiz-title">{s.friendlyTitle}</span>
                                <span className="hw-quiz-icon">{hwProgress ? '📝' : '📝'}</span>
                              </div>
                              <div className="hw-quiz-meta">{s.questions.length} questions</div>
                              {hasAttempt && !resultsOut ? (
                                <div className="hw-quiz-status hw-quiz-status-sealed">Submitted — awaiting results</div>
                              ) : hasAttempt ? (
                                <div className={`hw-quiz-status ${cardGradeClass || 'hw-quiz-status-done'}`}>
                                  {attempt.score}/{attempt.total} ({pct}%){cardGrade ? ` — ${cardGrade}` : ''}
                                </div>
                              ) : hwProgress ? (
                                <div className="hw-quiz-status hw-quiz-status-inprogress">
                                  In Progress — {hwProgressPct}% answered
                                </div>
                              ) : (
                                <div className="hw-quiz-status hw-quiz-status-new">Not Started</div>
                              )}
                              {hasAttempt && (
                                <button className="hw-reset-lock" onClick={e => { e.stopPropagation(); setResetModal(s.id); setResetPw(''); setResetError(false) }} title="Reset quiz">&#128274;</button>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    )}

                    {(() => {
                      // Revision waits on the results. While a trial is sealed a
                      // student knows nothing about how they did, and a revision
                      // made of their wrong questions would tell them — as well
                      // as putting a shorter copy of the paper beside the one
                      // they are still meant to be sitting.
                      const revQuizzes = activeModule.quizSetIds
                        .map(id => getImportedQuizSet(id))
                        .filter(Boolean)
                        .filter(s => quizResultsVisible(s.id, user.id))
                      if (revQuizzes.length === 0) return null
                      const hasAnyUnlocked = revQuizzes.some(s => getHomeworkAttempt(s.id, user.id))
                      if (!hasAnyUnlocked) return null
                      return (
                        <>
                          <div className="hw-revision-sep" />
                          <p className="hw-section-label" style={{ marginTop: 16 }}>Revision</p>
                          <div className="hw-quiz-grid">
                            {revQuizzes.map(s => {
                              const attempt = getHomeworkAttempt(s.id, user.id)
                              const isUnlocked = !!attempt
                              if (!isUnlocked) return null
                              const redo = getLatestHomeworkRedo(s.id, user.id)
                              const toRevise = wrongQuestionIndices(s).length
                              return (
                                <div
                                  key={`rev-${s.id}`}
                                  className={`hw-quiz-card hw-quiz-card-redo${toRevise === 0 ? ' hw-quiz-card-empty' : ''}`}
                                  onClick={() => handleRedoClick(s)}
                                >
                                  <div className="hw-quiz-title-row">
                                    <span className="hw-quiz-title">{s.friendlyTitle}</span>
                                    <span className="hw-rev-check">
                                      {redo ? <svg width="18" height="18" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="11" fill="#4caf50"/><path d="M7 12.5l3 3 7-7" stroke="#fff" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
                                        : <svg width="18" height="18" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="11" stroke="currentColor" strokeWidth="2" opacity="0.35"/></svg>}
                                    </span>
                                  </div>
                                  <div className="hw-quiz-meta">
                                    {toRevise === 0
                                      ? 'All correct — nothing to revise'
                                      : `${toRevise} ${toRevise === 1 ? 'question' : 'questions'} to revise`}
                                  </div>
                                </div>
                              )
                            })}
                          </div>
                        </>
                      )
                    })()}

                  </>
                })() : (
                  <p className="text-dim">No modules in this course.</p>
                )}
              </div>
            </div>
            </>
          )
        })()}
      </div>
    )
  }

  // ===== COURSE CARDS VIEW =====
  return (
    <div className="hw-page">
      <div className="header">
        <h1 className="pixel-title">My Courses</h1>
        <button className="btn-logout" onClick={onBack}>Back</button>
      </div>


      {courses.length === 0 ? (
        <div className="card">
          <p className="text-dim">No courses assigned yet. Check back later!</p>
        </div>
      ) : (
        courseGroups.map((group) => (
        <div key={group.classId} className="hw-class-group">
          <p className="hw-class-group-title">{group.className}</p>
        <div className="hw-course-grid">
          {group.courses.map((c) => {
            const classImg = classes.find(cl => cl.id === c.classId)?.image
            const hwStart = getHomeworkStart(user.id, c.id)
            let coursePending = 0, courseOverdue = 0
            const unlockedN = hwStart ? getUnlockedModuleCount(user.id, c.id) : 0
            if (hwStart && unlockedN > 0) {
              const days = Math.floor((Date.now() - new Date(hwStart.startedDate).getTime()) / (1000 * 60 * 60 * 24))
              const curWeek = Math.floor(days / 7)
              ;(c.modules || []).forEach((m, mi) => {
                if (mi >= unlockedN) return
                const incomplete = (m.quizSetIds || []).filter(qid => !getHomeworkAttempt(qid, user.id)).length
                if (incomplete > 0) { if (mi < curWeek) courseOverdue += incomplete; else coursePending += incomplete }
              })
            }
            const hasBadge = courseOverdue > 0 || coursePending > 0
            return (
              <div key={c.id} style={{ position: 'relative' }}>
                {/* Top left: the term chip has the right corner, and the two
                    were sitting on top of each other. */}
                {hasBadge && <span className={courseOverdue > 0 ? 'hw-badge-overdue' : 'hw-badge-warn'} style={{ position: 'absolute', top: -6, left: -6, right: 'auto', zIndex: 2 }}>{courseOverdue > 0 ? '⏰' : coursePending}</span>}
                <div className="hw-course-card" onClick={() => {
                  const started = getHomeworkStart(user.id, c.id)
                  if (started) { setActiveCourse(c.id); setActiveModuleId(null) }
                  else setShowStartPopup(c.id)
                }}>
                  <div className="hw-course-img" style={classImg ? { backgroundImage: `url(${classImg})` } : {}}>
                    {!classImg && <span className="hw-course-img-placeholder">📚</span>}
                  </div>
                  {c.term && <div className="hw-course-term-badge">{c.term}</div>}
                  <div className="hw-course-shine" />
                </div>
                <div className="hw-course-name" title={c.name}>{c.name}</div>
              </div>
            )
          })}
        </div>
        </div>
        ))
      )}

      {showStartPopup && (
        <div className="neon-overlay">
          <div className="neon-popup" style={{ maxWidth: 520, padding: '40px 36px' }}>
            <p className="pixel-heading" style={{ fontSize: '0.9rem', color: 'var(--accent)', marginBottom: 20 }}>
              {(() => { const c = getCourseById(showStartPopup); return c ? c.name : 'Course' })()}
            </p>
            <p style={{ fontFamily: 'var(--font-body)', fontSize: '1rem', color: 'var(--text)', marginBottom: 12, lineHeight: 1.6 }}>
              Have you had your first class yet?
            </p>
            <p style={{ fontFamily: 'var(--font-body)', fontSize: '0.9rem', color: 'var(--danger)', marginBottom: 28, lineHeight: 1.6, textDecoration: 'underline', textUnderlineOffset: '4px' }}>
              Do NOT open this until you have finished your first lesson.
            </p>
            <div className="neon-popup-actions" style={{ gap: 12 }}>
              <button className="btn" style={{ padding: '14px 40px', fontSize: '0.7rem' }}
                onClick={() => {
                  startHomeworkCourse(user.id, showStartPopup)
                  setActiveCourse(showStartPopup)
                  setActiveModuleId(null)
                  setShowStartPopup(null)
                }}
              >Yes, I have</button>
              <button className="btn btn-outline" style={{ padding: '14px 40px', fontSize: '0.7rem' }}
                onClick={() => setShowStartPopup(null)}
              >Not yet</button>
            </div>
          </div>
        </div>
      )}

      {rewritePanel}

      {resetModal && (
        <div className="neon-overlay" onClick={() => setResetModal(null)}>
          <div className="neon-popup" style={{ maxWidth: 400, padding: '36px 32px' }} onClick={e => e.stopPropagation()}>
            <p style={{ fontSize: '1.1rem', fontWeight: 700, color: 'var(--text)', marginBottom: 8 }}>Reset Quiz</p>
            <p style={{ fontSize: '0.85rem', color: 'var(--text-dim)', marginBottom: 20, lineHeight: 1.5 }}>Enter the admin password to reset this quiz. The student's attempt will be permanently deleted.</p>
            <input
              type="password"
              className="input"
              value={resetPw}
              onChange={e => { setResetPw(e.target.value); setResetError(false) }}
              placeholder="Admin password"
              autoFocus
              style={{ width: '100%', marginBottom: resetError ? 8 : 20, boxSizing: 'border-box' }}
              onKeyDown={e => {
                if (e.key === 'Enter') {
                  if (resetPw === atob('MjQzYXZhbnQxNjA2')) {
                    resetQuizForStudent(resetModal, user.id)
                    setResetModal(null)
                  } else {
                    setResetError(true)
                  }
                }
              }}
            />
            {resetError && <p style={{ fontSize: '0.8rem', color: 'var(--danger)', marginBottom: 12 }}>Incorrect password</p>}
            <div className="neon-popup-actions">
              <button className="btn" style={{ background: '#4caf50', color: '#fff' }} onClick={() => {
                if (resetPw === atob('MjQzYXZhbnQxNjA2')) {
                  resetQuizForStudent(resetModal, user.id)
                  setResetModal(null)
                } else {
                  setResetError(true)
                }
              }}>Reset</button>
              <button className="btn btn-outline" onClick={() => setResetModal(null)}>Cancel</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

export default HomeworkDashboard
