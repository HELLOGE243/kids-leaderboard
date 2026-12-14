/**
 * How a short written answer gets its mark.
 *
 * Pure. No Firestore, no network, no clock - every decision about what happens
 * to one short answer is made here and checked in scripts/test-short-answer.mjs.
 *
 * WHAT THIS REPLACED, AND WHY
 *
 * A short answer was marked by a model at the moment the paper was handed in,
 * against the answer the teacher had written for it, and that was the end of
 * it. Two ways that went wrong, both silent:
 *
 * A question with no model answer was still sent to be marked. The reference
 * answer in the prompt was simply blank, so the model was asked to compare a
 * child's answer against nothing and award marks out of it. It did - there is
 * always a number - and nobody could tell afterwards which marks had been
 * awarded against a real standard and which against an empty string.
 *
 * A question the model could not mark - a timeout, a refusal, a reply that
 * would not parse, or an answer it simply left out of its reply - was filed
 * as nought with "waiting to be marked by a teacher" shown to the student.
 * Nothing was waiting. No screen anywhere listed it, so it sat at nought for
 * good.
 *
 * So: a missing model answer is written first, once per question and shared,
 * and anything that still cannot be marked is queued for a teacher the way an
 * unmarked piece of writing is. The three outcomes are named below and every
 * one of them is somebody's job rather than a number nobody chose.
 */

/** A short answer is worth one mark unless the teacher said otherwise. */
export function marksFor(question) {
  const n = Number(question?.marks)
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 1
}

/** Whether a question is a short written answer. */
export function isShortAnswer(type) {
  return (type || 'multiple-choice') === 'free-response'
}

/** Whether the student put anything down. */
export function hasWriting(answer) {
  return !!String(answer?.text || '').trim()
}

/**
 * A score held inside what the question is worth.
 *
 * Both ends matter. A model asked for a mark out of two has returned five,
 * and a negative would subtract from the rest of the paper.
 */
export function clampScore(score, marks) {
  const n = Number(score)
  if (!Number.isFinite(n)) return 0
  return Math.max(0, Math.min(Math.round(n), Math.max(1, Math.round(Number(marks) || 1))))
}

/**
 * Which short answers on a paper need what.
 *
 * `toMark` are the ones to put to the model. `needModel` is the subset whose
 * question has no teacher-written answer to mark against, so one has to be
 * written before they can be marked at all. `blank` are the ones nobody wrote
 * anything for, which are not marked, not queued and not counted against
 * anyone - these papers often offer a choice and expect one answer.
 *
 * @param {object[]} questions the paper
 * @param {object[]} answers what was written, by question index
 * @param {Record<number, string>} [modelAnswers] model answers already known
 *   for this paper, by index - a teacher's, or one written earlier and shared
 * @returns {{toMark: number[], needModel: number[], blank: number[]}}
 */
export function markingPlan(questions, answers, modelAnswers = {}) {
  const toMark = []
  const needModel = []
  const blank = []
  const list = Array.isArray(questions) ? questions : []

  list.forEach((q, i) => {
    if (!isShortAnswer(q?.type)) return
    const answer = (answers || [])[i]
    if (!hasWriting(answer)) { blank.push(i); return }
    toMark.push(i)
    const model = String(modelAnswers[i] ?? q?.modelAnswer ?? '').trim()
    if (!model) needModel.push(i)
  })

  return { toMark, needModel, blank }
}

/**
 * What one answer becomes once the model has replied.
 *
 * Three outcomes, and the third is the one that did not exist before:
 *
 *   'blank'  - nothing written. No mark, no queue, nothing owed.
 *   'marked' - a score and a comment, against a model answer that existed.
 *   'queued' - the model could not mark it. Nought for now, and on a
 *              teacher's list. `needsMarking` is what puts it there.
 *
 * A mark awarded against a model answer the AI wrote itself is still 'marked',
 * but it carries `modelBy: 'ai'` so the student is told whose standard they
 * were measured against and a teacher can see which to check first.
 *
 * @param {object} question
 * @param {object} answer what the student wrote, as {text}
 * @param {{score: number, comment: string}|null} given the model's reply for
 *   this question, or null if it did not come back
 * @param {{by: 'teacher'|'ai'}|null} [model] where the model answer came from
 * @returns {object} the answer as it should be filed
 */
export function settleAnswer(question, answer, given, model = null) {
  const text = String(answer?.text || '')
  if (!text.trim()) return { text }

  if (!given || !Number.isFinite(Number(given.score))) {
    // Nought and flagged. The nought is honest - nothing has been marked - and
    // `needsMarking` is the difference between "scored nothing" and "nobody has
    // looked at it yet", which is the distinction the old code could not make.
    return { text, score: 0, needsMarking: true }
  }

  const filed = {
    text,
    score: clampScore(given.score, marksFor(question)),
    comment: String(given.comment || ''),
  }
  if (model?.by === 'ai') filed.modelBy = 'ai'
  return filed
}

/**
 * The state of one short answer, for a screen to draw.
 *
 * A teacher's mark beats the model's, always and everywhere. That is the whole
 * reason a teacher's mark is kept apart from the answer instead of written over
 * it: the model's number stays visible as what it was, and the teacher's is
 * what counts.
 *
 * @param {object} question
 * @param {object} answer
 * @param {object|null} [teacherMark] from the teacher's marking, if any
 * @returns {{state: string, score: number, marks: number, comment: string,
 *   by: string}}
 */
export function statusOf(question, answer, teacherMark = null) {
  const marks = marksFor(question)
  if (!hasWriting(answer)) {
    return { state: 'blank', score: 0, marks, comment: '', by: 'nobody' }
  }
  if (teacherMark && Number.isFinite(Number(teacherMark.score))) {
    return {
      state: 'marked',
      score: clampScore(teacherMark.score, marks),
      marks,
      comment: String(teacherMark.comment || ''),
      by: 'teacher',
    }
  }
  if (answer?.needsMarking) {
    return { state: 'queued', score: 0, marks, comment: '', by: 'nobody' }
  }
  if (Number.isFinite(Number(answer?.score))) {
    return {
      state: 'marked',
      score: clampScore(answer.score, marks),
      marks,
      comment: String(answer.comment || ''),
      by: answer.modelBy === 'ai' ? 'ai-model-answer' : 'ai',
    }
  }
  // Written, never marked, never flagged. An answer filed before any of this
  // existed. Treated as queued rather than as nought, because a teacher
  // looking at it is the right outcome and nought is not.
  return { state: 'queued', score: 0, marks, comment: '', by: 'nobody' }
}

/** What one short answer contributes to the paper's score. */
export function scoreOf(question, answer, teacherMark = null) {
  return statusOf(question, answer, teacherMark).score
}

/**
 * How many short answers on a paper are waiting on a teacher.
 *
 * Mirrors countWritingPending, and is reported the same way, so "this paper
 * has marking outstanding" means the same thing whichever kind it is.
 */
export function countPending(questions, answers, teacherMarkFor) {
  const list = Array.isArray(questions) ? questions : []
  let n = 0
  list.forEach((q, i) => {
    if (!isShortAnswer(q?.type)) return
    const mark = typeof teacherMarkFor === 'function' ? teacherMarkFor(i) : null
    if (statusOf(q, (answers || [])[i], mark).state === 'queued') n += 1
  })
  return n
}
