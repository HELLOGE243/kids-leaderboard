/*
 * What a write to a student's record took away from it.
 *
 * Pure. No Firestore, no clock, no network - it takes the document before a
 * write and the document after, and returns either null, meaning nothing was
 * lost, or a description of what went.
 *
 * WHY THIS EXISTS AT ALL, GIVEN src/data/writeGuard.js
 *
 * writeGuard runs in the browser, which means it protects the write paths that
 * go through it, in the tabs that have loaded the version of the app containing
 * it. Five students' records have been damaged since 22 Nov, and every single
 * one was found because a child or a parent noticed something missing - days
 * later in every case, and in three cases after the backup window had already
 * closed over the last good copy.
 *
 * This runs on the server, after the fact, on EVERY write to studentData
 * whatever made it: a tab on an old bundle, a path nobody has audited yet, a
 * cloud function, a console edit, a script. It cannot prevent anything. That is
 * the point - it is the layer that assumes the preventing layer has a hole in it
 * that nobody has found yet, which has been true every time so far.
 *
 * It does two things a guard cannot:
 *
 *   - it SAYS SO, immediately, instead of waiting for a child to notice;
 *   - it keeps the document as it stood before the write, so recovery stops
 *     depending on point-in-time recovery and its seven days. Three of the five
 *     records are unrecoverable today for exactly that reason.
 *
 * The honest limit: a record big enough to overflow into `parts` is only
 * captured here as its parent document, because that is all a Firestore trigger
 * is given. The overflow chunks are not in the snapshot and cannot be.
 */

/** The arrays holding work a student cannot get back by doing it again. */
const WORK_KEYS = ['homeworkAttempts', 'homeworkRedos', 'quizAttempts', 'scores',
  'dojoCards', 'vocabBank', 'questionReports', 'homeworkStarts', 'purchases']

/** Keys the storage layer owns. None of them hold anything a student did. */
const isBookkeeping = (key) => key.startsWith('_')

function isEmpty(value) {
  if (value === null || value === undefined) return true
  if (Array.isArray(value)) return value.length === 0
  if (typeof value === 'object') return Object.keys(value).length === 0
  return false
}

/** How many things a value holds, for comparing one version against another. */
function size(value) {
  if (Array.isArray(value)) return value.length
  if (value && typeof value === 'object') return Object.keys(value).length
  return value === null || value === undefined ? 0 : 1
}

/**
 * What this write took away, or null if it took nothing.
 *
 * Two kinds of loss are reported, and they are deliberately different
 * questions. A key that disappeared is reported whatever it held, because
 * nothing in this app removes a top-level key from a record - so its absence
 * means the write was built without knowing the key existed. A key that merely
 * got smaller is reported too, because that is what the damage actually looked
 * like in the one case we could measure to the minute: 44 homework attempts
 * became 0, 189 dojo cards became 0, and not one of them went missing as a key.
 *
 * Shrinkage is reported rather than refused, so a teacher legitimately clearing
 * a paper shows up here as a line in a log and nothing more. That is the right
 * trade for a watcher: a false positive costs a glance, and a false negative
 * costs a term of work.
 *
 * @param {object|null} before  the document as it stood, or null if it is new
 * @param {object|null} after   the document as written, or null if deleted
 * @returns {{severity:string, lostKeys:string[], shrunk:Array, summary:string}|null}
 */
function describeLoss(before, after) {
  // A record that did not exist cannot have lost anything.
  if (!before || typeof before !== 'object') return null
  // A deletion is its own event, and the loudest one there is.
  if (!after || typeof after !== 'object') {
    const held = Object.keys(before).filter((k) => !isBookkeeping(k) && !isEmpty(before[k]))
    if (!held.length) return null
    return {
      severity: 'deleted',
      lostKeys: held,
      shrunk: [],
      summary: `the whole document was deleted, and it held ${held.length} key(s) with something in them: ${held.join(', ')}`,
    }
  }

  const lostKeys = Object.keys(before).filter((k) => (
    !isBookkeeping(k) && !(k in after) && !isEmpty(before[k])
  ))

  const shrunk = []
  for (const key of Object.keys(before)) {
    if (isBookkeeping(key) || !(key in after)) continue
    const had = size(before[key])
    const has = size(after[key])
    if (had > has) shrunk.push({ key, from: had, to: has, lost: had - has })
  }

  if (!lostKeys.length && !shrunk.length) return null

  // Work shrinking is the thing that has actually cost children their records,
  // so it decides how loudly this is said rather than being averaged in.
  const workLost = shrunk.filter((s) => WORK_KEYS.includes(s.key))
  const totalWorkLost = workLost.reduce((n, s) => n + s.lost, 0)
  const severity = (lostKeys.length || totalWorkLost >= 5) ? 'damage'
    : totalWorkLost > 0 ? 'suspicious'
      : 'shrunk'

  const parts = []
  if (lostKeys.length) parts.push(`${lostKeys.length} key(s) deleted (${lostKeys.join(', ')})`)
  for (const s of shrunk) parts.push(`${s.key} ${s.from} -> ${s.to}`)

  return { severity, lostKeys, shrunk, summary: parts.join('; ') }
}

module.exports = { describeLoss, WORK_KEYS }
