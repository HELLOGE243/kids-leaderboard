import { initializeApp } from 'firebase/app'
import { getFirestore, doc, setDoc, getDoc, onSnapshot, collection, getDocs, deleteDoc, runTransaction, updateDoc, arrayUnion, deleteField, writeBatch, FieldPath } from 'firebase/firestore'
import { getAuth } from 'firebase/auth'
import { wouldDestroyWork, uncheckedWriteRefusal, mergePartialOverStored, writePlan } from './writeGuard.js'

const firebaseConfig = {
  apiKey: "AIzaSyB4plF1oMkqzR2pW40Ecw094u-6ftbYuJI",
  authDomain: "cleverspacev2.firebaseapp.com",
  projectId: "cleverspacev2",
  storageBucket: "cleverspacev2.firebasestorage.app",
  messagingSenderId: "99357995338",
  appId: "1:99357995338:web:81bca894b1594fa63b51b3",
  measurementId: "G-DEBD9NZ0ED"
}

export const app = initializeApp(firebaseConfig)
const db = getFirestore(app)

const CHUNKS = ['core', 'content', 'activity', 'shop', 'extras']
// Quiz sets are one document each in QUIZ_SETS_COLLECTION. The old
// appData/imports-0..3 buckets are no longer read or written: the one-off
// migration from them is complete, and treating an empty collection as
// "not yet migrated" resurrected deleted quizzes from that stale backup.
const QUIZ_SETS_COLLECTION = 'quizSets'
const UNASSIGNED_DOC = 'unassigned'

const CHUNK_KEYS = {
  // Nothing may be added to this list without checking the index-entry count on
  // appData/core first. A new key here would not fail at the key: it would fail
  // every write of the shared record.
  //
  // That is not hypothetical. On 30 November this document sat at 103% of
  // Firestore's ceiling of 40,000 index entries, and a PATCH adding one single
  // field to it was refused outright with "too many index entries for entity
  // /appData/core" - so no new student and no new class could be created at
  // all. 80% of the entries were one key: a dailyGames map per child per day,
  // which grew every day and never shrank. That history now lives in each
  // student's own record and the roster keeps today only, which is what
  // getDailyGameStats needs and nothing more. 41,300 entries became 9,190.
  core: ['organisations', 'teachers', 'students', 'classes', '_savedAt', 'notificationPrefs', 'smsLog', 'leaderboardSnapshots'],
  content: ['topics', 'tagLibrary', 'classGroups', 'policies', 'quizzes', 'quizAttempts', 'courses', 'quizFolders', 'writingMarks', 'shortAnswerMarks', 'questionReports', 'explanationReports', 'newsfeedPosts', 'libraryNews', 'libraryBook', 'dailyReadings'],
  activity: ['scores', 'testEvents', 'eventTemplates', 'homeworkAttempts', 'homeworkStarts', 'homeworkRedos', 'homeworkProgress', 'dailyTrivia', 'dailyPuzzles', 'triviaOutcomes'],
  shop: ['shopItems', 'shopCategories', 'purchases', 'avatarPool', 'shopPools', 'lootChestPool', 'voucherConfig'],
  extras: ['battlegroundsData', 'dojoCards', 'dojoTraining', 'dojoClones', 'dojoKills', 'dojoCustomReview', 'vocabBank', 'wordleSolvers', 'arenaGhosts'],
}

let _cache = null
let _ready = false
let _readyPromise = null
let _writeQueue = Promise.resolve()
let _lastWriteErrors = []
let _lastWrittenChunks = {}
let _localWriteInFlight = new Set()
let _changeListeners = []
let _lastWrittenSets = {}      // setId -> serialised form last persisted
let _lastWrittenUnassigned = null
let _setWritesInFlight = new Set()
let _sharedListenersStarted = false
let _sharedUnsubs = []
let _syncScope = null
let _syncUserId = null

export function isDataReady() {
  return _ready
}

export function getLastWriteErrors() {
  return _lastWriteErrors
}

export function getChunkSizes() {
  if (!_cache) return {}
  const sizes = {}
  for (const chunk of CHUNKS) {
    const payload = buildPayload(chunk, _cache)
    sizes[chunk] = JSON.stringify(payload).length
  }
  // Quiz sets are one document each now; report the largest so the 1 MiB
  // per-document cap stays visible.
  const sets = _cache.importedQuizSets || []
  let biggest = 0
  for (const set of sets) {
    const n = JSON.stringify(set).length
    if (n > biggest) biggest = n
  }
  if (sets.length) {
    sizes[`${QUIZ_SETS_COLLECTION} (${sets.length} docs, largest)`] = biggest
  }
  sizes[UNASSIGNED_DOC] = JSON.stringify(_cache.unassignedQuestions || []).length
  return sizes
}

export function onDataChange(fn) {
  _changeListeners.push(fn)
  return () => { _changeListeners = _changeListeners.filter(f => f !== fn) }
}

function notifyChange() {
  for (const fn of _changeListeners) {
    try { fn() } catch {}
  }
}

function getLocalData() {
  let raw
  try { raw = localStorage.getItem('leaderboard_data') } catch { raw = null }
  return raw ? JSON.parse(raw) : null
}

// Fields that must never be written back into the shared (all-signed-in-users
// readable) student records. They live in studentContacts, teacher-only.
const PRIVATE_STUDENT_FIELDS = ['parentPhone', 'parentEmail', 'password']

function withoutPrivateFields(students) {
  if (!students || typeof students !== 'object') return students
  const out = {}
  for (const [id, s] of Object.entries(students)) {
    if (!s || typeof s !== 'object' || !PRIVATE_STUDENT_FIELDS.some((f) => f in s)) { out[id] = s; continue }
    const copy = { ...s }
    for (const f of PRIVATE_STUDENT_FIELDS) delete copy[f]
    out[id] = copy
  }
  return out
}

// ------------------------------------------------------------
// Nested arrays
//
// Firestore refuses an array whose elements are themselves arrays, and one
// rejected field fails the whole document. A quiz attempt stores one answer per
// question, and a cloze, drag or matching answer IS an array - so a single such
// question in a quiz made every write of that student's document fail, and
// their results vanished on the next reload.
//
// Arrays nested directly inside arrays are wrapped on the way out and unwrapped
// on the way in, so the rest of the app keeps working with plain arrays.
// ------------------------------------------------------------
const NESTED_ARRAY_KEY = '__arr'

function packNested(value, insideArray = false) {
  if (Array.isArray(value)) {
    const items = value.map((item) => packNested(item, true))
    return insideArray ? { [NESTED_ARRAY_KEY]: items } : items
  }
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) out[k] = packNested(v, false)
    return out
  }
  return value
}

function unpackNested(value) {
  if (Array.isArray(value)) return value.map(unpackNested)
  if (value && typeof value === 'object') {
    const keys = Object.keys(value)
    if (keys.length === 1 && keys[0] === NESTED_ARRAY_KEY && Array.isArray(value[NESTED_ARRAY_KEY])) {
      return value[NESTED_ARRAY_KEY].map(unpackNested)
    }
    const out = {}
    for (const [k, v] of Object.entries(value)) out[k] = unpackNested(v)
    return out
  }
  return value
}

function buildPayload(chunk, data) {
  const keys = CHUNK_KEYS[chunk]
  const payload = {}
  for (const key of keys) {
    if (data[key] !== undefined) {
      payload[key] = chunk === 'core' && key === 'students' ? withoutPrivateFields(data[key]) : data[key]
    }
  }
  return payload
}

// ------------------------------------------------------------
// Parent contact details (studentContacts/{studentId}, teachers only)
// ------------------------------------------------------------
let _contacts = null

/** Loads every student's parent contact. Teachers only - rules refuse others. */
export async function loadContacts(force = false) {
  if (_contacts && !force) return _contacts
  try {
    const snap = await getDocs(collection(db, 'studentContacts'))
    _contacts = {}
    for (const d of snap.docs) _contacts[d.id] = d.data()
    notifyChange()
  } catch (e) {
    console.warn('Firestore: could not load parent contacts:', e?.code || e)
    _contacts = _contacts || {}
  }
  return _contacts
}

/** @returns {{parentPhone: string, parentEmail: string}} ('' when not loaded) */
export function getContact(studentId) {
  const c = (_contacts && _contacts[studentId]) || {}
  return { parentPhone: c.parentPhone || '', parentEmail: c.parentEmail || '' }
}

/** A signed-in student's own parent contact (rules allow only their own). */
export async function loadOwnContact(studentId) {
  try {
    const snap = await getDoc(doc(db, 'studentContacts', String(studentId)))
    return snap.exists() ? snap.data() : {}
  } catch {
    return {}
  }
}

export async function saveContact(studentId, fields) {
  const next = { ...getContact(studentId), ...fields, updatedAt: Date.now() }
  _contacts = { ...(_contacts || {}), [studentId]: next }
  notifyChange()
  await setDoc(doc(db, 'studentContacts', String(studentId)), next)
}


/** Quiz sets used by the courses of every class this student belongs to. */
function assignedQuizSetIds(data, studentId) {
  if (!studentId) return []
  const classIds = Object.entries(data.classes || {})
    .filter(([, cls]) => Array.isArray(cls?.studentIds) && cls.studentIds.includes(studentId))
    .map(([id]) => id)
  const ids = new Set()
  for (const course of data.courses || []) {
    if (!classIds.includes(course.classId)) continue
    // A course can be limited to named students within the class; no list
    // means the whole class takes it. Mirrors courseIncludesStudent in store.js.
    if (Array.isArray(course.studentIds) && !course.studentIds.includes(studentId)) continue
    for (const mod of course.modules || []) for (const id of mod.quizSetIds || []) ids.add(id)
  }
  return [...ids]
}

// The quiz library is the largest read this app makes (~22 MB across 600+
// documents). On a weak connection it can fail outright, and it used to do so
// silently: a teacher was then shown only the handful of sets that later got
// fetched on demand, which looks exactly like "my imports did not upload".
let _libraryError = null

/** The error from the last whole-library read, or null. */
export function getLibraryError() {
  return _libraryError
}

async function fetchWholeLibrary() {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const qs = await getDocs(collection(db, QUIZ_SETS_COLLECTION))
      _libraryError = null
      return qs
    } catch (e) {
      console.warn(`Firestore: quizSets read failed (attempt ${attempt}/3):`, e)
      _libraryError = e?.message || String(e)
      if (attempt < 3) await new Promise((r) => setTimeout(r, attempt * 800))
    }
  }
  return null
}

/**
 * Re-reads the whole library and merges it into the cache. Used by the "Sync
 * library" button, so a teacher whose first read failed - or who is on a second
 * device - can pull in what another device imported without signing out.
 * @returns {Promise<{ok:boolean, total:number, added:number, error:string|null}>}
 */
export async function resyncQuizSets() {
  if (!_cache) return { ok: false, total: 0, added: 0, error: 'not ready' }
  const qs = await fetchWholeLibrary()
  if (!qs) return { ok: false, total: 0, added: 0, error: _libraryError }
  const remote = qs.docs.map((d) => d.data()).filter((s) => s && s.id)
  const byId = new Map((_cache.importedQuizSets || []).map((s) => [s.id, s]))
  let added = 0
  for (const set of remote) {
    if (!byId.has(set.id)) added++
    byId.set(set.id, set)
    _lastWrittenSets[set.id] = JSON.stringify(set)
  }
  _cache.importedQuizSets = [...byId.values()]
  notifyChange()
  return { ok: true, total: remote.length, added, error: null }
}

/**
 * Writes every cached quiz set the server does not have. Recovers a library
 * that was imported on a device whose uploads never finished.
 * @returns {Promise<{checked:number, uploaded:number}>}
 */
export async function uploadMissingQuizSets() {
  if (!_cache) return { checked: 0, uploaded: 0 }
  const local = (_cache.importedQuizSets || []).filter((s) => s && s.id)
  const qs = await fetchWholeLibrary()
  const onServer = new Set(qs ? qs.docs.map((d) => d.id) : [])
  const missing = local.filter((s) => !onServer.has(s.id))
  for (const set of missing) {
    try {
      await setDoc(doc(db, QUIZ_SETS_COLLECTION, set.id), packNested(set))
      _lastWrittenSets[set.id] = JSON.stringify(set)
    } catch (e) {
      console.warn(`Firestore: failed to upload quiz set ${set.id}:`, e)
    }
  }
  return { checked: local.length, uploaded: missing.length }
}

/** Reads the named quiz sets, in parallel, skipping any that no longer exist. */
async function fetchQuizSets(ids) {
  const wanted = [...new Set(ids)].filter(Boolean)
  if (!wanted.length) return []
  const snaps = await Promise.all(wanted.map((id) => getDoc(doc(db, QUIZ_SETS_COLLECTION, id)).catch(() => null)))
  return snaps.filter((snap) => snap && snap.exists()).map((snap) => unpackNested(snap.data()))
}

/**
 * Makes sure these quiz sets are in the cache, fetching any that are missing.
 * Students load their assigned sets at sign-in; this covers the rest - a quiz
 * assigned mid-session, or a set behind an old attempt or a revision card.
 * @returns {Promise<number>} how many were added
 */
/**
 * Re-reads one quiz set from Firestore and replaces the cached copy.
 *
 * A student downloads their quizzes at sign-in, so a teacher's change - a time
 * limit, a fixed answer, an extra question - would otherwise not reach anyone
 * already signed in. One document read before a quiz starts is cheap and keeps
 * a paper's rules current.
 * @returns {Promise<object|null>} the fresh set, or null if it is gone
 */
export async function refreshQuizSet(id) {
  if (!id || !_cache) return null
  try {
    const snap = await getDoc(doc(db, QUIZ_SETS_COLLECTION, id))
    if (!snap.exists()) return null
    const fresh = unpackNested(snap.data())
    const sets = _cache.importedQuizSets || []
    const idx = sets.findIndex((s) => s && s.id === id)
    if (idx >= 0) sets[idx] = fresh
    else sets.push(fresh)
    _cache.importedQuizSets = sets
    _lastWrittenSets[id] = JSON.stringify(fresh)
    notifyChange()
    return fresh
  } catch (e) {
    console.warn(`Firestore: failed to refresh quiz set ${id}:`, e)
    return null
  }
}

export async function ensureQuizSetsLoaded(ids) {
  if (!_cache) return 0
  const have = new Set((_cache.importedQuizSets || []).map((s) => s.id))
  const missing = [...new Set(ids)].filter((id) => id && !have.has(id))
  if (!missing.length) return 0
  const fetched = await fetchQuizSets(missing)
  if (!fetched.length) return 0
  _cache.importedQuizSets = [...(_cache.importedQuizSets || []), ...fetched]
  for (const set of fetched) _lastWrittenSets[set.id] = JSON.stringify(set)
  notifyChange()
  return fetched.length
}

// ------------------------------------------------------------
// The submission archive
//
// Answers live in the student's own document, which is rewritten whole on every
// save. That is one document between a paper and oblivion, so every submission
// is also written here as its own record, and work in progress is snapshotted
// while the paper is open. Rules allow a student to create their own and nobody
// to change one afterwards.
// ------------------------------------------------------------
const SUBMISSIONS_COLLECTION = 'submissions'
const DRAFTS_COLLECTION = 'attemptDrafts'

/**
 * Files a submitted paper. Never throws: a failure here must not stop a student
 * handing in, and the copy in their own document still stands.
 * @returns {Promise<boolean>} whether the record was written
 */
export async function archiveSubmission(record) {
  if (!record?.id || !record?.studentId) return false
  try {
    await setDoc(doc(db, SUBMISSIONS_COLLECTION, String(record.id)), packNested({
      ...record,
      archivedAt: new Date().toISOString(),
    }))
    return true
  } catch (e) {
    console.error('Firestore: could not archive submission:', e)
    return false
  }
}

/**
 * One student's papers as they were handed in, newest first.
 *
 * The archive carries the title, the mark and the date on each record, so this
 * answers "what has my child done" in one query - no quiz sets to load, and no
 * reading their working record to find out. Readable by that student, their
 * teachers, and their parents.
 */
export async function loadSubmissionsForStudent(studentId) {
  if (!studentId) return []
  try {
    const { query, where } = await import('firebase/firestore')
    const snap = await getDocs(query(
      collection(db, SUBMISSIONS_COLLECTION),
      where('studentId', '==', String(studentId)),
    ))
    return snap.docs
      .map((d) => unpackNested(d.data()))
      .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))
  } catch (e) {
    console.warn(`Firestore: could not read submissions for ${studentId}:`, e)
    return []
  }
}

/** Every archived submission, newest first. Teachers only, by the rules. */
export async function loadArchivedSubmissions() {
  try {
    const snap = await getDocs(collection(db, SUBMISSIONS_COLLECTION))
    return snap.docs
      .map((d) => unpackNested(d.data()))
      .sort((a, b) => String(b.archivedAt || '').localeCompare(String(a.archivedAt || '')))
  } catch (e) {
    console.warn('Firestore: could not read the submission archive:', e)
    return []
  }
}

/**
 * The papers this student has already handed in for one quiz, read straight from
 * the archive rather than from their own record.
 *
 * Their record is written through a queue that a reloading tab can cut short;
 * the archive is one small document written as the paper is handed in, and it
 * lands. So this is the honest answer to "have they already sat this?", and the
 * only one that survives a device losing its copy.
 * @returns {Promise<Array<object>>} newest last, empty if the read fails
 */
export async function findArchivedPapers(studentId, quizSetId) {
  if (!studentId || !quizSetId) return []
  try {
    const { query, where } = await import('firebase/firestore')
    const snap = await getDocs(query(
      collection(db, SUBMISSIONS_COLLECTION),
      where('studentId', '==', String(studentId)),
      where('quizSetId', '==', String(quizSetId)),
    ))
    return snap.docs
      .map((d) => unpackNested(d.data()))
      .sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')))
  } catch (e) {
    console.warn('Firestore: could not check the archive for an earlier paper:', e)
    return []
  }
}

/**
 * Snapshots a paper in progress. Called every few seconds while a student
 * works, so a closed tab costs nothing. One document per student per quiz,
 * overwritten each time.
 */
export async function saveAttemptDraft(studentId, quizSetId, draft) {
  if (!studentId || !quizSetId) return false
  try {
    // A revision of a paper is a different sitting from the paper itself, and
    // sharing one key meant starting a revision erased the record of the
    // assignment that was still the only copy of that work.
    const key = draft?.kind && draft.kind !== 'homework'
      ? `${studentId}_${quizSetId}_${draft.kind}`
      : `${studentId}_${quizSetId}`
    await setDoc(doc(db, DRAFTS_COLLECTION, key), packNested({
      studentId: String(studentId),
      quizSetId: String(quizSetId),
      ...draft,
      savedAt: new Date().toISOString(),
    }))
    return true
  } catch (e) {
    console.warn('Firestore: could not save the attempt draft:', e)
    return false
  }
}

/** Drafts for papers that are open or were never handed in. Teachers only. */
export async function loadAttemptDrafts() {
  try {
    const snap = await getDocs(collection(db, DRAFTS_COLLECTION))
    return snap.docs.map((d) => unpackNested(d.data()))
  } catch (e) {
    console.warn('Firestore: could not read attempt drafts:', e)
    return []
  }
}

// ------------------------------------------------------------
// Shared AI explanations
//
// Explanations the AI writes during review are worth generating once for the
// whole school, not once per student: the second student to ask the same
// question reads the first one's answer. Keyed by quiz set, with one entry per
// question, so a set's explanations arrive in a single read.
// ------------------------------------------------------------
const DAILY_TRIVIA_COLLECTION = 'dailyTrivia'

/**
 * The day's trivia question, chosen for the whole school by the nightly job.
 *
 * One document, read by every browser. It used to be a Claude call made by
 * each browser for itself, which meant every student answered a different
 * question - and "how many of the school got today's one" cannot mean anything
 * when that is true.
 *
 * Returns null when the night's job has not written one, and the caller falls
 * back to the bundled bank.
 */
export async function loadDailyTrivia(dayKey) {
  if (!dayKey) return null
  try {
    const snap = await getDoc(doc(db, DAILY_TRIVIA_COLLECTION, String(dayKey)))
    if (!snap.exists()) return null
    const d = snap.data() || {}
    if (!d.question || !Array.isArray(d.options)) return null
    return {
      id: d.questionId || null,
      question: d.question,
      options: d.options,
      correct: d.correct,
      category: d.category || 'General',
      explanation: d.explanation || '',
    }
  } catch (e) {
    console.warn('Firestore: failed to load the day\'s trivia:', e)
    return null
  }
}

const DAILY_QUEST_COLLECTION = 'dailyQuest'

/**
 * The day's three reading tasks, set for the whole school by the nightly job.
 *
 * One document per day holding up to six papers - news, essay and fiction, at
 * a Year 6 and a Year 9 level - and the caller picks the ones for the band the
 * student reads. Read by every browser, written by none: a student who could
 * write this document could write themselves the answers.
 *
 * Returns an empty list rather than throwing when the night set nothing, so a
 * day with no quest shows as a quiet card instead of a broken screen.
 */
export async function loadDailyQuest(dayKey) {
  if (!dayKey) return { day: null, papers: [] }
  try {
    const snap = await getDoc(doc(db, DAILY_QUEST_COLLECTION, String(dayKey)))
    if (!snap.exists()) return { day: String(dayKey), papers: [] }
    const d = snap.data() || {}
    const papers = (Array.isArray(d.papers) ? d.papers : [])
      // A card whose quiz set is unnamed opens nothing, so it is not a task.
      // The passage and the questions live in that set rather than here:
      // one copy, the one a teacher edits and a student sits.
      .filter((p) => p && p.quizSetId)
      .map((p) => ({
        id: p.id,
        quizSetId: p.quizSetId,
        genre: p.genre,
        band: p.band,
        title: p.title || '',
        source: p.source || '',
        sourceUrl: p.sourceUrl || '',
        attribution: p.attribution || '',
        licence: p.licence || '',
        // A teacher placed this on the day, rather than the night setting it.
        // The panel offers to take it off again; the night leaves it alone.
        scheduled: p.scheduled === true,
        wordCount: Number(p.wordCount) || 0,
        minutes: Number(p.minutes) || 1,
        questionCount: Number(p.questionCount) || 0,
        // The grade that was measured, not the one the model claimed. A
        // teacher looking at the day wants to see it.
        readability: p.readability || null,
        sources: Array.isArray(p.sources) ? p.sources : [],
      }))
    // The cards name their papers; the sets behind them have to be in the
    // cache before one can be opened, and a student only downloads the sets
    // assigned to them at sign-in.
    if (papers.length) await ensureQuizSetsLoaded(papers.map((p) => p.quizSetId))
    return { day: String(dayKey), papers }
  } catch (e) {
    console.warn("Firestore: failed to load the day's reading quest:", e)
    return { day: String(dayKey), papers: [] }
  }
}

/**
 * A teacher taking one of today's reading papers down.
 *
 * Goes through a function rather than writing Firestore, because the rules
 * forbid writing dailyQuest from a browser at all - a student who could edit
 * that document could edit themselves the answers. The function checks the
 * caller is an admin before it touches anything.
 *
 * Returns what happened, including what the slot was refilled with, or an
 * object with `pulled: false` and a reason.
 */
export async function pullQuestPaper(dayKey, paperId) {
  try {
    const { authedFetch, FUNCTIONS_BASE } = await import('./auth.js')
    const res = await authedFetch(`${FUNCTIONS_BASE}/questPull`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // No day means a paper in the bank that has never been set. Pulled
      // means the same either way: never set again.
      body: JSON.stringify({ day: dayKey ? String(dayKey) : '', paperId: String(paperId) }),
    })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) return { pulled: false, why: body.error || `the server said ${res.status}` }
    return body
  } catch (e) {
    console.warn('pullQuestPaper failed:', e)
    return { pulled: false, why: String(e.message || e) }
  }
}

/**
 * Runs tonight's quest now, rather than waiting for half past two.
 *
 * Admin only, and slow - it generates six papers and gates every question -
 * so the caller should expect to wait a minute or two.
 */
export async function runQuestNight(dayKey) {
  try {
    const { authedFetch, FUNCTIONS_BASE } = await import('./auth.js')
    const res = await authedFetch(`${FUNCTIONS_BASE}/questNightlyRun`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(dayKey ? { day: String(dayKey) } : {}),
    })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) return { error: body.error || `the server said ${res.status}` }
    return body
  } catch (e) {
    return { error: String(e.message || e) }
  }
}

const QUEST_BANK_COLLECTION = 'readingQuests'

/**
 * A passage a teacher wrote or chose, sent off to become a paper.
 *
 * Through a function, because the rules forbid a browser writing the bank at
 * all, and because the question plan and the giveaway gate live in questJob.js
 * with tests around them. It is slow - a round of questions and three gate
 * trials each - so the caller should expect half a minute or so.
 *
 * `licence` is the field that makes a teacher say where the passage came from.
 * 'original' means they wrote or adapted it themselves and needs no link;
 * anything else needs one. There is no option for "an article I copied",
 * which is the point: the news slot writes its own reports for the same
 * reason.
 *
 * @returns {Promise<object>} `{banked: true, id, quizSetId, ...}`, or
 *   `{banked: false, why: string[]}`, or `{error}`.
 */
export async function addQuestPassage(passage) {
  try {
    const { authedFetch, FUNCTIONS_BASE } = await import('./auth.js')
    const res = await authedFetch(`${FUNCTIONS_BASE}/questAddPassage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(passage || {}),
    })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) return { banked: false, error: body.error || `the server said ${res.status}` }
    return body
  } catch (e) {
    console.warn('addQuestPassage failed:', e)
    return { banked: false, error: String(e.message || e) }
  }
}

/**
 * Puts a banked paper on a day, or takes it off again.
 *
 * Taking it off is not the same act as pulling it. Pull means a paper should
 * never be set again, which is right for something unsuitable and far too
 * strong for a passage put on the wrong Tuesday - so this hands it back to
 * the bank as though it had never been set.
 *
 * @param {string} dayKey the Sydney date, YYYY-MM-DD
 * @param {string} paperId
 * @param {{off?: boolean}} [opts]
 */
export async function scheduleQuestPaper(dayKey, paperId, opts = {}) {
  try {
    const { authedFetch, FUNCTIONS_BASE } = await import('./auth.js')
    const res = await authedFetch(`${FUNCTIONS_BASE}/questSchedule`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ day: String(dayKey), paperId: String(paperId), off: opts.off === true }),
    })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) return { scheduled: false, unscheduled: false, why: body.error || `the server said ${res.status}` }
    return body
  } catch (e) {
    console.warn('scheduleQuestPaper failed:', e)
    return { scheduled: false, unscheduled: false, why: String(e.message || e) }
  }
}

/**
 * The teacher-written passages in the bank, newest first.
 *
 * Read straight from Firestore rather than through a function: the rules
 * already allow an admin to read the bank, and only a write needs the
 * function. Students may never read it - the answers are in here.
 *
 * Ordered in memory. The collection holds a few hundred documents at most and
 * an orderBy on createdAt would want its own index for the sake of a list
 * nobody pages through.
 */
export async function loadTeacherQuestBank() {
  try {
    const { query, where } = await import('firebase/firestore')
    const snap = await getDocs(query(
      collection(db, QUEST_BANK_COLLECTION),
      where('source', '==', 'teacher'),
    ))
    return snap.docs
      .map((d) => d.data() || {})
      .filter((p) => p.id)
      .map((p) => ({
        id: p.id,
        quizSetId: p.quizSetId || '',
        title: p.title || '',
        genre: p.genre || '',
        band: p.band || '',
        attribution: p.attribution || '',
        licence: p.licence || '',
        sourceUrl: p.sourceUrl || '',
        writtenBy: p.writtenBy || '',
        // 'teacher' when they brought their own questions, 'model' when the
        // job wrote them. Older papers predate the field and read as ''.
        questionsBy: p.questionsBy || '',
        wordCount: Number(p.wordCount) || 0,
        minutes: Number(p.minutes) || 1,
        readability: p.readability || null,
        questionCount: Array.isArray(p.questions) ? p.questions.length : 0,
        createdAt: Number(p.createdAt) || 0,
        timesSet: Number(p.timesSet) || 0,
        lastSetOn: p.lastSetOn || '',
        pulled: p.pulled === true,
      }))
      .sort((a, b) => b.createdAt - a.createdAt)
  } catch (e) {
    console.warn('Firestore: failed to read the teacher passage bank:', e)
    return []
  }
}

const AI_EXPLANATIONS_COLLECTION = 'aiExplanations'
const _aiExpCache = new Map() // setId -> { [questionKey]: { general, options } }

/** Loads (and memoises) every cached explanation for one quiz set. */
export async function loadAiExplanations(setId) {
  if (!setId) return {}
  if (_aiExpCache.has(setId)) return _aiExpCache.get(setId)
  let data = {}
  try {
    const snap = await getDoc(doc(db, AI_EXPLANATIONS_COLLECTION, String(setId)))
    if (snap.exists()) data = snap.data() || {}
  } catch (e) {
    console.warn('Firestore: failed to load AI explanations:', e)
  }
  _aiExpCache.set(setId, data)
  return data
}

/**
 * Stores one question's generated explanation for everyone else.
 *
 * One question's entry is replaced outright while the other questions in the
 * document are left alone, so two students generating different questions at
 * once cannot overwrite each other.
 *
 * It has to be an update against the field rather than a merging set. A
 * merging set expands to one path per leaf, so an explanation rewritten after
 * the question changed would be merged into the old one and the option notes
 * written for the old wording would survive underneath the new ones - stale
 * text a student could still be shown, and a document that only ever grows.
 * An update replaces the whole entry.
 */
export async function saveAiExplanation(setId, questionKey, payload) {
  if (!setId || !questionKey || !payload) return false
  const local = _aiExpCache.get(setId) || {}
  local[questionKey] = payload
  _aiExpCache.set(setId, local)
  const ref = doc(db, AI_EXPLANATIONS_COLLECTION, String(setId))
  try {
    // A field path built from the key, not a dotted string: a question id is
    // not guaranteed to be free of the characters a path would read as syntax.
    await updateDoc(ref, new FieldPath(questionKey), payload)
    return true
  } catch (e) {
    // The first explanation for a paper has no document to update yet. This
    // one merges: there is nothing of this question's to merge into, and two
    // students starting the same paper at once must not clobber each other.
    if (e?.code === 'not-found') {
      try {
        await setDoc(ref, { [questionKey]: payload }, { merge: true })
        return true
      } catch (e2) {
        console.warn('Firestore: failed to start the explanation document:', e2)
        return false
      }
    }
    console.warn('Firestore: failed to save AI explanation:', e)
    return false
  }
}

/**
 * Deletes the shared explanations for named questions in a set.
 *
 * An explanation argues for a particular answer, so the moment an answer key
 * changes every word written about that question is wrong. Both the cached AI
 * copy here and the teacher's own text on the question are wiped.
 */
export async function deleteAiExplanations(setId, questionKeys) {
  if (!setId || !questionKeys?.length) return false
  const local = _aiExpCache.get(setId)
  if (local) for (const k of questionKeys) delete local[k]
  try {
    const updates = {}
    for (const k of questionKeys) updates[k] = deleteField()
    await setDoc(doc(db, AI_EXPLANATIONS_COLLECTION, String(setId)), {}, { merge: true })
    await updateDoc(doc(db, AI_EXPLANATIONS_COLLECTION, String(setId)), updates)
    return true
  } catch (e) {
    console.warn('Firestore: failed to delete AI explanations:', e)
    return false
  }
}

/** Drops a set's memoised explanations (after a teacher edits its questions). */
const TRAINING_SUITES_COLLECTION = 'trainingSuites'
const HEURISTICS_COLLECTION = 'heuristics'
const _suiteCache = new Map()     // setId -> { [questionKey]: suite }
const _heuristicCache = new Map() // subject -> { [id]: heuristic }

/**
 * The Training Dojo's suites for one quiz set.
 *
 * Shaped exactly like the explanation cache above, and for the same reason:
 * one document per paper, keyed inside by question, so the first student to
 * miss a question pays for the course and everyone after reads it.
 */
export async function loadTrainingSuites(setId) {
  if (!setId) return {}
  if (_suiteCache.has(setId)) return _suiteCache.get(setId)
  let data = {}
  try {
    const snap = await getDoc(doc(db, TRAINING_SUITES_COLLECTION, String(setId)))
    if (snap.exists()) data = snap.data() || {}
  } catch (e) {
    console.warn('Firestore: failed to load training suites:', e)
  }
  _suiteCache.set(setId, data)
  return data
}

/**
 * Stores one question's suite for everyone else.
 *
 * An update against the field path rather than a merging set, for the reason
 * written against saveAiExplanation: a merging set expands to one path per
 * leaf, so a suite rewritten after the question changed would be merged into
 * the old one and stages from the old course would survive underneath the new
 * ones. An update replaces the whole entry.
 */
export async function saveTrainingSuite(setId, questionKey, suite) {
  if (!setId || !questionKey || !suite) return false
  const local = _suiteCache.get(setId) || {}
  local[questionKey] = suite
  _suiteCache.set(setId, local)
  const ref = doc(db, TRAINING_SUITES_COLLECTION, String(setId))
  try {
    await updateDoc(ref, new FieldPath(questionKey), suite)
    return true
  } catch (e) {
    if (e?.code === 'not-found') {
      try {
        await setDoc(ref, { [questionKey]: suite }, { merge: true })
        return true
      } catch (e2) {
        console.warn('Firestore: failed to start the training suite document:', e2)
        return false
      }
    }
    console.warn('Firestore: failed to save a training suite:', e)
    return false
  }
}

/** Removes named questions' suites. An admin destroying a bad course. */
export async function deleteTrainingSuites(setId, questionKeys) {
  if (!setId || !questionKeys?.length) return false
  const local = _suiteCache.get(setId)
  if (local) for (const k of questionKeys) delete local[k]
  try {
    const ref = doc(db, TRAINING_SUITES_COLLECTION, String(setId))
    const updates = {}
    for (const k of questionKeys) updates[k] = deleteField()
    await setDoc(ref, {}, { merge: true })
    await updateDoc(ref, updates)
    return true
  } catch (e) {
    console.warn('Firestore: failed to delete a training suite:', e)
    return false
  }
}

/** Drops a set's memoised suites (after a teacher edits its questions). */
export function clearTrainingSuiteCache(setId) {
  if (setId) _suiteCache.delete(setId)
  else _suiteCache.clear()
}

/** Every heuristic known for one subject, as {id: heuristic}. */
export async function loadHeuristics(subject) {
  if (!subject) return {}
  if (_heuristicCache.has(subject)) return _heuristicCache.get(subject)
  let data = {}
  try {
    const snap = await getDoc(doc(db, HEURISTICS_COLLECTION, String(subject)))
    if (snap.exists()) data = snap.data() || {}
  } catch (e) {
    console.warn('Firestore: failed to load heuristics:', e)
  }
  _heuristicCache.set(subject, data)
  return data
}

/**
 * Adds newly recognised heuristics to a subject's library.
 *
 * One field write per heuristic, never the whole document. Two students
 * finishing an analysis at the same moment would otherwise each write the
 * library as they found it, and the second would erase what the first added.
 */
export async function saveHeuristics(subject, list) {
  if (!subject || !list?.length) return false
  const local = _heuristicCache.get(subject) || {}
  for (const h of list) if (h?.id) local[h.id] = h
  _heuristicCache.set(subject, local)
  const ref = doc(db, HEURISTICS_COLLECTION, String(subject))
  try {
    for (const h of list) {
      if (!h?.id) continue
      try {
        await updateDoc(ref, new FieldPath(h.id), h)
      } catch (e) {
        if (e?.code !== 'not-found') throw e
        await setDoc(ref, { [h.id]: h }, { merge: true })
      }
    }
    return true
  } catch (e) {
    console.warn('Firestore: failed to save heuristics:', e)
    return false
  }
}

/** An admin renaming, retiring or merging one. */
export async function updateHeuristic(subject, id, fields) {
  if (!subject || !id) return false
  const local = _heuristicCache.get(subject) || {}
  local[id] = { ...(local[id] || {}), ...fields }
  _heuristicCache.set(subject, local)
  try {
    await updateDoc(doc(db, HEURISTICS_COLLECTION, String(subject)), new FieldPath(id), local[id])
    return true
  } catch (e) {
    console.warn('Firestore: failed to update a heuristic:', e)
    return false
  }
}

export function clearHeuristicCache(subject) {
  if (subject) _heuristicCache.delete(subject)
  else _heuristicCache.clear()
}

export function clearAiExplanationCache(setId) {
  if (setId) _aiExpCache.delete(setId)
  else _aiExpCache.clear()
}

/**
 * Subscribes to the shared appData chunks.
 *
 * Only teachers do this. Every listener receives the *entire* document on each
 * write, so having every student subscribe made the cost of one write scale
 * with the number of people online - the fanout that breaks under concurrent
 * quiz-taking. Teachers are few, so their live dashboards cost little.
 * Students read once at load and subscribe only to their own document.
 */
function startListeners() {
  if (_sharedListenersStarted) return
  _sharedListenersStarted = true
  for (const chunk of CHUNKS) {
    const ref = doc(db, 'appData', chunk)
    _sharedUnsubs.push(onSnapshot(ref, (snap) => {
      if (!snap.exists()) return
      if (snap.metadata.hasPendingWrites) return
      if (_localWriteInFlight.has(chunk)) return

      const remoteData = unpackNested(snap.data())
      const keys = CHUNK_KEYS[chunk]
      let changed = false
      for (const key of keys) {
        if (remoteData[key] !== undefined) {
          _cache[key] = remoteData[key]
          changed = true
        }
      }

      if (changed) {
        _lastWrittenChunks[chunk] = JSON.stringify(buildPayload(chunk, _cache))
        scheduleLocalMirror()
        notifyChange()
      }
    }, (err) => {
      console.warn(`Firestore: listener for "${chunk}" failed:`, err)
    }))
  }

  // The legacy imports-N buckets are no longer watched. They are a read-only
  // backup since quiz sets moved to per-document storage, and a snapshot from
  // them would overwrite fresh per-set data with stale bucket contents.
}

/**
 * Forgets everything this tab loaded, so the next sign-in reads from scratch.
 *
 * initFirestore() memoises its promise for the life of the tab. Without this,
 * signing out of a student account and into a teacher account in the same tab
 * kept the student's data: a student loads only their assigned quiz sets, so
 * the teacher was shown that handful and none of the rest of the library.
 */
export function resetFirestore() {
  for (const unsub of _sharedUnsubs) {
    try { unsub() } catch { /* already gone */ }
  }
  _sharedUnsubs = []
  _sharedListenersStarted = false
  for (const id of Object.keys(_studentListeners)) {
    try { _studentListeners[id]() } catch { /* already gone */ }
    delete _studentListeners[id]
  }
  for (const id of Object.keys(_studentCache)) delete _studentCache[id]
  for (const id of Object.keys(_studentLastWritten)) delete _studentLastWritten[id]
  stopBroadcastListener()
  clearAiExplanationCache()
  _cache = null
  _ready = false
  _readyPromise = null
  _lastWrittenChunks = {}
  _lastWrittenSets = {}
  _lastWrittenUnassigned = null
  _libraryError = null
  _syncScope = null
  _syncUserId = null
}

export async function initFirestore() {
  if (_readyPromise) return _readyPromise

  _readyPromise = (async () => {
    try {
      const cloudData = {}
      let hasCloudData = false

      // A teacher browses the whole library, so they read all of it. A student
      // needs only the quizzes their own classes use: the library is tens of
      // megabytes, and downloading it to twenty devices at the start of a
      // lesson is what makes a classroom crawl.
      const studentOnly = _syncScope === 'student'
      const allReads = [
        ...CHUNKS.map((chunk) => getDoc(doc(db, 'appData', chunk)).then((snap) => ({ type: 'chunk', chunk, snap })).catch((e) => { console.warn(`Firestore: failed to load chunk "${chunk}":`, e); return null })),
        ...(studentOnly ? [] : [
          fetchWholeLibrary().then((qs) => ({ type: 'quizSets', qs })),
          getDoc(doc(db, 'appData', UNASSIGNED_DOC)).then((snap) => ({ type: 'unassigned', snap })).catch(() => null),
        ]),
      ]
      const results = await Promise.all(allReads)

      let perSetSets = []
      let perSetUnassigned = []

      for (const r of results) {
        if (!r) continue
        if (r.type === 'quizSets') {
          perSetSets = r.qs ? r.qs.docs.map((d) => d.data()) : []
          if (perSetSets.length) hasCloudData = true
          continue
        }
        if (!r.snap || !r.snap.exists()) continue
        hasCloudData = true
        if (r.type === 'chunk') {
          Object.assign(cloudData, unpackNested(r.snap.data()))
        } else if (r.type === 'unassigned') {
          perSetUnassigned = unpackNested(r.snap.data()).unassignedQuestions || []
        }
      }

      if (studentOnly) {
        perSetSets = await fetchQuizSets(assignedQuizSetIds(cloudData, _syncUserId))
        if (perSetSets.length) hasCloudData = true
      }

      // An empty collection means there are no quiz sets - never a reason to
      // restore anything.
      cloudData.importedQuizSets = perSetSets
      cloudData.unassignedQuestions = perSetUnassigned

      const localData = getLocalData()
      const localTs = localData?._savedAt || 0
      const cloudTs = cloudData._savedAt || 0

      // The cloud is always authoritative when it has data. This used to
      // force-upload a localStorage copy whenever its timestamp looked newer -
      // a device with a skewed clock, or a save still in flight, would then
      // overwrite every shared document (and resurrect deleted quiz sets) with
      // its stale copy. localStorage is only a fallback when the cloud is empty
      // or unreachable.
      if (hasCloudData) {
        if (localTs > cloudTs) {
          console.warn(`Firestore: ignoring newer-looking localStorage copy (local=${localTs}, cloud=${cloudTs}); cloud is authoritative`)
        }
        _cache = cloudData
      } else {
        _cache = localData || {}
      }
    } catch (e) {
      console.error('Firestore init error:', e)
      _cache = getLocalData() || {}
    }

    if (!_cache) _cache = {}
    _ready = true

    for (const chunk of CHUNKS) {
      _lastWrittenChunks[chunk] = JSON.stringify(buildPayload(chunk, _cache))
    }
    for (const set of _cache.importedQuizSets || []) {
      if (set && set.id) _lastWrittenSets[set.id] = JSON.stringify(set)
    }
    _lastWrittenUnassigned = JSON.stringify(_cache.unassignedQuestions || [])

    try {
      startBroadcastListener()
      // Shared-chunk listeners wait for setSyncScope() once the role is known.
      if (_syncScope === 'teacher') startListeners()
    } catch (e) {
      console.warn('Firestore: failed to start real-time listeners:', e)
    }
  })()

  return _readyPromise
}

/**
 * Declares how much this client should keep live-synced.
 * 'teacher' subscribes to the shared chunks; 'student' subscribes to nothing
 * global (their own studentData listener is started separately).
 */
export function setSyncScope(role, userId = null) {
  _syncScope = role
  _syncUserId = userId ? String(userId) : null
  if (role !== 'teacher') return
  // Called either side of initFirestore(): start now if the data is already
  // loaded, otherwise as soon as it is. Waiting on _ready alone meant a teacher
  // who signed in mid-load got no live updates at all until they reloaded.
  const start = () => {
    try { startListeners() } catch (e) {
      console.warn('Firestore: failed to start shared listeners:', e)
    }
  }
  if (_ready) start()
  else if (_readyPromise) _readyPromise.then(start).catch(() => {})
}

/**
 * Re-reads the shared chunks once. Students have no standing subscription, so
 * this is how they pick up teacher-side changes (new assignments, term
 * changes) - called on sign-in and when the tab regains focus.
 */
export async function refreshSharedData() {
  if (!_ready || !_cache) return false
  // Never re-read on top of a change that has not been saved yet: this
  // overwrites the cache with the server's older copy and then records it as
  // already written, so the change is lost on the way out. A teacher pressing
  // "Release results" and a refresh landing in the same second is exactly that.
  if (pendingWriteCount() > 0) return false
  try {
    const snaps = await Promise.all(
      CHUNKS.map((chunk) =>
        getDoc(doc(db, 'appData', chunk))
          .then((snap) => ({ chunk, snap }))
          .catch(() => null)
      )
    )
    let changed = false
    for (const r of snaps) {
      if (!r || !r.snap.exists()) continue
      const remote = unpackNested(r.snap.data())
      for (const key of CHUNK_KEYS[r.chunk]) {
        if (remote[key] === undefined) continue
        if (JSON.stringify(_cache[key]) === JSON.stringify(remote[key])) continue
        _cache[key] = remote[key]
        changed = true
      }
      _lastWrittenChunks[r.chunk] = JSON.stringify(buildPayload(r.chunk, _cache))
    }
    if (changed) notifyChange()
    return changed
  } catch (e) {
    console.warn('Firestore: refreshSharedData failed:', e)
    return false
  }
}

export function getSyncScope() {
  return _syncScope
}

/** The user id this tab's data was loaded for, as a string. */
export function getSyncUserId() {
  return _syncUserId
}

export function getFirestoreCache() {
  return _cache
}

/**
 * Whether writes name the keys they changed, or replace the whole document.
 *
 * appData/core was the obvious home for this and it cannot be used: that
 * document is at Firestore's index-entry ceiling and refuses any new field at
 * all (see the note on CHUNK_KEYS). So the default below is changed by a
 * deploy, and one device can be switched without one through localStorage -
 * which is what a canary actually needs, because a canary is one browser.
 *
 * To try it on a device, in its console:
 *   localStorage.setItem('cs_write_mode', 'per-key')
 * and to put it back:
 *   localStorage.removeItem('cs_write_mode')
 *
 * Every failure answers with the old behaviour. A write made before anything
 * has loaded, in a browser with storage blocked, or with rubbish in the key, is
 * a write made the way it has always been made.
 */
const WRITE_MODE_DEFAULT = 'whole-document'

export function writeConfig() {
  let mode = WRITE_MODE_DEFAULT
  let only = []
  try {
    const o = localStorage.getItem('cs_write_mode')
    if (o === 'per-key' || o === 'whole-document') mode = o
    const list = JSON.parse(localStorage.getItem('cs_write_mode_students') || '[]')
    if (Array.isArray(list)) only = list
  } catch { /* no storage, or nothing valid in it: the default stands */ }
  return { writeMode: mode, writeModeStudents: only }
}

// ------------------------------------------------------------
// Write coalescing
//
// Every save used to deep-clone the whole dataset (~4 MB) and queue a full
// write pass immediately, and every save and every incoming snapshot also
// re-serialised the dataset into localStorage. Deleting ten quiz sets meant
// ten clones, ten write passes and ten 4 MB localStorage writes, all on the
// main thread - which is what made bulk actions freeze.
//
// Saves now mark the data dirty and a single flush runs shortly afterwards,
// so a burst of changes costs one write pass. No clone is needed: Firestore
// serialises the payload synchronously when setDoc is called, and the cache
// always holds the newest state. Pending writes are flushed when the page is
// hidden or closed so nothing is lost.
// ------------------------------------------------------------
const WRITE_COALESCE_MS = 250
const LOCAL_MIRROR_MS = 2000
let _flushTimer = null
let _mirrorTimer = null

function flushWrites() {
  if (_flushTimer) { clearTimeout(_flushTimer); _flushTimer = null }
  const data = _cache
  if (!data) return
  _inFlight++
  _writeQueue = _writeQueue
    .then(() => writeAllChunks(data, false))
    .catch((e) => { console.error('Firestore write failed:', e) })
    .finally(() => { _inFlight = Math.max(0, _inFlight - 1) })
}

/** Mirrors the cache into localStorage in the background (offline fallback only). */
export function scheduleLocalMirror(data) {
  if (data) _cache = _cache || data
  if (_mirrorTimer) return
  const run = () => {
    _mirrorTimer = null
    try { localStorage.setItem('leaderboard_data', JSON.stringify(_cache)) } catch { /* quota or blocked */ }
  }
  _mirrorTimer = typeof requestIdleCallback === 'function'
    ? requestIdleCallback(run, { timeout: LOCAL_MIRROR_MS })
    : setTimeout(run, LOCAL_MIRROR_MS)
}

// Tracks writes that have been queued but not confirmed, so the page can warn
// before closing. Uploading a quiz library takes a while; a reload halfway
// through used to leave the sets on this device only.
let _inFlight = 0

/** How many write passes are still waiting to reach Firestore. */
export function pendingWriteCount() {
  return _inFlight + (_flushTimer ? 1 : 0)
}

if (typeof window !== 'undefined') {
  const flushNow = () => { if (_flushTimer) flushWrites() }
  window.addEventListener('pagehide', flushNow)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushNow()
  })
  window.addEventListener('beforeunload', (e) => {
    flushNow()
    // A student's answers go through their own write queue, which this guard
    // did not watch: on a dropped connection the write waits for the network,
    // and closing the tab before it lands takes the work with it.
    if (pendingWriteCount() === 0 && _studentWriteInFlight.size === 0) return
    e.preventDefault()
    e.returnValue = 'Work is still saving. Leave anyway?'
    return e.returnValue
  })
}

export function saveToFirestore(data) {
  _cache = data
  if (_flushTimer) return
  _flushTimer = setTimeout(flushWrites, WRITE_COALESCE_MS)
}

/**
 * Writes anything still waiting and resolves once it has landed. Call before
 * reloading or re-reading: saves are coalesced for 250ms, so a reload straight
 * after a change could otherwise discard it.
 */
export async function flushPendingWrites() {
  flushWrites()
  try { await _writeQueue } catch { /* the write logs its own failure */ }
  // A student's own record has its own queue per student. A hand-in lives there
  // until it is written, so waiting for those queues is what makes a submitted
  // paper safe to walk away from.
  try { await Promise.all(Object.values(_studentWriteQueues)) } catch { /* logged at the write */ }
}

/**
 * Persists imported quiz sets as one document per set.
 *
 * Each set averages ~34 KB and the largest is ~148 KB, so every document sits
 * far below Firestore's 1 MiB cap - the ceiling the old 4-bucket layout hit.
 * Only sets whose content actually changed are written, so editing one quiz
 * costs one small write instead of rewriting a ~1 MB bucket.
 */
async function writeQuizSets(data) {
  const sets = data.importedQuizSets || []
  const seen = new Set()

  for (const set of sets) {
    if (!set || !set.id) continue
    seen.add(set.id)
    const serialised = JSON.stringify(set)
    if (_lastWrittenSets[set.id] === serialised) continue
    try {
      _setWritesInFlight.add(set.id)
      await setDoc(doc(db, QUIZ_SETS_COLLECTION, set.id), packNested(set))
      _lastWrittenSets[set.id] = serialised
      _setWritesInFlight.delete(set.id)
    } catch (e) {
      delete _lastWrittenSets[set.id]
      const size = serialised.length
      console.error(`Firestore: quiz set "${set.id}" write failed (${(size / 1024).toFixed(0)} KB):`, e)
      _lastWriteErrors.push({ chunk: `quizSet:${set.id}`, size, error: e.message })
      setTimeout(() => _setWritesInFlight.delete(set.id), 3000)
    }
  }

  // Remove documents for sets deleted locally.
  for (const id of Object.keys(_lastWrittenSets)) {
    if (seen.has(id)) continue
    try {
      await deleteDoc(doc(db, QUIZ_SETS_COLLECTION, id))
      delete _lastWrittenSets[id]
    } catch (e) {
      console.warn(`Firestore: failed to delete quiz set "${id}":`, e)
    }
  }

  const unassigned = data.unassignedQuestions || []
  const unassignedStr = JSON.stringify(unassigned)
  if (unassignedStr !== _lastWrittenUnassigned) {
    try {
      await setDoc(doc(db, 'appData', UNASSIGNED_DOC), packNested({ unassignedQuestions: unassigned }))
      _lastWrittenUnassigned = unassignedStr
    } catch (e) {
      console.error('Firestore: unassigned questions write failed:', e)
      _lastWriteErrors.push({ chunk: UNASSIGNED_DOC, size: unassignedStr.length, error: e.message })
    }
  }
}

// ------------------------------------------------------------
// Three-way merge for shared chunk writes
//
// Chunks used to be written with setDoc(payload): this client's entire copy
// replaced the document. A client holding an old copy - every student, since
// they no longer live-subscribe - therefore erased everyone else's newer
// changes (new students, approvals, other students' scores) whenever it saved
// anything in that chunk.
//
// Now each write runs in a transaction: read the current document, work out
// what *this* client changed relative to what it last saw (base), and apply
// only those changes on top of the fresh document. Records are matched by key
// (maps) or by `id` (arrays of records), recursing into nested maps, so edits
// to different records - or different fields of one record - never collide.
// Values without that structure fall back to last-write-wins, as before.
// ------------------------------------------------------------
const MERGE_DEPTH = 3

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function sameValue(a, b) {
  return JSON.stringify(a) === JSON.stringify(b)
}

function isRecordArray(a) {
  return Array.isArray(a) && a.every((x) => isPlainObject(x) && x.id != null)
}

function mergeValue(base, local, fresh, depth = 0) {
  // Untouched by this client: the server's version stands (including its
  // additions and deletions).
  if (sameValue(local, base)) return fresh === undefined ? local : fresh

  if (depth < MERGE_DEPTH && isPlainObject(local) && isPlainObject(base)) {
    const out = isPlainObject(fresh) ? { ...fresh } : {}
    for (const k of new Set([...Object.keys(base), ...Object.keys(local)])) {
      if (sameValue(local[k], base[k])) continue
      if (local[k] === undefined) delete out[k]
      else out[k] = mergeValue(base[k], local[k], out[k], depth + 1)
    }
    return out
  }

  if (isRecordArray(local) && isRecordArray(base)) {
    const baseById = new Map(base.map((x) => [x.id, x]))
    const localById = new Map(local.map((x) => [x.id, x]))
    const result = []
    const seen = new Set()
    for (const item of Array.isArray(fresh) ? fresh : []) {
      const id = item?.id
      if (id == null) { result.push(item); continue }
      seen.add(id)
      const inBase = baseById.has(id)
      const inLocal = localById.has(id)
      if (inBase && !inLocal) continue // removed here
      if (inLocal && !sameValue(localById.get(id), baseById.get(id))) {
        result.push(localById.get(id)) // changed here
      } else {
        result.push(item)
      }
    }
    for (const item of local) {
      if (!seen.has(item.id) && !baseById.has(item.id)) result.push(item) // added here
    }
    return result
  }

  return local
}

async function writeChunk(chunk, payload, forceAll) {
  const ref = doc(db, 'appData', chunk)
  const baseStr = _lastWrittenChunks[chunk]

  // No known base (or an explicit full resync): nothing to merge against.
  if (forceAll || !baseStr) {
    await setDoc(ref, packNested(payload))
    return payload
  }

  const base = JSON.parse(baseStr)
  return runTransaction(db, async (tx) => {
    const snap = await tx.get(ref)
    const fresh = snap.exists() ? unpackNested(snap.data()) : {}
    const merged = {}
    for (const key of CHUNK_KEYS[chunk]) {
      const v = mergeValue(base[key], payload[key], fresh[key])
      if (v !== undefined) merged[key] = v
    }
    tx.set(ref, packNested(merged))
    return merged
  })
}

// ------------------------------------------------------------
// What a student may change in the shared chunks (mirrors firestore.rules).
//
// `keys` are the top-level fields a student write may touch; `ownMaps` are
// maps keyed by student id where only the student's own entry may change.
// Students cannot edit courses, quizzes, classes, the shop setup, teachers,
// or anyone else's record.
// ------------------------------------------------------------
const STUDENT_WRITABLE = {
  core: { keys: ['students', '_savedAt'], ownMaps: ['students'] },
  activity: { keys: ['scores', 'dailyTrivia', 'dailyPuzzles', 'triviaOutcomes'], ownMaps: [] },
  shop: { keys: ['purchases'], ownMaps: [] },
  extras: { keys: ['wordleSolvers', 'arenaGhosts', 'dojoClones', 'dojoKills'], ownMaps: ['dojoKills'] },
  content: { keys: [], ownMaps: [] },
}

/**
 * Restricts a student's chunk payload to what they are allowed to change,
 * taking every other value from `base` (what this client last saw).
 *
 * Needed beyond the rules themselves: loading data fills in defaults across
 * every record (other students, courses, classes), so an unrestricted student
 * save would carry those edits too - and the rules would then reject the whole
 * write, losing the student's genuine change along with it.
 */
function projectStudentPayload(chunk, payload, base, uid) {
  const allowed = STUDENT_WRITABLE[chunk] || { keys: [], ownMaps: [] }
  const out = {}
  for (const key of CHUNK_KEYS[chunk]) {
    const fromBase = base ? base[key] : undefined
    if (!allowed.keys.includes(key)) {
      if (fromBase !== undefined) out[key] = fromBase
      continue
    }
    if (allowed.ownMaps.includes(key)) {
      const merged = { ...(fromBase || {}) }
      const mine = payload[key] ? payload[key][uid] : undefined
      if (mine === undefined) delete merged[uid]
      else merged[uid] = mine
      out[key] = merged
      continue
    }
    if (payload[key] !== undefined) out[key] = payload[key]
    else if (fromBase !== undefined) out[key] = fromBase
  }
  return out
}

async function writeAllChunks(data, forceAll) {
  _lastWriteErrors = []
  let adoptedRemote = false
  const studentUid = _syncScope === 'student' ? getAuth(app).currentUser?.uid : null
  for (const chunk of CHUNKS) {
    let payload = buildPayload(chunk, data)
    if (Object.keys(payload).length === 0) continue
    if (_syncScope === 'student') {
      const baseStr = _lastWrittenChunks[chunk]
      if (!studentUid || !baseStr) continue // nothing a student can safely write
      payload = projectStudentPayload(chunk, payload, JSON.parse(baseStr), studentUid)
    }

    const payloadStr = JSON.stringify(payload)
    if (!forceAll && payloadStr === _lastWrittenChunks[chunk]) continue

    try {
      _localWriteInFlight.add(chunk)
      const written = await writeChunk(chunk, payload, forceAll)
      const writtenStr = JSON.stringify(written)
      // Adopt changes other clients made in the meantime.
      if (_cache && writtenStr !== payloadStr) {
        for (const key of CHUNK_KEYS[chunk]) {
          if (written[key] !== undefined) _cache[key] = written[key]
        }
        adoptedRemote = true
      }
      _lastWrittenChunks[chunk] = writtenStr
      _localWriteInFlight.delete(chunk)
    } catch (e) {
      // Keep the base: dropping it would make the next write a blind overwrite.
      const size = payloadStr.length
      console.error(`Firestore: chunk "${chunk}" write failed (${(size / 1024).toFixed(0)} KB):`, e)
      _lastWriteErrors.push({ chunk, size, error: e.message })
      setTimeout(() => _localWriteInFlight.delete(chunk), 3000)
    }
  }
  if (adoptedRemote) notifyChange()
  await writeQuizSets(data)

  if (_lastWriteErrors.length > 0) {
    console.warn(`Firestore: ${_lastWriteErrors.length} chunk(s) failed to write:`, _lastWriteErrors.map(e => `${e.chunk} (${(e.size / 1024).toFixed(0)} KB)`).join(', '))
  }
}

// --- Per-student data ---
const STUDENT_DATA_KEYS = [
  'homeworkAttempts', 'homeworkRedos', 'homeworkProgress', 'homeworkStarts',
  'quizAttempts', 'dojoCards', 'dojoClones', 'dojoKills', 'dojoCustomReview',
  'purchases', 'vocabBank', 'questionReports', 'explanationReports',
  'scores', 'policyAcceptances', 'readingLog', 'answerPractice',
]

const STUDENT_PROFILE_KEYS = [
  'tokens', 'tokensEarned', 'coinsSpent', 'bonusCoins',
  'avatar', 'unlockedAvatars', 'unlockedLoot',
  'arenaElo', 'arenaHistory', 'dailyGames',
  'battlegroundsLastActive', 'purchasedTracks',
  'lastTriviaDate', 'lastTriviaCorrect', 'lastTriviaChoice',
]

let _studentCache = {}
let _studentWriteQueues = {}
let _studentListeners = {}
let _studentLastWritten = {}
let _studentWriteInFlight = new Set()

export function getStudentDataKeys() { return STUDENT_DATA_KEYS }
export function getStudentProfileKeys() { return STUDENT_PROFILE_KEYS }

export function isStudentDataReady(studentId) {
  return !!_studentCache[studentId]
}

export function getStudentCache(studentId) {
  return _studentCache[studentId] || null
}

/**
 * Bulk-loads a set of students' documents into the cache without attaching
 * listeners.
 *
 * Teachers use this when opening a class so that cross-student views (results
 * grids, attempt lists) can stay synchronous while reading per-student
 * documents instead of the shared blob. Listeners are deliberately not started
 * - a teacher watching 30 student documents would reintroduce the fanout that
 * Phase 2 removed, and these views refresh on demand.
 *
 * @param {string[]} studentIds
 * @param {boolean} [force] re-read even if already cached
 * @returns {Promise<{loaded:number, missing:number}>}
 */
export async function preloadStudents(studentIds, force = false) {
  const ids = (studentIds || []).filter(Boolean)
  const todo = force ? ids : ids.filter((id) => !_studentCache[id])
  let loaded = 0
  let missing = 0
  await Promise.all(
    todo.map(async (id) => {
      try {
        const snap = await getDoc(doc(db, 'studentData', id))
        if (snap.exists()) {
          _studentCache[id] = await joinRecord(id, unpackNested(snap.data()))
          _studentLastWritten[id] = JSON.stringify(_studentCache[id])
          loaded++
        } else {
          _studentCache[id] = {}
          missing++
        }
      } catch (e) {
        console.warn(`Firestore: failed to preload student ${id}:`, e)
      }
    })
  )
  if (loaded > 0) notifyChange()
  return { loaded, missing }
}

/** All currently cached student documents, keyed by id. */
export function getAllStudentCaches() {
  return _studentCache
}


// ------------------------------------------------------------
// A student's record, when it outgrows one document
//
// Firestore refuses a document over 1 MiB, and a refused write is quiet: the
// hand-in never joins the record while the archived copy lands, so the paper
// reads as never sat. Two students hit that ceiling and nine hand-ins were
// lost before it was found. Compacting the revision cards bought years, not
// forever - a student here may be sitting papers for five of them.
//
// So the record overflows instead. What the app holds in memory is unchanged:
// one object with the same fields and the same arrays, assembled on the way in
// and taken apart on the way out. Nothing above this layer knows.
//
// What stays in the parent document is what something other than this app
// reads: the onStudentDataWrite trigger builds leaderboards and per-quiz
// figures from homeworkAttempts and quizAttempts, so every attempt stays
// there, as a summary. What moves out is the weight nobody else reads - the
// answers and timings of each attempt, the revision deck, the vocabulary.
//
// Parent and parts are written in one batch, so they are never half-written,
// and a part no longer needed is deleted in the same batch.
// ------------------------------------------------------------
// Well under the 1 MiB ceiling, because Firestore measures a document its own
// way - field names, type tags and index entries all count - and this layer
// measures JSON. The margin is the point: a record that overflows early costs
// one extra small read, and a record that overflows too late is lost work.
const PARENT_BUDGET = 400000
const PART_BYTES = 400000
const PARTS = 'parts'
const MANIFEST = '_overflow'

/** The heavy things, in the order they should leave the parent document. */
function overflowCandidates(record) {
  const out = []
  const push = (path, value) => {
    if (value === undefined) return
    out.push({ path, bytes: JSON.stringify(value).length })
  }
  for (const key of ['homeworkAttempts', 'homeworkRedos', 'quizAttempts']) {
    const arr = record[key]
    if (!Array.isArray(arr)) continue
    arr.forEach((item, i) => {
      if (!item || typeof item !== 'object') return
      push(`${key}.${i}.answers`, item.answers)
      push(`${key}.${i}.questionTimes`, item.questionTimes)
    })
  }
  for (const key of ['dojoCards', 'vocabBank', 'writingRewrites', 'homeworkProgress',
                     'dojoClones', 'dojoCustomReview', 'arenaHistory']) {
    push(key, record[key])
  }
  return out.sort((a, b) => b.bytes - a.bytes)
}

function readPath(obj, path) {
  let cur = obj
  for (const step of path.split('.')) {
    if (cur == null) return undefined
    cur = cur[step]
  }
  return cur
}

function dropPath(obj, path) {
  const steps = path.split('.')
  let cur = obj
  for (let i = 0; i < steps.length - 1; i++) {
    if (cur == null) return
    cur = cur[steps[i]]
  }
  if (cur != null) delete cur[steps[steps.length - 1]]
}

function writePath(obj, path, value) {
  const steps = path.split('.')
  let cur = obj
  for (let i = 0; i < steps.length - 1; i++) {
    if (cur == null) return
    const step = steps[i]
    if (cur[step] == null) cur[step] = /^\d+$/.test(steps[i + 1]) ? [] : {}
    cur = cur[step]
  }
  if (cur != null) cur[steps[steps.length - 1]] = value
}

/**
 * Splits a record into the parent document and the parts it overflows into.
 *
 * The parent is filled first and only the heaviest things leave it, so a small
 * record is still one document and reads exactly as it always did.
 *
 * @returns {{parent: object, parts: string[], moved: number}}
 */
function splitRecord(record) {
  const parent = JSON.parse(JSON.stringify(record))
  delete parent[MANIFEST]
  if (JSON.stringify(parent).length <= PARENT_BUDGET) {
    return { parent, parts: [], moved: 0 }
  }
  const moved = {}
  let size = JSON.stringify(parent).length
  for (const { path, bytes } of overflowCandidates(parent)) {
    if (size <= PARENT_BUDGET) break
    const value = readPath(parent, path)
    if (value === undefined) continue
    moved[path] = value
    dropPath(parent, path)
    size -= bytes
  }
  const blob = JSON.stringify(moved)
  const parts = []
  for (let i = 0; i < blob.length; i += PART_BYTES) parts.push(blob.slice(i, i + PART_BYTES))
  parent[MANIFEST] = { parts: parts.length, bytes: blob.length }
  return { parent, parts, moved: Object.keys(moved).length }
}

/** Puts a record back together from its parent document and its parts. */
async function joinRecord(studentId, parent) {
  const manifest = parent?.[MANIFEST]
  if (!manifest?.parts) {
    if (parent) delete parent[MANIFEST]
    return parent
  }
  const snap = await getDocs(collection(db, 'studentData', studentId, PARTS))
  const byIndex = new Map(snap.docs.map((d) => [Number(d.id.replace('p', '')), d.get('chunk') || '']))
  let blob = ''
  for (let i = 0; i < manifest.parts; i++) {
    const chunk = byIndex.get(i)
    if (chunk == null) {
      // Refusing to serve half a record: a missing part would read as a
      // student who had never answered anything, and something would then
      // write that back over the rest.
      throw new Error(`student ${studentId}: overflow part ${i} of ${manifest.parts} is missing`)
    }
    blob += chunk
  }
  if (blob.length !== manifest.bytes) {
    throw new Error(`student ${studentId}: overflow is ${blob.length} bytes, expected ${manifest.bytes}`)
  }
  const moved = JSON.parse(blob)
  for (const [path, value] of Object.entries(moved)) writePath(parent, path, value)
  delete parent[MANIFEST]
  return parent
}

/**
 * A student's record, or null if it could not be read.
 *
 * The difference between those two answers is the whole of this function, and
 * conflating them cost Olivia 189 dojo cards, 44 homework attempts and 34
 * question reports on 27 Nov.
 *
 * An empty object means the read SUCCEEDED and the student has no document
 * yet. That is a new account, and writing is how their first record gets made.
 *
 * null means the read FAILED. Their record may hold a term of work that this
 * tab cannot see, and every safe decision downstream depends on knowing that.
 * This used to return {} here too, and initStudentData read the empty object as
 * an un-migrated student, rebuilt her out of an empty shared blob and wrote it
 * over everything she had.
 *
 * Two further things the old version got wrong, both fixed here:
 *
 *   - it cached the {} it invented, and the cache check at the top treats any
 *     object as a hit, so one failed read made the tab permanently blind to
 *     that student for the rest of the session. Nothing is cached now, so the
 *     next call tries again.
 *
 *   - it did not attach the snapshot listener on the failing path, so even a
 *     connection that came back a second later could not tell the tab what it
 *     had missed. The listener is attached either way now, which is what lets
 *     a tab heal itself.
 *
 * @param {string} studentId
 * @returns {Promise<object|null>} the record, {} if there is none, null if unreadable
 */
export async function loadStudentFirestore(studentId) {
  if (_studentCache[studentId]) return _studentCache[studentId]
  try {
    const ref = doc(db, 'studentData', studentId)
    const snap = await getDoc(ref)
    if (snap.exists()) {
      _studentCache[studentId] = await joinRecord(studentId, unpackNested(snap.data()))
    } else {
      _studentCache[studentId] = {}
    }
    _studentLastWritten[studentId] = JSON.stringify(_studentCache[studentId])
    startStudentListener(studentId)
    return _studentCache[studentId]
  } catch (e) {
    console.error(`Firestore: could not read ${studentId}'s record, so nothing will be`
      + ' initialised or written for them until a read succeeds:', e)
    // Deliberately not cached: an invented empty record served from the cache
    // is indistinguishable from a real one, and that is the bug.
    delete _studentCache[studentId]
    // Still worth listening. If the connection returns, the snapshot arrives
    // and fills the cache without the student having to reload the page.
    try {
      startStudentListener(studentId)
    } catch (e2) {
      console.warn(`Firestore: could not listen for ${studentId}'s record either:`, e2)
    }
    return null
  }
}

/**
 * Writes a record, overflowing into parts when it no longer fits one document.
 *
 * Parent and parts go in one batch so the record is never half-written, and
 * parts left over from a larger version are deleted in the same batch.
 */
/*
 * The merge a partial record gets instead of replacing the stored one lives in
 * writeGuard.js, with the refusals, because it turned out to be one of them.
 * Copying each incoming key over the stored one let a stand-in record holding a
 * single attempt replace twenty-five of them, which is how Hannah lost a term
 * of work with every rule in this file running. It is the same question as the
 * others - would this write lose work - so it is tested with them.
 */

/*
 * How many times to ask for the stored record before writing without it.
 *
 * Three, spaced out, because the read fails for the same reasons any request
 * fails - a tab waking on a dead connection, most often - and a record that
 * arrives on the second try is worth more than any rule applied without it.
 */
const READ_TRIES = 3

/**
 * The last record this tab wrote for a student, as an object.
 *
 * Stands in for the server's copy when the server cannot be read. It is not
 * authoritative, but it is a true lower bound on what the student had.
 */
function lastWrittenRecord(studentId) {
  const raw = _studentLastWritten[studentId]
  if (!raw) return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

async function writeRecord(studentId, snapshot, changedKeys) {
  const ref = doc(db, 'studentData', studentId)

  /* What is there now, so a write cannot silently replace work with less.
   *
   * The two reasons there is no stored record are kept apart, because they are
   * opposites and conflating them is what emptied a Year 4 student's record on
   * 22 Nov. A read that succeeds and finds nothing is a student with no
   * document yet, and writing is how their first one gets made - `readError`
   * stays null and the write goes ahead. A read that fails is a record that
   * exists and could not be seen, and writing over that unchecked is how work
   * disappears.
   *
   * The read is retried before it is given up on, since the usual cause is a
   * moment of no connection rather than anything to do with the record.
   */
  let stored = null
  let readError = null
  for (let attempt = 0; attempt < READ_TRIES; attempt++) {
    try {
      const snap = await getDoc(ref)
      if (snap.exists()) stored = await joinRecord(studentId, unpackNested(snap.data()))
      readError = null
      break
    } catch (e) {
      readError = e
      if (attempt < READ_TRIES - 1) await new Promise((r) => setTimeout(r, 400 * (attempt + 1)))
    }
  }
  if (readError) {
    console.warn(`Firestore: could not read ${studentId}'s record in ${READ_TRIES} tries:`, readError?.code || readError)
  }

  let record = snapshot
  if (snapshot._partial && stored) {
    record = mergePartialOverStored(stored, snapshot)
  }

  /* How this will be written, decided BEFORE the refusals, because it changes
   * what they ought to be looking at.
   *
   * A write that names its keys cannot touch the ones it does not name, so
   * judging it against the whole record refuses writes that are not capable of
   * the damage being guarded against. The integration test caught this: a
   * stand-in naming one array was refused for "not mentioning" four keys it was
   * never going to write - which is exactly the write per-key mode exists to
   * make safe.
   *
   * So the refusals are scoped to what will actually be written. Inside that
   * scope they are unchanged and still matter: a named key whose value is
   * missing is a deletion, and a named work array that shrinks is Hannah.
   */
  const pending = { ...record }
  delete pending._partial
  const split = splitRecord(pending)
  const cfg = writeConfig()
  const plan = writePlan({ changedKeys, stored, parts: split.parts.length, config: cfg, studentId })
  const scope = plan.mode === 'per-key' ? plan.keys : null

  /* The one line that makes the rollout observable.
   *
   * Silent unless per-key writes have been asked for, so an ordinary session
   * logs nothing at all. When they have, every write says which mode it took,
   * and - the part that matters when something looks wrong - if it fell back to
   * a whole-document write, the reason writePlan gave for falling back.
   */
  if (cfg.writeMode === 'per-key') {
    console.info(`Firestore: ${studentId} write is ${plan.mode}`
      + (plan.mode === 'per-key'
        ? ` naming ${plan.keys.join(', ')}`
        : ` instead of per-key, because ${plan.why}`))
  }

  if (snapshot._partial && stored) {
    // Already folded into the stored record above. A merge only ever adds.
  } else if (stored) {
    const refusal = wouldDestroyWork(stored, snapshot, scope)
    if (refusal) {
      console.error(`Firestore: refused a write to ${studentId} that would lose work - ${refusal}`)
      throw new Error(`stale write refused for ${studentId}: ${refusal}`)
    }
  } else if (readError) {
    // Nothing to compare against, so the rule is in writeGuard.js. A refusal
    // throws, which sends the write back through the queue's retry with the
    // work still held in memory - it is a wait, not a loss.
    const refusal = uncheckedWriteRefusal(snapshot, lastWrittenRecord(studentId))
    if (refusal) {
      console.error(`Firestore: refused an unchecked write to ${studentId} - ${refusal}`)
      throw new Error(`unchecked write refused for ${studentId}: ${refusal}`)
    }
  }
  record = pending
  const { parent, parts } = split

  /* Only the keys that changed, where that is safe.
   *
   * The reasoning, the fallbacks and why it is not arrayUnion are all in
   * writePlan in writeGuard.js, which is pure and tested. This is the part
   * that acts on it: one updateDoc naming its fields, instead of a set() that
   * says "this is everything the student has".
   *
   * The refusals above have already run. This does not replace them - a
   * shorter array can still go over a longer one within a key it names - it
   * removes the case where a write destroys keys it was never about.
   */
  if (plan.mode === 'per-key') {
    const patch = {}
    for (const key of plan.keys) {
      if (record[key] === undefined) {
        // The caller named a key and then did not supply it. Honoured, because
        // refusing would silently drop an intended removal, but said out loud:
        // nothing in this app is supposed to delete a key.
        console.warn(`Firestore: ${studentId} - "${key}" was named as changed but is absent, so it is being deleted`)
        patch[key] = deleteField()
      } else {
        patch[key] = packNested(record[key])
      }
    }
    if (record._savedAt !== undefined) patch._savedAt = record._savedAt
    await updateDoc(ref, patch)
    return
  }

  const existing = await getDocs(collection(db, 'studentData', studentId, PARTS))
  const batch = writeBatch(db)
  batch.set(ref, packNested(parent))
  parts.forEach((chunk, i) => batch.set(doc(db, 'studentData', studentId, PARTS, `p${i}`), { chunk }))
  for (const d of existing.docs) {
    const i = Number(d.id.replace('p', ''))
    if (!(i >= 0 && i < parts.length)) batch.delete(d.ref)
  }
  await batch.commit()
  if (parts.length) {
    console.info(`Firestore: ${studentId}'s record written as 1 + ${parts.length} documents`)
  }
}

/**
 * Queues a write of a student's record.
 *
 * `changedKeys` is the caller saying which top-level keys it touched. Given
 * one, the write names those fields and leaves every other key on the server
 * exactly as it is; without one, it replaces the whole document as it always
 * has. Every mutation helper in store.js knows its own key, so the list is
 * nearly always available - and when it is not, the old path is still correct,
 * just broader than it needs to be.
 */
export function saveStudentFirestore(studentId, studentData, changedKeys) {
  _studentCache[studentId] = studentData
  const snapshot = JSON.parse(JSON.stringify(studentData))
  if (!_studentWriteQueues[studentId]) _studentWriteQueues[studentId] = Promise.resolve()
  _studentWriteQueues[studentId] = _studentWriteQueues[studentId].then(async () => {
    const payloadStr = JSON.stringify(snapshot)
    if (payloadStr === _studentLastWritten[studentId]) return
    const ref = doc(db, 'studentData', studentId)
    try {
      _studentWriteInFlight.add(studentId)
      await writeRecord(studentId, snapshot, changedKeys)
      _studentLastWritten[studentId] = payloadStr
      _studentWriteInFlight.delete(studentId)
    } catch (e) {
      console.error(`Firestore: student "${studentId}" write failed:`, e)
      // One retry: a student's work is the one thing this app cannot lose, and
      // a dropped write is invisible until they reload and find it gone.
      try {
        await new Promise((r) => setTimeout(r, 1200))
        await writeRecord(studentId, snapshot, changedKeys)
        _studentLastWritten[studentId] = payloadStr
        console.warn(`Firestore: student "${studentId}" write succeeded on retry`)
      } catch (e2) {
        console.error(`Firestore: student "${studentId}" write failed again:`, e2)
      }
      _studentWriteInFlight.delete(studentId)
    }
  }).catch((e) => {
    console.error(`Firestore: student write queue error for ${studentId}:`, e)
  })
}

function startStudentListener(studentId) {
  if (_studentListeners[studentId]) return
  const ref = doc(db, 'studentData', studentId)
  _studentListeners[studentId] = onSnapshot(ref, (snap) => {
    if (!snap.exists()) return
    if (snap.metadata.hasPendingWrites) return
    if (_studentWriteInFlight.has(studentId)) return
    const parent = unpackNested(snap.data())
    // A record that overflows needs its parts before it means anything, and
    // fetching them is asynchronous. Until they arrive the cache keeps the
    // record it already had, rather than briefly showing a student a record
    // with no answers in it - which something would then write back.
    joinRecord(studentId, parent).then((record) => {
      if (_studentWriteInFlight.has(studentId)) return
      _studentCache[studentId] = record
      _studentLastWritten[studentId] = JSON.stringify(record)
      notifyChange()
    }).catch((e) => {
      console.error(`Firestore: could not assemble ${studentId}'s record:`, e)
    })
  }, (err) => {
    console.warn(`Firestore: student listener for "${studentId}" failed:`, err)
  })
}

export function unsubscribeStudent(studentId) {
  if (_studentListeners[studentId]) {
    _studentListeners[studentId]()
    delete _studentListeners[studentId]
  }
  delete _studentCache[studentId]
  delete _studentWriteQueues[studentId]
  delete _studentLastWritten[studentId]
}

// --- Broadcast system for global notifications ---
let _broadcastListeners = []
let _seenBroadcasts = new Set()
let _broadcastReady = false

export function onBroadcast(fn) {
  _broadcastListeners.push(fn)
  return () => { _broadcastListeners = _broadcastListeners.filter(f => f !== fn) }
}

/**
 * "Ana finished Reading Quiz 3" toasts, in one shared document.
 *
 * Appends rather than read-modify-write: a class submitting together used to
 * overwrite each other's messages, and every submission read the document
 * first. Old messages are pruned occasionally instead of on every send.
 */
export async function sendBroadcast(message) {
  const id = Date.now() + '-' + Math.random().toString(36).slice(2, 8)
  const ref = doc(db, 'appData', 'broadcasts')
  _seenBroadcasts.add(id)
  const entry = { id, message, ts: Date.now() }
  try {
    await updateDoc(ref, { messages: arrayUnion(entry) })
  } catch {
    // The document may not exist yet.
    try { await setDoc(ref, { messages: [entry] }, { merge: true }) } catch (e) { console.warn('Broadcast send failed:', e) }
  }
  // Roughly one in ten sends tidies up; messages older than a minute are dead.
  if (Math.random() < 0.1) {
    try {
      await runTransaction(db, async (tx) => {
        const snap = await tx.get(ref)
        const messages = snap.exists() ? (snap.data().messages || []) : []
        const cutoff = Date.now() - 60000
        const recent = messages.filter((m) => m && m.ts > cutoff)
        if (recent.length !== messages.length) tx.set(ref, { messages: recent })
      })
    } catch { /* tidying is best-effort */ }
  }
}

let _broadcastUnsub = null

function stopBroadcastListener() {
  if (_broadcastUnsub) {
    try { _broadcastUnsub() } catch { /* already gone */ }
    _broadcastUnsub = null
  }
}

function startBroadcastListener() {
  stopBroadcastListener()
  const ref = doc(db, 'appData', 'broadcasts')
  _broadcastUnsub = onSnapshot(ref, (snap) => {
    if (!snap.exists()) return
    if (snap.metadata.hasPendingWrites) return
    const messages = snap.data().messages || []
    const cutoff = Date.now() - 30000
    for (const m of messages) {
      if (m.ts < cutoff) continue
      if (_seenBroadcasts.has(m.id)) continue
      _seenBroadcasts.add(m.id)
      if (_broadcastReady) {
        for (const fn of _broadcastListeners) {
          try { fn(m.message) } catch {}
        }
      }
    }
  }, (err) => {
    console.warn('Broadcast listener failed:', err)
  })
  setTimeout(() => { _broadcastReady = true }, 2000)
}

// ============================================================
// LEADERBOARD + QUIZ STATS (maintained by the onStudentDataWrite function)
//
// These are small, per-student documents grouped into tiny collections, so
// subscribing is cheap and Firestore pushes only the entry that changed -
// unlike the shared appData chunks, where any write sends the whole document
// to every listener. This is what makes leaderboards and percentiles update
// instantly without reintroducing fanout.
//
// Subscriptions attach lazily on first read and notify on update, so callers
// stay synchronous and components re-render through the existing change
// notification.
// ============================================================
const _lbCache = {}
const _lbUnsub = {}
const _qsCache = {}
const _qsUnsub = {}

export function subscribeLeaderboard(classId) {
  if (!classId || _lbUnsub[classId]) return
  try {
    _lbUnsub[classId] = onSnapshot(
      collection(db, 'leaderboards', classId, 'entries'),
      (snap) => {
        _lbCache[classId] = snap.docs.map((d) => d.data())
        notifyChange()
      },
      (err) => console.warn(`Leaderboard listener for class ${classId} failed:`, err)
    )
  } catch (e) {
    console.warn('Failed to subscribe to leaderboard:', e)
  }
}

/** @returns {Array|null} null means "not loaded yet" - callers should fall back. */
export function getLeaderboardCache(classId) {
  return _lbCache[classId] || null
}

export function subscribeQuizStats(quizSetId) {
  if (!quizSetId || _qsUnsub[quizSetId]) return
  try {
    _qsUnsub[quizSetId] = onSnapshot(
      collection(db, 'quizStats', quizSetId, 'attempts'),
      (snap) => {
        _qsCache[quizSetId] = snap.docs.map((d) => d.data())
        notifyChange()
      },
      (err) => console.warn(`Quiz stats listener for ${quizSetId} failed:`, err)
    )
  } catch (e) {
    console.warn('Failed to subscribe to quiz stats:', e)
  }
}

/** @returns {Array|null} null means "not loaded yet". */
export function getQuizStatsCache(quizSetId) {
  return _qsCache[quizSetId] || null
}

/**
 * Every filed attempt at one quiz, read once.
 *
 * The rows carry a mark and a time and no answers, so this says how a class
 * did without saying what anybody put - which is what lets a parent read it.
 * @returns {Promise<Array<{studentId: string, score: number, total: number, pct: number, seconds: number}>>}
 */
export async function loadQuizStats(quizSetId) {
  if (!quizSetId) return []
  try {
    const snap = await getDocs(collection(db, 'quizStats', quizSetId, 'attempts'))
    return snap.docs.map((d) => d.data())
  } catch (e) {
    console.warn(`Firestore: could not read stats for ${quizSetId}:`, e)
    return []
  }
}

/**
 * Records which teaching groups a student is in, for the rules to read.
 *
 * The rules decide whether a teacher may open a child's work by reading this,
 * and only an admin may write it. It is deliberately not a field on the
 * student's own record: that record is rewritten whole by the child's browser
 * every time they answer a question, so a field there would be wiped by an
 * older tab - and a child who worked out what it was for could drop their own
 * group and vanish from their teacher's dashboard.
 *
 * Never throws: a failed write leaves the mapping stale until the nightly
 * reconcile, which is better than failing the change the admin just made.
 */
export async function writeStudentGroups(studentId, groupIds) {
  if (!studentId) return false
  try {
    await setDoc(doc(db, 'studentGroups', String(studentId)), {
      groupIds: [...new Set((groupIds || []).map(String))].sort(),
      updatedAt: Date.now(),
    })
    return true
  } catch (e) {
    console.warn(`Firestore: could not record groups for ${studentId}:`, e?.code || e)
    return false
  }
}

// ------------------------------------------------------------
// Questions a student has asked their teacher
//
// "Ask my teacher" used to flag a card inside the student's own record, where
// no teacher ever saw it - there was no screen that read them, and finding
// them would have meant opening three hundred records. A question is its own
// document now: the teachers of that child's classes can list them, and the
// answer finds its way back to the top of the child's dashboard.
// ------------------------------------------------------------
const ASKED = 'askedQuestions'

/**
 * Files a question for the student's teachers.
 * @param {object} ask what was asked, including studentId and groupIds
 * @returns {Promise<string|null>} the id, or null if it could not be filed
 */
export async function askTeacher(ask) {
  try {
    const id = `ask-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    await setDoc(doc(db, ASKED, id), packNested({
      ...ask,
      id,
      status: 'open',
      seenByStudent: true,     // they are looking at it as they ask
      askedAt: new Date().toISOString(),
    }))
    return id
  } catch (e) {
    console.warn('Firestore: could not send that question to the teacher:', e?.code || e)
    return null
  }
}

/** One student's questions, newest first. */
export async function loadAskedForStudent(studentId) {
  if (!studentId) return []
  try {
    const { query, where, orderBy } = await import('firebase/firestore')
    const snap = await getDocs(query(collection(db, ASKED),
      where('studentId', '==', String(studentId)), orderBy('askedAt', 'desc')))
    return snap.docs.map((d) => unpackNested(d.data()))
  } catch (e) {
    console.warn('Firestore: could not read your questions:', e?.code || e)
    return []
  }
}

/**
 * Every question asked by the students of this teacher's classes, newest first.
 *
 * Asked of the server rather than of Firestore. To serve a query Firestore has
 * to satisfy itself from the query's own filters that every document it could
 * return is allowed, and "the classes on this question overlap the classes in
 * your token" is not something it can prove that way. Reading one question and
 * answering it still go straight to Firestore, where a rule has the document in
 * hand and can decide.
 */
export async function loadAskedForClasses() {
  try {
    const { authedFetch, FUNCTIONS_BASE } = await import('./auth.js')
    const res = await authedFetch(`${FUNCTIONS_BASE}/teacherQuestions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) {
      console.warn('Could not read the questions for your classes:', data?.error)
      return []
    }
    return (data.questions || []).map((q) => unpackNested(q))
  } catch (e) {
    console.warn('Could not reach the server for your questions:', e)
    return []
  }
}

/** A teacher's reply. Only the answer, its time and the status may move. */
export async function answerAsked(askId, answer) {
  try {
    await updateDoc(doc(db, ASKED, askId), {
      answer: packNested(answer),
      status: 'answered',
      answeredAt: new Date().toISOString(),
      // A question is filed as already seen - the child is looking at it as
      // they ask. From the moment it is answered the unseen thing is the
      // answer, and leaving this alone meant the mark never came back on:
      // a reply arrived and nothing anywhere said so.
      seenByStudent: false,
    })
    return true
  } catch (e) {
    console.error('Firestore: could not save that answer:', e?.code || e)
    return false
  }
}

/** The student has read it, so it stops shouting from their dashboard. */
export async function markAskedSeen(askId) {
  try {
    await updateDoc(doc(db, ASKED, askId), { seenByStudent: true })
    return true
  } catch (e) {
    console.warn('Firestore: could not mark that question read:', e?.code || e)
    return false
  }
}

// ------------------------------------------------------------
// Guided writing sessions
//
// What the coach said, which sparks were taken, and how many turns are spent.
// Kept here rather than in the student's record for two reasons: a record
// already outgrew the 1 MiB a Firestore document allows once this term, and a
// cap that lives only in the browser is no cap at all - a child who reloaded
// the page would be handed five fresh turns.
// ------------------------------------------------------------
const WRITING_SESSIONS = 'writingSessions'

/** One session's id: this student, this paper, this question. */
export function writingSessionId(studentId, quizSetId, questionIndex) {
  return `${studentId}_${quizSetId}_${questionIndex}`
}

/** @returns {Promise<object|null>} */
export async function loadWritingSession(id) {
  if (!id) return null
  try {
    const snap = await getDoc(doc(db, WRITING_SESSIONS, id))
    return snap.exists() ? unpackNested(snap.data()) : null
  } catch (e) {
    console.warn('Firestore: could not read the writing session:', e?.code || e)
    return null
  }
}

/**
 * Writes the session. Never throws: losing a coach turn must not cost a child
 * the sentence they were in the middle of.
 */
export async function saveWritingSession(id, session) {
  if (!id) return false
  try {
    await setDoc(doc(db, WRITING_SESSIONS, id), packNested({
      ...session,
      updatedAt: new Date().toISOString(),
    }))
    return true
  } catch (e) {
    console.warn('Firestore: could not save the writing session:', e?.code || e)
    return false
  }
}

/** Every session for one paper, for the teacher marking it. */
export async function loadWritingSessionsForAttempt(studentId, quizSetId) {
  try {
    const { query, where } = await import('firebase/firestore')
    const snap = await getDocs(query(collection(db, WRITING_SESSIONS),
      where('studentId', '==', String(studentId)),
      where('quizSetId', '==', String(quizSetId))))
    return snap.docs.map((d) => unpackNested(d.data()))
  } catch (e) {
    console.warn('Firestore: could not read the writing sessions:', e?.code || e)
    return []
  }
}

// ------------------------------------------------------------
// The library's peer works
//
// One document per published piece. A piece of writing with its marking runs
// to thousands of words, and the shared documents are already near the size
// Firestore allows - the student records hit that ceiling once this term.
// ------------------------------------------------------------
const LIBRARY_WORKS = 'libraryWorks'

/** Puts a marked piece on the shelf. @returns {Promise<string|null>} its id */
export async function publishLibraryWork(work) {
  try {
    const id = work.id || `work-${work.attemptId || Date.now()}-${work.questionIndex ?? 0}`
    await setDoc(doc(db, LIBRARY_WORKS, id), packNested({ ...work, id }))
    return id
  } catch (e) {
    console.error('Firestore: could not publish to the library:', e?.code || e)
    return null
  }
}

/** Everything on the shelf, newest first. */
export async function loadLibraryWorks() {
  try {
    const snap = await getDocs(collection(db, LIBRARY_WORKS))
    return snap.docs
      .map((d) => unpackNested(d.data()))
      .sort((a, b) => String(b.publishedAt || '').localeCompare(String(a.publishedAt || '')))
  } catch (e) {
    console.warn('Firestore: could not read the library:', e?.code || e)
    return []
  }
}

/** Takes a piece back off the shelf. */
export async function unpublishLibraryWork(id) {
  try {
    await deleteDoc(doc(db, LIBRARY_WORKS, String(id)))
    return true
  } catch (e) {
    console.warn('Firestore: could not unpublish that piece:', e?.code || e)
    return false
  }
}

// ------------------------------------------------------------
// The library's books
//
// A book is one small document for what it is, plus one document per chapter
// for the text of it.
//
// It cannot go in the shared content the way the reading list does. That
// document is loaded in full by every student on every sign-in, and it has
// already been refused a single new field this term for being over
// Firestore's index ceiling - a novel in it would take the whole app down,
// not just the books. Splitting the chapters out again is for the same
// reason one step down: a 300-page book is past the 1 MB a document holds,
// and a child reading chapter three should not be made to fetch chapter
// thirty.
//
// So the shelf costs one read and the chapter being read costs one more.
// ------------------------------------------------------------
const LIBRARY_BOOKS = 'libraryBooks'
const BOOK_CHAPTERS = 'chapters'

/** Firestore takes 500 writes in a batch; a book is written in runs of this. */
const BATCH_LIMIT = 400

/**
 * Puts a book on the shelf: the record of it, and all its chapters.
 *
 * The chapters go first and the book record last. Written the other way
 * round, a part-written book - a dropped connection halfway through a
 * 40-chapter novel - would appear on every child's shelf advertising
 * chapters that were not there. This way the worst case is some orphaned
 * chapter documents nobody can reach, which costs a little storage and
 * nothing else.
 *
 * @param {object} book the record: id, title, author, yearBand, startDate,
 *   chapterCount, cover, and a chapters index of {n, title, words, pages}
 * @param {Array<{n: number, title: string, paragraphs: string[]}>} chapters
 * @returns {Promise<string|null>} the book's id, or null if it did not save
 */
export async function saveLibraryBookDoc(book, chapters) {
  const id = String(book?.id || `book-${Date.now()}`)
  try {
    const list = Array.isArray(chapters) ? chapters : []
    for (let i = 0; i < list.length; i += BATCH_LIMIT) {
      const batch = writeBatch(db)
      for (const ch of list.slice(i, i + BATCH_LIMIT)) {
        const n = Math.floor(Number(ch?.n) || 0)
        if (n < 1) continue
        batch.set(doc(db, LIBRARY_BOOKS, id, BOOK_CHAPTERS, String(n)), {
          n,
          title: String(ch.title || `Chapter ${n}`),
          // Stored as an array of paragraphs rather than one blob of HTML:
          // the reader lays them out into pages itself, and a paragraph is
          // the unit it lays out. Joining them here would mean splitting
          // them again on every open, by guessing where they had been.
          paragraphs: (ch.paragraphs || []).map((p) => String(p)),
        })
      }
      await batch.commit()
    }
    await setDoc(doc(db, LIBRARY_BOOKS, id), { ...book, id })
    return id
  } catch (e) {
    console.error('Firestore: could not save that book:', e?.code || e)
    return null
  }
}

/** Every book on the shelf. The records only - no chapter text. */
export async function loadLibraryBooks() {
  try {
    const snap = await getDocs(collection(db, LIBRARY_BOOKS))
    return snap.docs
      .map((d) => d.data())
      .sort((a, b) => String(a.startDate || '').localeCompare(String(b.startDate || '')))
  } catch (e) {
    console.warn('Firestore: could not read the book shelf:', e?.code || e)
    return []
  }
}

/** One chapter's text. @returns {Promise<object|null>} */
export async function loadBookChapter(bookId, n) {
  try {
    const snap = await getDoc(
      doc(db, LIBRARY_BOOKS, String(bookId), BOOK_CHAPTERS, String(Math.floor(Number(n) || 0))))
    return snap.exists() ? snap.data() : null
  } catch (e) {
    console.warn('Firestore: could not read that chapter:', e?.code || e)
    return null
  }
}

/**
 * Takes a book off the shelf, chapters and all.
 *
 * The record goes first here, which is the opposite of the write order and
 * for the same reason: whichever half fails, no child is left looking at a
 * book whose chapters have gone.
 */
export async function deleteLibraryBookDoc(bookId) {
  const id = String(bookId)
  try {
    await deleteDoc(doc(db, LIBRARY_BOOKS, id))
    const snap = await getDocs(collection(db, LIBRARY_BOOKS, id, BOOK_CHAPTERS))
    for (let i = 0; i < snap.docs.length; i += BATCH_LIMIT) {
      const batch = writeBatch(db)
      for (const d of snap.docs.slice(i, i + BATCH_LIMIT)) batch.delete(d.ref)
      await batch.commit()
    }
    return true
  } catch (e) {
    console.warn('Firestore: could not remove that book:', e?.code || e)
    return false
  }
}

/** Drops all aggregate subscriptions (called on sign-out). */
export function unsubscribeAggregates() {
  for (const k of Object.keys(_lbUnsub)) {
    try { _lbUnsub[k]() } catch { /* already gone */ }
    delete _lbUnsub[k]
    delete _lbCache[k]
  }
  for (const k of Object.keys(_qsUnsub)) {
    try { _qsUnsub[k]() } catch { /* already gone */ }
    delete _qsUnsub[k]
    delete _qsCache[k]
  }
}


/** Most recent parent notifications (teachers only). */
export async function loadParentNotifications(max = 100) {
  const { query, orderBy, limit } = await import('firebase/firestore')
  const snap = await getDocs(query(collection(db, 'parentNotifications'), orderBy('createdAt', 'desc'), limit(max)))
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }))
}

/** Removes a student's own document (called when the account is deleted). */
export async function deleteStudentFirestore(studentId) {
  delete _studentCache[studentId]
  delete _studentLastWritten[studentId]
  try {
    await deleteDoc(doc(db, 'studentData', String(studentId)))
  } catch (e) {
    console.warn(`Firestore: could not delete student "${studentId}":`, e)
  }
}

/**
 * Watches this account's session. One device per account: signing in somewhere
 * else replaces the recorded session id, and whichever device still holds the
 * old one signs itself out.
 *
 * @param {string} userId
 * @param {string} sessionId the id this device was given at sign-in
 * @param {() => void} onReplaced called once, when a newer sign-in takes over
 * @returns {() => void} stop watching
 */
export function watchSession(userId, sessionId, onReplaced) {
  if (!userId || !sessionId) return () => {}
  let done = false
  const unsub = onSnapshot(
    doc(db, 'sessions', String(userId)),
    (snap) => {
      if (done || !snap.exists()) return
      const current = snap.data().sessionId
      if (current && current !== sessionId) {
        done = true
        unsub()
        onReplaced()
      }
    },
    (e) => console.warn('Session watch failed:', e?.code || e),
  )
  return () => { done = true; unsub() }
}
