import { useEffect, useMemo, useState } from 'react'
import {
  getQuizSetsWithShortAnswers, getShortAnswerSubmissions, saveShortAnswerMark,
  clearShortAnswerMark, getSharedModelAnswers, onDataChange,
} from '../data/store.js'
import { RichText } from '../components/RichTextEditor.jsx'

/**
 * Marking the short written answers a model could not mark.
 *
 * WHY THIS SCREEN EXISTS
 *
 * A short answer is marked by a model the moment the paper is handed in. When
 * that failed - a timeout, a refusal, a question it left out because the
 * passage was not in front of it - the answer was filed as nought and the
 * student was shown "waiting to be marked by a teacher". Nothing was waiting.
 * No screen anywhere listed it, so it sat at nought for good. This is the
 * list, and it is deliberately built the same way the writing queue is: papers
 * first, then the work on one paper, newest submission first.
 *
 * It is a separate screen from Writing Review rather than a tab inside it
 * because the two are marked differently - writing against a five-part rubric
 * with annotations on the piece, a short answer out of one or two marks - and
 * folding a one-box mark into that screen would mean its whole annotation
 * apparatus loading for a question that has nothing to annotate.
 *
 * WHAT A TEACHER SEES THAT THE STUDENT DOES NOT
 *
 * The model's own mark and comment, where it managed one, beside the answer.
 * A teacher overruling a mark should be able to see what they are overruling.
 * And where the model answer was written by the assistant rather than by a
 * teacher, it is labelled as such - that is the one most worth checking,
 * because every student on that paper was marked against it.
 *
 * @param {object} props
 * @param {string} props.orgId
 * @param {string} props.teacherId
 * @param {string[]|null} [props.groupIds] the groups this teacher holds
 * @param {() => void} props.onBack
 */
function ShortAnswerReview({ orgId, teacherId, groupIds = null, onBack }) {
  const [refresh, setRefresh] = useState(0)
  const [selectedSet, setSelectedSet] = useState(null)
  const [pendingOnly, setPendingOnly] = useState(true)
  // Keyed by the paper they belong to, so switching papers never shows the
  // previous one's answers and nothing has to be cleared on the way - clearing
  // it in the effect body is a render cascade, and for one frame it would show
  // the old paper's model answers against the new paper's questions.
  const [models, setModels] = useState({ setId: null, map: {} })
  const [draft, setDraft] = useState({})      // key -> {score, comment}
  const [saved, setSaved] = useState({})

  useEffect(() => onDataChange(() => setRefresh((r) => r + 1)), [])

  // Joined into a string, because the parent hands down a fresh array on every
  // render and every list here would otherwise be rebuilt on every keystroke.
  const groupKey = groupIds ? groupIds.join(',') : null
  const scope = useMemo(
    () => ({ groupIds: groupKey === null ? null : groupKey.split(',').filter(Boolean) }),
    [groupKey])

  // `refresh` is not read inside either of these and is not a stale dependency
  // either: both read the mutable store, so saving a mark changes what they
  // return without changing any argument. Bumping it is how this screen is
  // told to look again - the same way the writing queue next door works.
  const sets = useMemo(
    // eslint-disable-next-line react-hooks/exhaustive-deps
    () => getQuizSetsWithShortAnswers(orgId, scope), [orgId, scope, refresh])
  const subs = useMemo(
    () => (selectedSet
      ? getShortAnswerSubmissions(selectedSet, orgId, { ...scope, pendingOnly })
      : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selectedSet, orgId, scope, pendingOnly, refresh])

  // The model answers the assistant wrote for this paper, so a teacher marking
  // against one can see it and tell that it was not theirs.
  useEffect(() => {
    let alive = true
    if (!selectedSet) return undefined
    getSharedModelAnswers(selectedSet, questionsOf(subs))
      .then((got) => { if (alive) setModels({ setId: selectedSet, map: got || {} }) })
      .catch(() => { if (alive) setModels({ setId: selectedSet, map: {} }) })
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedSet, refresh])

  const modelAnswers = models.setId === selectedSet ? models.map : {}

  const keyOf = (sub) => `${sub.attemptId}:${sub.questionIndex}`

  function save(sub) {
    const k = keyOf(sub)
    const d = draft[k] || {}
    if (d.score === undefined || d.score === '') return
    saveShortAnswerMark({
      attemptId: sub.attemptId,
      questionIndex: sub.questionIndex,
      studentId: sub.studentId,
      quizSetId: sub.quizSetId,
      teacherId,
      orgId,
      score: d.score,
      comment: d.comment || '',
      marks: sub.marks,
    })
    setSaved((prev) => ({ ...prev, [k]: true }))
    setRefresh((r) => r + 1)
    setTimeout(() => setSaved((prev) => ({ ...prev, [k]: false })), 2000)
  }

  const totalPending = sets.reduce((n, s) => n + s.pendingCount, 0)

  if (!selectedSet) {
    return (
      <div className="sa-page">
        <header className="sa-top">
          <button className="btn btn-outline" onClick={onBack}>&larr; Back</button>
          <div className="sa-top-mid">
            <h2 className="sa-title">Short answers</h2>
            <span className="sa-sub">
              {totalPending > 0
                ? `${totalPending} answer${totalPending === 1 ? '' : 's'} the marking assistant could not mark`
                : 'Nothing is waiting to be marked'}
            </span>
          </div>
        </header>

        {!sets.length ? (
          <p className="sa-empty">
            No paper here has a short written answer on it yet.
          </p>
        ) : (
          <div className="sa-sets">
            {sets.map((s) => (
              <button
                key={s.id}
                className={`sa-set${s.pendingCount ? ' has-pending' : ''}`}
                onClick={() => setSelectedSet(s.id)}
              >
                <span className="sa-set-main">
                  <span className="sa-set-title">{s.title}</span>
                  <span className="sa-set-where">
                    {[s.className, s.courseName, s.moduleName].filter(Boolean).join(' · ')}
                  </span>
                  {s.aiModelCount > 0 && (
                    <span className="sa-set-note">
                      {s.aiModelCount} marked against an answer the assistant wrote
                    </span>
                  )}
                </span>
                <span className="sa-set-counts">
                  {s.pendingCount > 0 && <span className="sa-badge">{s.pendingCount} to mark</span>}
                  <span className="sa-set-total">{s.submissionCount} answered</span>
                </span>
              </button>
            ))}
          </div>
        )}
      </div>
    )
  }

  const set = sets.find((s) => s.id === selectedSet)

  return (
    <div className="sa-page">
      <header className="sa-top">
        <button className="btn btn-outline" onClick={() => setSelectedSet(null)}>&larr; All papers</button>
        <div className="sa-top-mid">
          <h2 className="sa-title">{set?.title || 'Short answers'}</h2>
          <span className="sa-sub">
            {set ? `${set.pendingCount} to mark of ${set.submissionCount} answered` : ''}
          </span>
        </div>
        <label className="sa-filter">
          <input
            type="checkbox"
            checked={pendingOnly}
            onChange={(e) => setPendingOnly(e.target.checked)}
          />
          <span>Only what is waiting</span>
        </label>
      </header>

      {!subs.length ? (
        <p className="sa-empty">
          {pendingOnly
            ? 'Nothing on this paper is waiting to be marked.'
            : 'Nobody has written a short answer on this paper yet.'}
        </p>
      ) : (
        <div className="sa-list">
          {subs.map((sub) => {
            const k = keyOf(sub)
            const d = draft[k] || {}
            const score = d.score !== undefined ? d.score
              : (sub.status === 'marked' && sub.markedBy === 'teacher' ? String(sub.score) : '')
            const comment = d.comment !== undefined ? d.comment
              : (sub.markedBy === 'teacher' ? sub.comment : '')
            const teacherModel = String(sub.question?.modelAnswer || '').trim()
            const aiModel = !teacherModel ? modelAnswers[sub.questionIndex] : ''
            return (
              <article key={k} className={`sa-item${sub.status === 'queued' ? ' is-pending' : ''}`}>
                <header className="sa-item-top">
                  <span className="sa-who">{sub.studentName}</span>
                  <span className="sa-qn">Question {sub.questionIndex + 1}</span>
                  <span className="sa-worth">out of {sub.marks}</span>
                  {sub.status === 'queued'
                    ? <span className="sa-state sa-state-wait">waiting</span>
                    : <span className="sa-state sa-state-done">
                        {sub.score}/{sub.marks} &middot; {sub.markedBy === 'teacher' ? 'you' : 'assistant'}
                      </span>}
                </header>

                <div className="sa-q"><RichText html={sub.question?.text || ''} /></div>

                <div className="sa-block">
                  <div className="sa-label">What they wrote</div>
                  <div className="sa-answer">{sub.answer}</div>
                </div>

                {/* What the model made of it, where it managed anything. A
                    teacher overruling a mark should see what they overrule. */}
                {sub.aiScore !== null && sub.markedBy !== 'teacher' && (
                  <div className="sa-block sa-ai">
                    <div className="sa-label">The assistant gave {sub.aiScore} of {sub.marks}</div>
                    {sub.aiComment && <div className="sa-ai-comment">{sub.aiComment}</div>}
                  </div>
                )}

                <div className="sa-block">
                  <div className="sa-label">
                    What it was looking for
                    {!teacherModel && aiModel && (
                      <span className="sa-warn"> &mdash; written by the assistant, not by you</span>
                    )}
                    {!teacherModel && !aiModel && (
                      <span className="sa-warn"> &mdash; nobody has written one</span>
                    )}
                  </div>
                  {teacherModel
                    ? <div className="sa-model"><RichText html={teacherModel} /></div>
                    : aiModel
                      ? <div className="sa-model sa-model-ai">{aiModel}</div>
                      : <p className="sa-model sa-model-none">
                          There is no model answer for this question, and the assistant
                          could not write one &mdash; usually because the question refers
                          to a passage or a picture it cannot see. Mark it yourself, and
                          consider adding a model answer to the question so the next
                          sitting marks itself.
                        </p>}
                </div>

                <div className="sa-mark">
                  <label className="sa-score-field">
                    <span>Mark</span>
                    <input
                      className="td2-input sa-score"
                      type="number"
                      min="0"
                      max={sub.marks}
                      value={score}
                      onChange={(e) => setDraft((prev) => ({
                        ...prev, [k]: { ...d, score: e.target.value },
                      }))}
                    />
                    <span className="sa-of">of {sub.marks}</span>
                  </label>
                  <input
                    className="td2-input sa-comment"
                    value={comment}
                    placeholder="A sentence to the student (optional)"
                    onChange={(e) => setDraft((prev) => ({
                      ...prev, [k]: { ...d, comment: e.target.value },
                    }))}
                  />
                  <button
                    className="td2-btn"
                    disabled={score === '' || score === undefined}
                    onClick={() => save(sub)}
                  >{saved[k] ? 'Saved ✓' : sub.markedBy === 'teacher' ? 'Change the mark' : 'Save the mark'}</button>
                  {sub.markedBy === 'teacher' && (
                    <button
                      className="td2-btn-ghost td2-btn-sm"
                      onClick={() => {
                        clearShortAnswerMark(sub.attemptId, sub.questionIndex, sub.studentId)
                        setDraft((prev) => ({ ...prev, [k]: {} }))
                        setRefresh((r) => r + 1)
                      }}
                    >Undo</button>
                  )}
                </div>
              </article>
            )
          })}
        </div>
      )}
    </div>
  )
}

/** The questions behind a list of submissions, in index order, for the cache. */
function questionsOf(subs) {
  const out = []
  for (const s of subs || []) out[s.questionIndex] = s.question
  return out
}

export default ShortAnswerReview
