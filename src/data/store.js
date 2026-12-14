// ============================================================
// DATA STORE
// All app data lives here. Uses localStorage for persistence.
// Structure:
//   organisations:   { [orgId]: { name, teacherId } }
//   teachers:        { [teacherId]: { name, orgId } }
//   students:        { [studentId]: { name, orgId, coinsSpent, tokens, avatar, unlockedAvatars[] } }
//   classes:         { [classId]: { name, orgId, teacherId, studentIds[] } }
//   eventTemplates:  [ { id, name, orgId } ]
//   testEvents:      [ { id, classId, name, date, templateId? } ]
//   scores:          [ { id, studentId, classId, testEventId, value, date } ]
//   shopItems:       [ { id, name, price, icon, category, orgId } ]
//   shopCategories:  [ { id, name, orgId } ]
//   purchases:       [ { id, studentId, itemId, itemName, price, date, status } ]
//
// Coins = total score points across all classes - coinsSpent
// Tokens = awarded by teachers only (separate currency)
//
// Ranking: when a testEvent has a templateId, rank against ALL scores
//          from ALL events with that templateId. Otherwise rank within
//          just that event's scores.
// ============================================================

import { extractAndStoreImages, findImageRefs, deleteImages } from './imageStore.js'
import { pickSolutionVideo } from '../utils/video.js'
import { planImport, applyAiSplit, mergeCloze, describeCoverage } from '../utils/cleverspaceImport.js'
import { writeStudentGroups, askTeacher, loadAskedForStudent, loadAskedForClasses, answerAsked, markAskedSeen } from './firebase.js'
import { getFirestoreCache, saveToFirestore, isDataReady, onDataChange, onBroadcast, sendBroadcast, loadStudentFirestore, saveStudentFirestore, isStudentDataReady, getStudentCache, getStudentDataKeys, getStudentProfileKeys, subscribeLeaderboard, getLeaderboardCache, subscribeQuizStats, getQuizStatsCache, preloadStudents, getAllStudentCaches, deleteStudentFirestore, ensureQuizSetsLoaded, refreshQuizSet, loadAiExplanations, saveAiExplanation, deleteAiExplanations, clearAiExplanationCache, archiveSubmission, saveAttemptDraft, findArchivedPapers, loadArchivedSubmissions, loadAttemptDrafts, scheduleLocalMirror, getContact, saveContact, loadContacts } from './firebase.js'
import { initRefusal, profileSeed } from './writeGuard.js'
import { questionCorrectness } from './classStats.js'
import { teacherScope, classInScope, studentInScope } from './teacherScope.js'
import * as SA from './shortAnswer.js'
import { CHAPTER_TOKENS } from './bookReader.js'

export { onDataChange, onBroadcast, sendBroadcast, loadContacts, isDataReady }

const STORAGE_KEY = 'leaderboard_data'

function buildData(data) {
  if (data) {
    if (!data.organisations) data.organisations = {}
    if (!data.teachers) data.teachers = {}
    if (!data.students) data.students = {}
    if (!data.classes) data.classes = {}
    if (!data.scores) data.scores = []
    if (!data.testEvents) data.testEvents = []
    if (!data.eventTemplates) data.eventTemplates = []
    if (!data.shopItems) data.shopItems = []
    if (!data.shopCategories) data.shopCategories = []
    if (!data.purchases) data.purchases = []
    if (!data.avatarPool) data.avatarPool = []
    for (const cat of data.shopCategories) { if (!cat.groups) cat.groups = [] }
    for (const item of data.shopItems) { if (!item.group) item.group = '' }
    // Migrate unlockedAvatars from plain URLs to {url, rarity} objects, add stars field
    for (const id of Object.keys(data.students || {})) {
      const s = data.students[id]
      if (s.unlockedAvatars && s.unlockedAvatars.length > 0 && typeof s.unlockedAvatars[0] === 'string') {
        s.unlockedAvatars = s.unlockedAvatars.map((url) => ({ url, rarity: 'common', stars: 1 }))
      }
      if (s.unlockedAvatars) {
        for (const av of s.unlockedAvatars) { if (!av.stars) av.stars = 1 }
      }
    }
    // Migrate old students: rewardPoints -> tokens, add coinsSpent
    for (const id of Object.keys(data.students || {})) {
      const s = data.students[id]
      if (s.rewardPoints !== undefined) {
        s.tokens = s.rewardPoints
        delete s.rewardPoints
      }
      if (s.tokens === undefined) s.tokens = 0
      if (s.coinsSpent === undefined) s.coinsSpent = 0
      if (!s.avatar) s.avatar = null
      if (!s.unlockedAvatars) s.unlockedAvatars = []
      if (s.approved === undefined) s.approved = true
      if (s.archived === undefined) s.archived = false
      delete s.coins
    }
    for (const id of Object.keys(data.classes || {})) {
      const c = data.classes[id]
      if (c.yearGroup === undefined) c.yearGroup = ''
      c.studentIds = c.studentIds.filter(sid => !!data.students[sid])
    }
    // Migrate old scores: add testEventId if missing
    for (const sc of data.scores) {
      if (!sc.testEventId) sc.testEventId = null
    }
    if (!data.topics) data.topics = []
    if (!data.quizzes) data.quizzes = []
    if (!data.quizAttempts) data.quizAttempts = []
    if (!data.importedQuizSets) data.importedQuizSets = []
    if (!data.unassignedQuestions) data.unassignedQuestions = []
    if (!data.courses) data.courses = []
    if (!data.homeworkAttempts) data.homeworkAttempts = []
    for (const q of data.quizzes) {
      if (q.timeLimit === undefined) q.timeLimit = 10
    }
    data.topics.forEach((t, i) => { if (t.order === undefined) t.order = i; if (!t.term) t.term = '' })
    for (const id of Object.keys(data.organisations || {})) {
      const o = data.organisations[id]
      if (o.activeTerm === undefined) o.activeTerm = 'T1'
      if (o.logo === undefined) o.logo = null
    }
    // Clean up orphaned orgs (no matching teacher)
    const orgIds = Object.keys(data.organisations)
    if (orgIds.length > 1) {
      for (const id of orgIds) {
        const o = data.organisations[id]
        if (o.teacherId && !data.teachers[o.teacherId]) {
          delete data.organisations[id]
        }
      }
    }
    for (const ev of data.testEvents) {
      if (ev.term === undefined) ev.term = ''
      if (ev.week === undefined) ev.week = ''
    }
    for (const c of (data.courses || [])) {
      if (c.term === undefined) c.term = ''
    }
    if (!data.homeworkStarts) data.homeworkStarts = []
    if (!data.shopPools) data.shopPools = []
    if (!data.lootChestPool) data.lootChestPool = []
    if (!data.voucherConfig) data.voucherConfig = {}
    if (!data.battlegroundsData) data.battlegroundsData = { wagers: [] }
    // The tiers were once named differently. Only the names that no longer exist
    // are translated, so this can run on every load without changing anything
    // twice — which the old version did: it also mapped rare to super-rare and
    // legendary to mythic, and its "already done" flag was never among the keys
    // written to the cloud. Every load promoted every rare and every legendary
    // avatar a tier, in the pool and in the collections students hold.
    const RETIRED_RARITY = { uncommon: 'rare', ultra: 'legendary' }
    for (const av of data.avatarPool) {
      if (RETIRED_RARITY[av.rarity]) av.rarity = RETIRED_RARITY[av.rarity]
    }
    for (const id of Object.keys(data.students || {})) {
      const s = data.students[id]
      for (const a of (s.unlockedAvatars || [])) {
        if (RETIRED_RARITY[a.rarity]) a.rarity = RETIRED_RARITY[a.rarity]
      }
    }
    // Seed tokensEarned from current tokens
    for (const id of Object.keys(data.students || {})) {
      const s = data.students[id]
      if (s.tokensEarned === undefined) s.tokensEarned = s.tokens || 0
      if (!s.unlockedLoot) s.unlockedLoot = []
      if (s.battlegroundsApproved === undefined) s.battlegroundsApproved = true
      if (s.battlegroundsLastActive === undefined) s.battlegroundsLastActive = null
    }
    if (!data.writingMarks) data.writingMarks = []
    if (!data.shortAnswerMarks) data.shortAnswerMarks = []
    if (!data.dojoCards) data.dojoCards = []
    if (!data.dojoClones) data.dojoClones = []
    if (!data.dojoKills) data.dojoKills = {}
    if (!data.questionReports) data.questionReports = []
    if (!data.explanationReports) data.explanationReports = []
    if (!data.vocabBank) data.vocabBank = []
    if (!data.smsLog) data.smsLog = []
    if (!data.notificationPrefs) data.notificationPrefs = {}
    for (const id of Object.keys(data.students || {})) {
      const s = data.students[id]
    }
    if (!data.quizFolders) data.quizFolders = []
    if (!data.leaderboardSnapshots) data.leaderboardSnapshots = []
    for (const id of Object.keys(data.students || {})) {
      const s = data.students[id]
      if (s.bonusCoins === undefined) s.bonusCoins = 0
    }
    return data
  }
  return { organisations: {}, teachers: {}, students: {}, classes: {}, scores: [], testEvents: [], eventTemplates: [], shopItems: [], shopCategories: [], purchases: [], avatarPool: [], topics: [], quizzes: [], quizAttempts: [], importedQuizSets: [], courses: [], homeworkAttempts: [], homeworkStarts: [], shopPools: [], lootChestPool: [], voucherConfig: {}, battlegroundsData: { wagers: [] }, questionReports: [], explanationReports: [], quizFolders: [], leaderboardSnapshots: [], writingMarks: [], shortAnswerMarks: [], vocabBank: [], smsLog: [], notificationPrefs: {} }
}

// --- loadData cache ---------------------------------------------------------
// buildData() runs ~20 full passes over every collection. It used to run on
// every one of the 200+ accessor calls below. The migrations are idempotent
// and mutate in place, so we memoise the result and only rebuild when the
// underlying source actually changes:
//   - Firestore mode: the _cache object is mutated in place by snapshot
//     handlers, which always call notifyChange() -> _dataVersion bumps.
//   - localStorage mode: the raw serialised string is the identity.
let _ldCache = null
let _ldSource = null
let _ldVersion = -1
let _dataVersion = 0

onDataChange(() => { _dataVersion++ })

/** Invalidate the memoised store snapshot (exported for tests/debugging). */
export function invalidateDataCache() {
  _ldCache = null
  _ldSource = null
  _ldVersion = -1
}

function loadData() {
  const ready = isDataReady()
  let source
  if (ready) {
    source = getFirestoreCache()
  } else {
    try { source = localStorage.getItem(STORAGE_KEY) } catch { source = null }
  }

  if (_ldCache !== null && _ldSource === source && _ldVersion === _dataVersion) {
    return _ldCache
  }

  if (!source) {
    // No data yet - hand back a fresh empty shape each time, as before.
    _ldCache = null
    _ldSource = null
    return buildData(null)
  }

  const raw = ready ? source : JSON.parse(source)
  const data = buildData(raw)
  _ldCache = data
  _ldSource = source
  _ldVersion = _dataVersion
  return data
}

function saveData(data) {
  data._savedAt = Date.now()
  if (isDataReady()) {
    // Firestore is the source of truth; the localStorage copy is only an
    // offline fallback, so write it in the background rather than
    // re-serialising ~4 MB on every save.
    scheduleLocalMirror(data)
  } else {
    // Offline/local mode: localStorage *is* the store - persist immediately.
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(data)) } catch { /* quota exceeded or restricted */ }
  }
  // Writes can introduce records that predate a migration (e.g. a newly
  // created student missing a field a later migration adds), so invalidate
  // and let the next read re-migrate. Reads vastly outnumber writes, which
  // is where the redundant sweeps actually were.
  _dataVersion++
  if (isDataReady()) saveToFirestore(data)
}

// --- Per-Student Data Helpers ---

const _studentLocalCache = {}

/** Drops this tab's per-student cache, so a new sign-in starts clean. */
export function clearStudentLocalCache() {
  for (const id of Object.keys(_studentLocalCache)) delete _studentLocalCache[id]
}

function loadStudentData(studentId) {
  if (!studentId) return null
  if (isStudentDataReady(studentId)) {
    return getStudentCache(studentId)
  }
  if (_studentLocalCache[studentId]) return _studentLocalCache[studentId]
  return null
}

/**
 * Whether this student's own record has actually arrived on this device.
 *
 * It matters because of what happens when it has not. getStudentArray falls
 * back to the old shared array, which is empty for every migrated student, so
 * an unloaded record and a student who has done nothing look exactly alike. A
 * screen drawn in that moment told students they had not started papers they
 * had finished - and clicking one then found the attempt a moment later and
 * called the paper sealed.
 */
export function studentRecordReady(studentId) {
  if (!studentId) return false
  return isStudentDataReady(studentId) || !!_studentLocalCache[studentId]
}

// Firestore refuses a document over 1 MiB, and the refusal is quiet: the
// hand-in never joins the student's record while the archive copy, a separate
// small document, lands fine. The paper then reads as never sat - only the
// first module unlocks, and opening it finds the archived copy and says they
// have already submitted. Two students' records passed the ceiling and nine
// hand-ins were lost that way.
//
// Revision cards were 84% of the weight, because each one stored a whole copy
// of its question - a reading passage of 53 KB, copied again into every card
// from that paper. And the copy was never read: withLiveQuestion replaces it
// with the question as it stands in the quiz set, on every path that serves a
// card. So the copy is dropped, which costs nothing and no card is ever lost.
const SAFE_RECORD_BYTES = 800000

/**
 * Drops the stored copy of each card's question, keeping the card.
 *
 * A card carries its paper and its question's id, which is how the hall finds
 * the question to ask - the stored copy is only ever overwritten by it. A
 * custom card has no paper to find it in, so that copy stays.
 */
function compactStoredCards(sData) {
  const cards = Array.isArray(sData.dojoCards) ? sData.dojoCards : []
  let dropped = 0
  for (const card of cards) {
    if (!card || !card.question || isCustomCard(card)) continue
    if (!card.questionId && !(card.questionIndex >= 0)) continue
    // A word of the question is kept so a card can still be listed and searched
    // if its paper is ever withdrawn.
    if (!card.questionSnippet) {
      const text = String(card.question.text || card.question.prompt || '')
      card.questionSnippet = text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180)
    }
    delete card.question
    dropped += 1
  }
  if (dropped) {
    console.info(`store: ${dropped} revision card(s) now point at their question instead of copying it`)
  }
}

/**
 * Saves a student's record.
 *
 * `changedKeys` is this function's caller saying which top-level keys it
 * touched. Passed on, it becomes a write that names those fields and leaves
 * every other key on the server alone; left out, the whole document is
 * replaced as it always was. Every helper below knows its own key, so the
 * list is nearly always available.
 *
 * It is a claim, not a check - a caller that names one key and changes two
 * would write one of them. That is why mutateStudentArray, which makes fifty
 * of these calls, hands the mutating function only its own array.
 */
function saveStudentData(studentId, sData, changedKeys) {
  if (!studentId) return
  compactStoredCards(sData)
  if (JSON.stringify(sData).length > SAFE_RECORD_BYTES) {
    // Compacting is the whole of the remedy. If a record is still too big,
    // say so loudly rather than quietly dropping any part of a student's work.
    console.error(`store: ${studentId}'s record is ${JSON.stringify(sData).length} bytes, `
      + `over the ${SAFE_RECORD_BYTES} it should stay inside. Nothing has been removed.`)
  }
  sData._savedAt = Date.now()
  _studentLocalCache[studentId] = sData
  if (isDataReady()) saveStudentFirestore(studentId, sData, changedKeys)
}

/**
 * Re-reads every quiz this student touches, and re-marks their work against it.
 *
 * Quizzes used to be downloaded once and kept, so a teacher's correction - a
 * fixed answer key most of all - never reached a student who already had the
 * paper, and their attempt stayed marked against the old key. Every set the
 * student can reach is re-read at sign-in instead. Their answers are never
 * touched; only the marks are worked out again from them.
 */
export async function syncStudentQuizSets(studentId) {
  if (!studentId) return 0
  const data = loadData()
  const ids = new Set()
  const classIds = Object.entries(data.classes || {})
    .filter(([, cls]) => (cls.studentIds || []).includes(studentId))
    .map(([id]) => id)
  for (const course of data.courses || []) {
    if (!classIds.includes(course.classId)) continue
    if (!courseIncludesStudent(course, studentId)) continue
    for (const mod of course.modules || []) for (const id of mod.quizSetIds || []) ids.add(id)
  }
  for (const key of ['homeworkAttempts', 'homeworkRedos', 'homeworkProgress']) {
    for (const a of getStudentArray(studentId, key)) if (a?.quizSetId) ids.add(a.quizSetId)
  }
  for (const card of getStudentArray(studentId, 'dojoCards')) if (card?.sourceId) ids.add(card.sourceId)
  const wanted = [...ids]
  // Fetch the ones missing entirely, then refresh the rest: a set already in
  // hand may have been edited since it was downloaded.
  const added = await ensureQuizSetsLoaded(wanted)
  await Promise.all(wanted.map((id) => refreshQuizSet(id)))
  remarkStudentWork(studentId)
  return added
}

/**
 * Re-marks this student's submitted work against the quizzes as they now
 * stand, keeping every answer they gave.
 *
 * A teacher who fixes a wrong answer key expects the marks to follow, without
 * anyone re-sitting anything. Scores that have not moved are left alone, so
 * this writes nothing in the ordinary case.
 * @returns {number} how many attempts changed
 */
export function remarkStudentWork(studentId) {
  if (!studentId) return 0
  const data = loadData()
  const sets = new Map((data.importedQuizSets || []).map((s) => [s.id, s]))
  let changed = 0

  for (const key of ['homeworkAttempts', 'homeworkRedos']) {
    const updates = []
    for (const attempt of getStudentArray(studentId, key)) {
      const set = sets.get(attempt.quizSetId)
      if (!set || !Array.isArray(attempt.answers)) continue
      const { score, total } = rescoreAttempt(set, attempt)
      const pending = countWritingPending(set, attempt)
      if (score === attempt.score && total === attempt.total && pending === attempt.writingPending) continue
      updates.push({ id: attempt.id, score, total, pending })
    }
    if (!updates.length) continue
    changed += updates.length
    mutateStudentArray(studentId, key, (arr) => {
      for (const u of updates) {
        const a = arr.find((x) => x.id === u.id)
        if (!a) continue
        a.score = u.score
        a.total = u.total
        a.writingPending = u.pending
        a.remarkedAt = new Date().toISOString()
        // The help they read argued for the old answer. Their own explanations
        // and the tokens they earned stay; the borrowed reasoning goes.
        if (a.reviewState?.chats) {
          const chats = {}
          for (const [k, chat] of Object.entries(a.reviewState.chats)) {
            const { help, panel, loading, ...keep } = chat || {}
            chats[k] = keep
          }
          a.reviewState = { ...a.reviewState, chats }
        }
      }
    })
  }
  if (changed) console.info(`store: re-marked ${changed} attempt(s) for student ${studentId} against the current answer keys`)
  return changed
}

/**
 * Makes sure a student's record exists and carries a profile, and NOTHING else.
 *
 * This function emptied Olivia's record at 07:07 on 27 Nov, and it is worth
 * being exact about how, because it reads as harmless.
 *
 * It used to rebuild a record from the shared legacy arrays whenever the one it
 * loaded had no `_migrated` marker. Two things made that fatal. The load
 * returned {} for a FAILED read as well as for a student with no document, so a
 * moment of no connection looked exactly like an un-migrated student. And
 * buildData() manufactures an empty array for every one of those legacy keys on
 * every load, so the rebuild copied `[]` into each of them - while any key the
 * shared shape does not mention, `profile` and `attemptResets` among them, was
 * simply absent from the rebuilt record and therefore deleted by the write.
 * 189 dojo cards, 44 attempts and 34 question reports went to nothing, and the
 * write guard could not help because its own read had failed too.
 *
 * The backfill is gone. It could not do anything useful any more even in
 * principle: the migration finished long ago and appData/core holds none of
 * those 17 arrays today - checked, all absent - so the only record it could
 * ever produce now is an empty one. What is left only ever ADDS to the record
 * that was loaded, which is the property that makes this safe to run on every
 * login, which is what App.jsx does.
 *
 * @param {string} studentId
 * @returns {Promise<object|null>} the record, or null if it could not be read
 */
export async function initStudentData(studentId) {
  if (!studentId) return null
  const sData = await loadStudentFirestore(studentId)

  // The read failed. Their record may hold a term of work this tab cannot see,
  // and the one thing that must not happen now is a rebuild written over it.
  const refusal = initRefusal(sData)
  if (refusal) {
    console.error(`store: ${studentId} - ${refusal}. Nothing has been written.`)
    return null
  }
  if (sData._migrated) return sData

  // Only ever additive from here. A key already on the record is never
  // replaced, and no key is ever dropped, so the worst this can do to an
  // existing record is give it a profile it was missing.
  const data = loadData()
  const studentProfile = (data.students || {})[studentId]
  let seededProfile = false
  if (studentProfile && !sData.profile) {
    sData.profile = {}
    for (const key of getStudentProfileKeys()) {
      if (studentProfile[key] !== undefined) sData.profile[key] = studentProfile[key]
    }
    seededProfile = true
  }

  sData._migrated = true
  // `profile` is named only when one was actually seeded. Naming a key that was
  // not set would send a field deletion for it, which is the opposite of the
  // job - and for a student whose document does not exist yet there is nothing
  // to name anyway, so the whole-document path creates it.
  saveStudentData(studentId, sData, seededProfile ? ['profile'] : undefined)
  _studentLocalCache[studentId] = sData
  return sData
}

/**
 * Migrates every student into their own `studentData/{id}` document and
 * reports what happened.
 *
 * Until now migration was lazy - it ran at login, so a student who had not
 * signed in since the per-student layer shipped still lived only in the shared
 * arrays. Cross-student reads therefore silently fell back to the global blob.
 * This makes the per-student documents complete and authoritative, which is
 * the prerequisite for retiring the shared write.
 *
 * Idempotent: already-migrated students are skipped.
 *
 * @returns {Promise<{total:number, migrated:number, alreadyDone:number,
 *                    failed:Array<{id:string,error:string}>,
 *                    mismatches:Array<object>}>}
 */
export async function migrateAllStudents() {
  const data = loadData()
  const ids = Object.keys(data.students || {})
  const KEYS = getStudentDataKeys()
  const report = { total: ids.length, migrated: 0, alreadyDone: 0, reconciled: 0, failed: [], mismatches: [] }

  for (const id of ids) {
    try {
      const before = await loadStudentFirestore(id)
      const wasMigrated = !!(before && before._migrated)

      const sData = await initStudentData(id)
      // null means the read failed. Skipped rather than counted either way:
      // nothing was migrated and nothing may be reconciled against a record
      // nobody can see.
      if (sData === null) {
        report.failed.push({ id, error: 'record could not be read; left untouched' })
        continue
      }
      if (wasMigrated) report.alreadyDone++
      else report.migrated++

      // Reconcile: initStudentData only backfills a key when the per-student
      // array is empty, so records added to the shared arrays after a
      // student's first migration never reached their document. Merge any
      // stragglers across, then verify nothing is left behind - a surviving
      // mismatch means records would be lost when the shared write goes.
      let changed = false
      for (const key of KEYS) {
        const shared = data[key]
        if (!Array.isArray(shared)) continue
        const mine = shared.filter((item) => item && item.studentId === id)
        if (mine.length === 0) continue
        if (!Array.isArray(sData[key])) sData[key] = []
        const own = sData[key]
        const seen = new Set(own.map((item, i) => (item && item.id != null ? item.id : `__idx${i}`)))
        for (const item of mine) {
          const k = item.id != null ? item.id : JSON.stringify(item)
          if (seen.has(k)) continue
          // No id to match on: fall back to deep comparison before adding.
          if (item.id == null && own.some((o) => JSON.stringify(o) === JSON.stringify(item))) continue
          own.push(item)
          seen.add(k)
          changed = true
          report.reconciled++
        }
      }
      if (changed) saveStudentData(id, sData)

      for (const key of KEYS) {
        const shared = data[key]
        if (!Array.isArray(shared)) continue
        const sharedCount = shared.filter((item) => item && item.studentId === id).length
        const ownCount = Array.isArray(sData?.[key]) ? sData[key].length : 0
        if (ownCount < sharedCount) {
          report.mismatches.push({ id, key, shared: sharedCount, perStudent: ownCount })
        }
      }
    } catch (e) {
      report.failed.push({ id, error: e?.message || String(e) })
    }
  }
  return report
}

function getStudentArray(studentId, key) {
  const sData = loadStudentData(studentId)
  if (sData && sData._migrated) return sData[key] || []
  const data = loadData()
  const arr = data[key] || []
  return Array.isArray(arr) ? arr.filter(item => item.studentId === studentId) : []
}

/**
 * Writes a student's own record into their own document.
 *
 * This used to write the shared appData chunk as well. That shared write was
 * the concurrency defect: setDoc replaces the whole document, so two students
 * submitting at the same moment each wrote the entire array and one attempt
 * was silently overwritten - and Firestore sustains only about one write per
 * second per document, so a class submitting together contended badly.
 *
 * Every student now writes only studentData/{their id}: different documents,
 * no contention, nothing lost. Cross-student views read the per-student
 * documents (teachers preload a class) or the server-maintained quizStats /
 * leaderboards collections.
 *
 * Falls back to the shared array only for an unmigrated student, which should
 * no longer occur - Phase 1 migrated and reconciled everyone - but keeps a
 * brand-new student safe until initStudentData() has run.
 */
function mutateStudentArray(studentId, key, mutateFn) {
  const sData = loadStudentData(studentId)
  if (sData && sData._migrated) {
    if (!sData[key]) sData[key] = []
    mutateFn(sData[key], sData)
    saveStudentData(studentId, sData, [key])
    return
  }
  // Nothing to write into. Either this student has no document yet - one made
  // outside the sign-in flow - or theirs has not arrived on this device. The
  // two look identical from here, and they used to be treated identically: a
  // record was invented holding only what was being written, and written as
  // the whole document. On a student whose record simply had not loaded, that
  // replaced everything they had done with one array.
  //
  // It is still written, because the alternative is dropping work a child has
  // just done. It is marked instead, and a marked record is folded into the
  // stored one rather than replacing it.
  console.warn(`store: starting a data document for student ${studentId} ("${key}")`)
  const fresh = { ...(sData || {}), _migrated: true, studentId, _partial: true }
  if (!fresh[key]) fresh[key] = []
  mutateFn(fresh[key], fresh)
  saveStudentData(studentId, fresh, [key])
}

function getStudentProfile(studentId) {
  const sData = loadStudentData(studentId)
  if (sData && sData._migrated && sData.profile) return sData.profile
  const data = loadData()
  return (data.students || {})[studentId] || {}
}

/**
 * Changes a student's balances in both places they are kept.
 *
 * The per-student document holds the profile; the shared record holds a copy
 * that the rest of the app reads. Both have to move together.
 *
 * It used to mirror by assigning the whole profile over the shared record.
 * That is only correct while the two agree, and across this school they do
 * not: most migrated students carry a profile of zeroes beside a shared record
 * holding the real figures. Copying the whole profile over meant that earning
 * a single token also wrote bonusCoins: 0 across a balance of several thousand
 * - a student would play one game and lose every coin they had.
 *
 * So only the fields this call actually changed are mirrored. A field nobody
 * touched is left exactly as it was, in both places.
 *
 * This stops the damage spreading. It does not reconcile the two sides, which
 * is a decision about whose number is true and is written up in NEEDS-ROB.md.
 */
/**
 * Changes a student's profile, wherever their profile currently lives.
 *
 * The `if (!sData.profile) sData.profile = {}` this used to open with was a
 * loaded gun pointed at two children's balances. A record whose profile was
 * lost in the November wipes reads its balances from the shared roster, and
 * creating an empty profile here does not move them across - it just starts
 * from zero, runs the change, and then copies the result back over the roster
 * at the bottom of this function. A shop purchase computes `bonusCoins =
 * (bonusCoins || 0) - price`, so a child with six thousand coins would have
 * been left holding minus the price of one item.
 *
 * Seeding from the roster makes the two states behave the same, which is what
 * the fallback in getStudentProfile already promises the rest of the app.
 */
function mutateStudentProfile(studentId, mutateFn) {
  const sData = loadStudentData(studentId)
  if (sData && sData._migrated) {
    if (!sData.profile) {
      const roster = (loadData().students || {})[studentId]
      sData.profile = profileSeed(roster, getStudentProfileKeys())
      if (Object.keys(sData.profile).length) {
        console.info(`store: seeded ${studentId}'s missing profile from the roster `
          + `(${Object.keys(sData.profile).length} field(s)) before changing it`)
      }
    }
    const before = { ...sData.profile }
    mutateFn(sData.profile)
    saveStudentData(studentId, sData, ['profile'])
    const touched = {}
    for (const key of Object.keys(sData.profile)) {
      if (sData.profile[key] !== before[key]) touched[key] = sData.profile[key]
    }
    // The roster is a mirror, not a store. dailyGames is the one key that
    // would make it the biggest thing in the database if it were mirrored
    // whole, so it is mirrored as today only - the rule mutateDailyGames
    // follows for the same key.
    if ('dailyGames' in touched) touched.dailyGames = todayOnly(touched.dailyGames)
    if (Object.keys(touched).length === 0) return
    const data = loadData()
    const student = (data.students || {})[studentId]
    if (student) {
      Object.assign(student, touched)
      saveData(data)
    }
    return
  }
  const data = loadData()
  const student = (data.students || {})[studentId]
  if (!student) return
  mutateFn(student)
  saveData(data)
}

// --- ID Generation ---

function generateId(length) {
  const chars = '0123456789'
  let result = ''
  for (let i = 0; i < length; i++) {
    result += chars[Math.floor(Math.random() * chars.length)]
  }
  return result
}

function generateStudentId() {
  const data = loadData()
  let id
  do {
    id = generateId(8)
  } while (data.students[id])
  return id
}

function generateOrgId() {
  const data = loadData()
  let id
  do {
    id = generateId(6)
  } while (data.organisations[id])
  return id
}

// --- Admin ---

// --- Teacher Actions ---

export function createTeacher(name) {
  const data = loadData()
  const teacherId = generateId(8)
  let orgId = null
  const existingOrg = Object.entries(data.organisations)[0]
  if (existingOrg) {
    orgId = existingOrg[0]
  } else {
    orgId = generateOrgId()
    data.organisations[orgId] = { name: 'My Organisation', teacherId }
  }
  data.teachers[teacherId] = { name, orgId }
  saveData(data)
  return { id: teacherId, ...data.teachers[teacherId] }
}

export function getTeacherByName(name) {
  const data = loadData()
  const entry = Object.entries(data.teachers).find(
    ([, t]) => t.name.toLowerCase() === name.toLowerCase()
  )
  if (!entry) return null
  return { id: entry[0], ...entry[1] }
}

export function deleteTeacher(teacherId) {
  const data = loadData()
  if (!data.teachers[teacherId]) return false
  delete data.teachers[teacherId]
  saveData(data)
  return true
}

export function getAllTeachers() {
  const data = loadData()
  return Object.entries(data.teachers).map(([id, t]) => ({ id, ...t }))
}

// --- Organisation Actions ---

export function createOrganisation(name, teacherId) {
  const data = loadData()
  const orgId = generateOrgId()
  data.organisations[orgId] = { name, teacherId }
  data.teachers[teacherId].orgId = orgId
  saveData(data)
  return { id: orgId, name }
}

export function updateOrganisationName(orgId, newName) {
  const data = loadData()
  if (!data.organisations[orgId]) return
  data.organisations[orgId].name = newName
  saveData(data)
}

export function updateOrgCode(oldCode, newCode) {
  const data = loadData()
  const trimmed = newCode.trim()
  if (!trimmed || !data.organisations[oldCode]) return false
  if (trimmed === oldCode) return true
  if (data.organisations[trimmed]) return false // code already taken

  // Move org to new key
  data.organisations[trimmed] = data.organisations[oldCode]
  delete data.organisations[oldCode]

  // Update teacher reference
  const teacherId = data.organisations[trimmed].teacherId
  if (data.teachers[teacherId]) data.teachers[teacherId].orgId = trimmed

  // Update all students in this org
  for (const s of Object.values(data.students)) {
    if (s.orgId === oldCode) s.orgId = trimmed
  }

  saveData(data)
  return true
}

export function getOrganisation(orgId) {
  const data = loadData()
  const org = data.organisations[orgId]
  if (!org) return null
  return { id: orgId, ...org }
}

export function getFirstOrg() {
  const data = loadData()
  for (const [orgId, org] of Object.entries(data.organisations)) {
    if (org.teacherId && data.teachers[org.teacherId]) {
      return { id: orgId, ...org }
    }
  }
  const entry = Object.entries(data.organisations)[0]
  if (!entry) return null
  return { id: entry[0], ...entry[1] }
}

export function updateOrganisation(orgId, updates) {
  const data = loadData()
  const org = data.organisations[orgId]
  if (!org) return null
  Object.assign(org, updates)
  saveData(data)
  return { id: orgId, ...org }
}

export function getActiveTerm(orgId) {
  const data = loadData()
  return data.organisations[orgId]?.activeTerm || 'T1'
}

// --- Student Actions ---

export function createStudent(name, orgId = null, approved = true) {
  const data = loadData()
  const studentId = generateStudentId()
  data.students[studentId] = { name, orgId, coinsSpent: 0, tokens: 0, approved }
  saveData(data)
  return { id: studentId, ...data.students[studentId] }
}

export function approveStudent(studentId) {
  const data = loadData()
  if (!data.students[studentId]) return false
  data.students[studentId].approved = true
  saveData(data)
  return true
}

/**
 * What a student's coins add up to.
 *
 * There was no single answer to this. The student's own screen counted the
 * marks a teacher had entered, the coins earned from homework and what had
 * been spent; the teacher's table and all three ways of buying something left
 * the homework coins out. So a child could be shown a balance of 3,830 and be
 * refused a purchase costing 500, with nothing on either screen to explain it.
 * One function now, used by every one of them.
 *
 * @param {object} student the student record
 * @param {number} totalPoints the marks entered for them, before the x10
 */
function coinBalance(student, totalPoints) {
  return count(totalPoints) * 10 + count(student?.bonusCoins) - count(student?.coinsSpent)
}

/** The marks entered for one student, which are worth ten coins each. */
function pointsFor(data, studentId) {
  return (data.scores || [])
    .filter((s) => s.studentId === studentId)
    .reduce((sum, s) => sum + count(s.value), 0)
}

export function getStudentById(studentId) {
  const data = loadData()
  const student = data.students[studentId]
  if (!student) return null
  const totalPoints = data.scores
    .filter((s) => s.studentId === studentId)
    .reduce((sum, s) => sum + s.value, 0)
  // Every term through count(): one text field used to turn the whole sum into
  // string concatenation, and what the student saw on their results card was
  // the digits of their awards run together rather than a number of coins.
  const totalEarned = count(totalPoints) * 10 + count(student.bonusCoins)
  return {
    id: studentId,
    ...student,
    coins: coinBalance(student, totalPoints),
    totalEarned,
    totalPoints,
  }
}

export function deleteStudent(studentId) {
  const data = loadData()
  if (!data.students[studentId]) return false
  const studentName = data.students[studentId].name
  delete data.students[studentId]
  data.scores = data.scores.filter((s) => s.studentId !== studentId)
  // Preserve quiz/homework attempts for historical analytics — tag with student name
  for (const a of data.quizAttempts) {
    if (a.studentId === studentId) a._deletedStudentName = studentName
  }
  for (const a of (data.homeworkAttempts || [])) {
    if (a.studentId === studentId) a._deletedStudentName = studentName
  }
  for (const a of (data.homeworkRedos || [])) {
    if (a.studentId === studentId) a._deletedStudentName = studentName
  }
  data.homeworkStarts = data.homeworkStarts.filter((h) => h.studentId !== studentId)
  data.purchases = data.purchases.filter((p) => p.studentId !== studentId)
  for (const cls of Object.values(data.classes)) {
    cls.studentIds = cls.studentIds.filter(id => id !== studentId)
  }
  saveData(data)
  // Their own document holds the attempts, dojo cards and game saves.
  deleteStudentFirestore(studentId)
  return true
}

export function archiveStudent(studentId) {
  const data = loadData()
  if (!data.students[studentId]) return false
  data.students[studentId].archived = true
  saveData(data)
  return true
}

export function unarchiveStudent(studentId) {
  const data = loadData()
  if (!data.students[studentId]) return false
  data.students[studentId].archived = false
  saveData(data)
  // Archiving removes their leaderboard entries; re-saving their own document
  // makes the server rebuild them, so a restored student reappears at once
  // rather than after their next submission.
  const sData = loadStudentData(studentId)
  if (sData && sData._migrated) saveStudentData(studentId, { ...sData, _restoredAt: Date.now() })
  return true
}

export function updateStudent(studentId, updates) {
  const data = loadData()
  if (!data.students[studentId]) return null
  Object.assign(data.students[studentId], updates)
  saveData(data)
  return getStudentById(studentId)
}

export function spendCoins(studentId, amount) {
  const data = loadData()
  if (!data.students[studentId]) return false
  data.students[studentId].coinsSpent = count(data.students[studentId].coinsSpent) + count(amount)
  saveData(data)
  return true
}

/**
 * A teacher setting a balance outright.
 *
 * There is nowhere to write a balance to: coins are what has been earned less
 * what has been spent, so a balance is set by moving the spent figure. It has
 * to count everything earned, the homework coins included - counting only the
 * marks meant that setting a child to 500 left them holding 500 plus whatever
 * their homework had paid.
 */
export function setCoinsBalance(studentId, newBalance) {
  const data = loadData()
  const student = data.students[studentId]
  if (!student) return false
  const totalEarned = count(pointsFor(data, studentId)) * 10 + count(student.bonusCoins)
  student.coinsSpent = totalEarned - count(newBalance)
  saveData(data)
  return true
}

// --- Class Actions ---

export function createClass(name, orgId, teacherId, yearGroup = '') {
  const data = loadData()
  const classId = generateId(6)
  data.classes[classId] = { name, orgId, teacherId, studentIds: [], yearGroup }
  saveData(data)
  return { id: classId, ...data.classes[classId] }
}

// ============================================================
// THE LIBRARY'S CURATED SHELVES
//
// The reading list and the book of the week: a handful of lines chosen by
// the school, so they travel with the shared content. The peer works shelf
// is a document per piece and lives in data/library.js.
// ============================================================

/** @returns {Array<object>} the reading list, newest first */
/* --- A child's progress through the books they are set -------------------
 *
 * Which chapters a student has finished. Kept in their own record rather than
 * on the book, which every child in the band loads: a list of who has read
 * what would grow with the school and be rewritten by every reader at once.
 *
 * The shelf itself - the books, their covers and their chapters - is in
 * data/books.js, because a novel cannot live in the shared content document.
 * Only the log of what has been read is here, where the helpers that write a
 * student's own record are.
 */

/** Every chapter this student has finished, as {bookId, n, at, seconds}. */
export function getBookLog(studentId) {
  return getStudentArray(studentId, 'bookLog')
}

/**
 * A child finishing the day's chapter.
 *
 * Pays tokens, not coins and not quest XP. Tokens are what the Battlegrounds
 * take, and reading a chapter should buy a game rather than a prize; the
 * coins stay with the papers. It is deliberately not on the quest's week
 * strip either - the Library keeps its own count, because a child who read
 * every chapter and sat no papers has not done nothing.
 *
 * @returns {boolean} false if it was already logged, so a reopened tab cannot
 *   pay twice
 */
export function markChapterRead(studentId, bookId, n, seconds = 0) {
  const chapter = Math.floor(Number(n) || 0)
  if (!studentId || !bookId || chapter < 1) return false
  const already = getBookLog(studentId)
    .some((e) => String(e.bookId) === String(bookId) && Number(e.n) === chapter)
  if (already) return false
  mutateStudentArray(studentId, 'bookLog', (arr) => {
    arr.push({
      bookId: String(bookId),
      n: chapter,
      at: new Date().toISOString(),
      seconds: Math.round(Number(seconds) || 0),
    })
  })
  addTokens(studentId, CHAPTER_TOKENS)
  return true
}

/** What finishing a chapter pays. Re-exported so screens have one import. */
export { CHAPTER_TOKENS }

// --- The daily reading quest ---

// A quest paper is a quiz set, sat in the homework player, so it is paid for
// the way every other paper is paid for and keeps no log of its own. It had
// both for a while - its own tokens, its own coin award, its own record of
// what had been finished - and two records of one attempt disagree the first
// time either of them fails to save.

/**
 * Which of the two reading levels a student is set.
 *
 * Year 8 is the line. A strong Year 6 can ask for the harder paper from the
 * screen; this is only what they are given without asking.
 *
 * Mirrors bandFromYearGroup in functions/questLogic.js, which the nightly job
 * uses to decide what to write. Four lines duplicated rather than a shared
 * module, because that one is CommonJS inside the functions deploy.
 */
export function questBandFor(yearGroup) {
  const year = Number(String(yearGroup == null ? '' : yearGroup).replace(/[^0-9]/g, '')) || 0
  if (!year) return 'y6'
  return year >= 8 ? 'y9' : 'y6'
}

/** Which of the day's papers this student is set, in a fixed order. */
export function questPapersFor(papers, yearGroup) {
  const band = questBandFor(yearGroup)
  const order = { news: 0, essay: 1, fiction: 2 }
  return (papers || [])
    .filter((p) => p && p.band === band)
    .sort((a, b) => (order[a.genre] ?? 9) - (order[b.genre] ?? 9))
}

export function getLibraryNews() {
  const data = loadData()
  return [...(data.libraryNews || [])]
    .sort((a, b) => String(b.addedAt || '').localeCompare(String(a.addedAt || '')))
}

/** @returns {object|null} this week's book */
export function getLibraryBook() {
  return loadData().libraryBook || null
}

export function addLibraryNews({ title, source, url, blurb, yearBand = 'all' }) {
  const data = loadData()
  if (!data.libraryNews) data.libraryNews = []
  const item = {
    id: 'news-' + Math.random().toString(36).slice(2, 9),
    title: String(title || '').trim().slice(0, 160),
    source: String(source || '').trim().slice(0, 80),
    url: String(url || '').trim().slice(0, 500),
    blurb: String(blurb || '').trim().slice(0, 400),
    yearBand,
    addedAt: new Date().toISOString(),
  }
  data.libraryNews.unshift(item)
  // A reading list is this term's reading, not an archive.
  data.libraryNews = data.libraryNews.slice(0, 40)
  saveData(data)
  return item
}

export function removeLibraryNews(id) {
  const data = loadData()
  data.libraryNews = (data.libraryNews || []).filter((n) => n.id !== id)
  saveData(data)
}

export function setLibraryBook({ title, author, why, yearBand = 'all', cover = '' }) {
  const data = loadData()
  data.libraryBook = {
    title: String(title || '').trim().slice(0, 160),
    author: String(author || '').trim().slice(0, 120),
    why: String(why || '').trim().slice(0, 600),
    yearBand,
    cover: String(cover || '').slice(0, 400),
    setAt: new Date().toISOString(),
  }
  saveData(data)
  return data.libraryBook
}

/** The name of one teaching group, for a label. */
export function getGroupName(groupId) {
  return (loadData().classGroups || []).find((g) => g.id === groupId)?.name || ''
}

/** The groups a teacher has taken on, with the class each one sits in. */
export function getGroupsForTeacher(teacherId) {
  const data = loadData()
  const id = String(teacherId)
  return (data.classGroups || [])
    .filter((g) => (g.teacherIds || []).map(String).includes(id))
    .map((g) => ({ ...g, className: data.classes?.[g.classId]?.name || '' }))
}

export function updateClass(classId, updates) {
  const data = loadData()
  if (!data.classes[classId]) return null
  if (updates.name !== undefined) data.classes[classId].name = updates.name
  if (updates.image !== undefined) data.classes[classId].image = updates.image
  saveData(data)
  return { id: classId, ...data.classes[classId] }
}

export function deleteClass(classId) {
  const data = loadData()
  if (!data.classes[classId]) return false
  const groupsInside = (data.classGroups || []).filter((g) => g.classId === classId)
  const wereIn = new Set(groupsInside.flatMap((g) => g.studentIds || []))
  delete data.classes[classId]
  data.classGroups = (data.classGroups || []).filter((g) => g.classId !== classId)
  data.scores = data.scores.filter((s) => s.classId !== classId)
  saveData(data)
  // The groups inside it go too, so the teachers who held them lose sight of
  // those students - which is the point of deleting a class.
  for (const id of wereIn) syncGroupsOf(id, data)
  return true
}

export function assignStudentToClass(classId, studentId) {
  const data = loadData()
  if (!data.classes[classId]) return false
  if (!data.students[studentId]) return false
  if (!data.classes[classId].studentIds.includes(studentId)) {
    data.classes[classId].studentIds.push(studentId)
  }
  saveData(data)
  return true
}

/**
 * Tells the rules which groups this student is in, so the teachers who take
 * them can open their work and nobody else can. Kept in step here; put back in
 * step nightly by classRosterTick if a write here is lost.
 */
function syncGroupsOf(studentId, data) {
  const groupIds = ((data || loadData()).classGroups || [])
    .filter((g) => (g.studentIds || []).map(String).includes(String(studentId)))
    .map((g) => g.id)
  writeStudentGroups(studentId, groupIds)
}

export function removeStudentFromClass(classId, studentId) {
  const data = loadData()
  if (!data.classes[classId]) return false
  data.classes[classId].studentIds = data.classes[classId].studentIds.filter(
    (id) => id !== studentId
  )
  saveData(data)
  return true
}

export function getClassesForStudent(studentId) {
  const data = loadData()
  return Object.entries(data.classes)
    .filter(([, cls]) => cls.studentIds.includes(studentId))
    .map(([id, cls]) => ({ id, ...cls }))
}

export function getClassById(classId) {
  const data = loadData()
  const cls = (data.classes || {})[classId]
  return cls ? { id: classId, ...cls } : null
}

export function getClassesForOrg(orgId) {
  const data = loadData()
  return Object.entries(data.classes)
    .filter(([, cls]) => cls.orgId === orgId)
    .map(([id, cls]) => ({ id, ...cls }))
}

export function getStudentsInOrg(orgId) {
  const data = loadData()
  return Object.entries(data.students)
    .filter(([, s]) => s.orgId === orgId)
    .map(([id, s]) => {
      const totalPoints = data.scores
        .filter((sc) => sc.studentId === id)
        .reduce((sum, sc) => sum + sc.value, 0)
      const totalEarned = count(totalPoints) * 10 + count(s.bonusCoins)
      return { id, ...s, coins: coinBalance(s, totalPoints), totalEarned, totalPoints }
    })
}

export function findStudentInOrgByName(orgId, name) {
  const data = loadData()
  const entry = Object.entries(data.students).find(
    ([, s]) => s.orgId === orgId && s.name.toLowerCase() === name.toLowerCase()
  )
  if (!entry) return null
  return { id: entry[0], ...entry[1] }
}

export function fullName(student) {
  if (student.firstName && student.lastName) return `${student.firstName} ${student.lastName}`
  return student.name
}

export function findStudentByName(name) {
  const data = loadData()
  const entry = Object.entries(data.students).find(
    ([, s]) => s.name.toLowerCase() === name.toLowerCase()
  )
  if (!entry) return null
  return { id: entry[0], ...entry[1] }
}

// --- Test Event Actions ---

export function createTestEvent(classId, name, totalMarks, term = '', week = '') {
  const data = loadData()
  const id = generateId(8)
  const date = new Date().toISOString()
  data.testEvents.push({ id, classId, name, date, totalMarks: totalMarks || null, term, week })
  saveData(data)
  return { id, classId, name, date, totalMarks, term, week }
}

export function getTestEventsForClass(classId) {
  const data = loadData()
  return data.testEvents.filter((e) => e.classId === classId)
}

export function updateTestEvent(eventId, updates) {
  const data = loadData()
  const idx = data.testEvents.findIndex((e) => e.id === eventId)
  if (idx === -1) return null
  Object.assign(data.testEvents[idx], updates)
  saveData(data)
  return data.testEvents[idx]
}

export function deleteTestEvent(eventId) {
  const data = loadData()
  data.testEvents = data.testEvents.filter((e) => e.id !== eventId)
  data.scores = data.scores.filter((s) => s.testEventId !== eventId)
  saveData(data)
  return true
}

// --- Score Actions ---

export function addScore(studentId, classId, value, testEventId = null) {
  const data = loadData()
  const id = generateId(10)
  const date = new Date().toISOString()
  data.scores.push({ id, studentId, classId, testEventId, value, date })
  saveData(data)
  return { id, studentId, classId, testEventId, value, date }
}

export function getScoresForClass(classId) {
  const data = loadData()
  return data.scores.filter((s) => s.classId === classId)
}

export function getScoresForStudentInClass(studentId, classId) {
  const data = loadData()
  return data.scores.filter((s) => s.studentId === studentId && s.classId === classId)
}

export function getScoresForStudent(studentId) {
  const data = loadData()
  return data.scores.filter((s) => s.studentId === studentId)
}

export function getScoresForTestEvent(testEventId) {
  const data = loadData()
  return data.scores.filter((s) => s.testEventId === testEventId)
}

export function updateScore(scoreId, updates) {
  const data = loadData()
  const idx = data.scores.findIndex((s) => s.id === scoreId)
  if (idx === -1) return null
  Object.assign(data.scores[idx], updates)
  saveData(data)
  return data.scores[idx]
}

export function deleteScore(scoreId) {
  const data = loadData()
  data.scores = data.scores.filter((s) => s.id !== scoreId)
  saveData(data)
  return true
}

// --- Event Templates ---

export function createEventTemplate(name, orgId) {
  const data = loadData()
  const id = generateId(8)
  data.eventTemplates.push({ id, name, orgId })
  saveData(data)
  return { id, name, orgId }
}

export function getEventTemplatesForOrg(orgId) {
  const data = loadData()
  return data.eventTemplates.filter((t) => t.orgId === orgId)
}

export function deleteEventTemplate(templateId) {
  const data = loadData()
  data.eventTemplates = data.eventTemplates.filter((t) => t.id !== templateId)
  // Unlink events that used this template
  for (const ev of data.testEvents) {
    if (ev.templateId === templateId) ev.templateId = null
  }
  saveData(data)
  return true
}

// --- Leaderboard ---

export function getLeaderboard(classId, term) {
  const data = loadData()
  const cls = data.classes[classId]
  if (!cls) return []
  const termEventIds = term
    ? new Set(data.testEvents.filter(e => e.classId === classId && e.term === term).map(e => e.id))
    : null

  return cls.studentIds
    .map((sid) => {
      const student = data.students[sid]
      if (!student || student.archived) return null
      const points = data.scores
        .filter((s) => s.studentId === sid && s.classId === classId && (!termEventIds || termEventIds.has(s.testEventId)))
        .reduce((sum, s) => sum + s.value, 0)
      return { id: sid, name: student.name, points, avatar: student.avatar || null }
    })
    .filter(Boolean)
    .sort((a, b) => {
      if (b.points !== a.points) return b.points - a.points
      return a.name.localeCompare(b.name)
    })
}

// --- Leaderboard Snapshots ---

export function snapshotLeaderboards(orgId, term) {
  const data = loadData()
  if (!data.leaderboardSnapshots) data.leaderboardSnapshots = []
  const existing = data.leaderboardSnapshots.find(s => s.orgId === orgId && s.term === term)
  if (existing) return existing
  const classIds = Object.entries(data.classes).filter(([, c]) => c.orgId === orgId).map(([id]) => id)
  const classSnapshots = classIds.map(classId => {
    const cls = data.classes[classId]
    const testLb = getLeaderboard(classId, term)
    const hwLb = getHomeworkLeaderboard(classId, term)
    return { classId, className: cls?.name || classId, testLeaderboard: testLb, homeworkLeaderboard: hwLb }
  })
  const snapshot = {
    id: 'snap-' + Date.now(),
    orgId,
    term,
    date: new Date().toISOString(),
    classes: classSnapshots,
  }
  data.leaderboardSnapshots.push(snapshot)
  saveData(data)
  return snapshot
}

export function getPastLeaderboards(orgId) {
  const data = loadData()
  return (data.leaderboardSnapshots || [])
    .filter(s => s.orgId === orgId)
    .sort((a, b) => new Date(b.date) - new Date(a.date))
}

// --- Ranking per Event ---

export function getRankingForStudentInClass(studentId, classId) {
  // Returns [{ eventId, eventName, date, rank, totalStudents, score }]
  // sorted by event date.
  // If event has a templateId, rank against ALL scores from ALL events
  // with that templateId. Otherwise rank within just that event.
  const data = loadData()

  const events = data.testEvents.filter((e) => e.classId === classId)
  const results = []

  for (const event of events) {
    // Get this student's score for this event
    const studentScore = data.scores.find(
      (s) => s.studentId === studentId && s.testEventId === event.id
    )
    if (!studentScore) continue

    // Determine the pool of scores to rank against
    let poolScores
    if (event.templateId) {
      // Pool: all events with the same templateId
      const linkedEventIds = data.testEvents
        .filter((e) => e.templateId === event.templateId)
        .map((e) => e.id)
      poolScores = data.scores.filter((s) => linkedEventIds.includes(s.testEventId))
    } else {
      // Pool: just this event
      poolScores = data.scores.filter((s) => s.testEventId === event.id)
    }

    // Deduplicate: one score per student (highest)
    const bestByStudent = {}
    for (const sc of poolScores) {
      if (!bestByStudent[sc.studentId] || sc.value > bestByStudent[sc.studentId]) {
        bestByStudent[sc.studentId] = sc.value
      }
    }

    // Sort descending by score, then alphabetical
    const ranked = Object.entries(bestByStudent)
      .map(([sid, value]) => ({ sid, value }))
      .sort((a, b) => {
        if (b.value !== a.value) return b.value - a.value
        const nameA = data.students[a.sid]?.name || ''
        const nameB = data.students[b.sid]?.name || ''
        return nameA.localeCompare(nameB)
      })

    const rank = ranked.findIndex((r) => r.sid === studentId) + 1

    results.push({
      eventId: event.id,
      eventName: event.name,
      date: event.date,
      rank,
      totalStudents: ranked.length,
      score: studentScore.value,
    })
  }

  return results.sort((a, b) => new Date(a.date) - new Date(b.date))
}

// --- Shop Items ---

export function createShopItem(name, price, icon, category, orgId, description = '', group = '') {
  const data = loadData()
  const id = generateId(8)
  data.shopItems.push({ id, name, price, icon, category, orgId, description, group })
  saveData(data)
  return { id, name, price, icon, category, orgId, description, group }
}

export function updateShopItem(itemId, updates) {
  const data = loadData()
  const idx = data.shopItems.findIndex((i) => i.id === itemId)
  if (idx === -1) return null
  Object.assign(data.shopItems[idx], updates)
  saveData(data)
  return data.shopItems[idx]
}

export function deleteShopItem(itemId) {
  const data = loadData()
  data.shopItems = data.shopItems.filter((i) => i.id !== itemId)
  saveData(data)
  return true
}

export function getShopItemsForOrg(orgId) {
  const data = loadData()
  return data.shopItems.filter((i) => i.orgId === orgId)
}

export function getShopCategories(orgId) {
  const data = loadData()
  return data.shopCategories.filter((c) => c.orgId === orgId)
}

export function createShopCategory(name, orgId) {
  const data = loadData()
  const id = generateId(6)
  data.shopCategories.push({ id, name, orgId })
  saveData(data)
  return { id, name, orgId }
}

export function deleteShopCategory(categoryId) {
  const data = loadData()
  data.shopCategories = data.shopCategories.filter((c) => c.id !== categoryId)
  saveData(data)
  return true
}

export function renameShopCategory(categoryId, newName) {
  const data = loadData()
  const cat = data.shopCategories.find((c) => c.id === categoryId)
  if (!cat) return null
  const oldName = cat.name
  cat.name = newName
  for (const item of data.shopItems) {
    if (item.category === oldName && item.orgId === cat.orgId) item.category = newName
  }
  saveData(data)
  return cat
}

export function addGroupToCategory(categoryId, groupName) {
  const data = loadData()
  const cat = data.shopCategories.find((c) => c.id === categoryId)
  if (!cat) return null
  if (!cat.groups) cat.groups = []
  if (cat.groups.includes(groupName)) return cat
  cat.groups.push(groupName)
  saveData(data)
  return cat
}

export function removeGroupFromCategory(categoryId, groupName) {
  const data = loadData()
  const cat = data.shopCategories.find((c) => c.id === categoryId)
  if (!cat) return null
  cat.groups = (cat.groups || []).filter((g) => g !== groupName)
  for (const item of data.shopItems) {
    if (item.group === groupName && item.category === cat.name && item.orgId === cat.orgId) item.group = ''
  }
  saveData(data)
  return cat
}

// --- Purchases ---

export function purchaseItem(studentId, itemId) {
  const data = loadData()
  const item = data.shopItems.find((i) => i.id === itemId)
  if (!item) return null
  const student = data.students[studentId]
  if (!student) return null

  const coins = coinBalance(student, pointsFor(data, studentId))
  if (coins < item.price) return null

  student.coinsSpent = count(student.coinsSpent) + count(item.price)
  const id = generateId(10)
  const purchase = { id, studentId, itemId, itemName: item.name, price: item.price, date: new Date().toISOString(), status: 'pending' }
  data.purchases.push(purchase)
  saveData(data)
  return purchase
}

export function getPurchasesForStudent(studentId) {
  const data = loadData()
  return data.purchases.filter((p) => p.studentId === studentId).sort((a, b) => new Date(b.date) - new Date(a.date))
}

export function getPurchasesForOrg(orgId) {
  const data = loadData()
  const orgStudentIds = new Set(
    Object.entries(data.students).filter(([, s]) => s.orgId === orgId).map(([id]) => id)
  )
  return data.purchases
    .filter((p) => orgStudentIds.has(p.studentId))
    .sort((a, b) => new Date(b.date) - new Date(a.date))
}

export function setPurchaseStatus(purchaseId, status) {
  const data = loadData()
  const p = data.purchases.find((p) => p.id === purchaseId)
  if (!p) return false
  p.status = status
  saveData(data)
  return true
}

// --- Avatars ---

export function setAvatar(studentId, avatarUrl) {
  const data = loadData()
  if (!data.students[studentId]) return false
  data.students[studentId].avatar = avatarUrl
  saveData(data)
  return true
}

export function unlockAvatar(studentId, avatarUrl, rarity = 'common') {
  const data = loadData()
  if (!data.students[studentId]) return false
  if (!data.students[studentId].unlockedAvatars) data.students[studentId].unlockedAvatars = []
  const already = data.students[studentId].unlockedAvatars.find((a) => a.url === avatarUrl)
  if (!already) {
    data.students[studentId].unlockedAvatars.push({ url: avatarUrl, rarity, stars: 1 })
  }
  saveData(data)
  return true
}

/**
 * A balance as a number, whatever it is stored as.
 *
 * A student's tokens reached Firestore as text once, and from then on every
 * award concatenated instead of adding: fifty tokens plus one became "501", then
 * "5011". Reading through this makes that impossible, whatever put the text
 * there.
 */
function count(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

export function spendTokens(studentId, amount) {
  const data = loadData()
  if (!data.students[studentId]) return false
  const held = count(data.students[studentId].tokens)
  const cost = count(amount)
  if (held < cost) return false
  data.students[studentId].tokens = held - cost
  saveData(data)
  return true
}

export function addTokens(studentId, amount) {
  const data = loadData()
  if (!data.students[studentId]) return false
  const gain = count(amount)
  data.students[studentId].tokens = count(data.students[studentId].tokens) + gain
  data.students[studentId].tokensEarned = count(data.students[studentId].tokensEarned) + gain
  saveData(data)
  return true
}

export function addCoins(studentId, amount) {
  const data = loadData()
  if (!data.students[studentId]) return false
  // Through count(), because a balance that reaches the database as text stops
  // adding and starts appending: 1240 coins plus an award of 180 became
  // "1240180". The token balances were put through this; coins were missed, and
  // fourteen students' balances grew into nonsense before it was spotted.
  const earned = count(data.students[studentId].bonusCoins) + count(amount)
  data.students[studentId].bonusCoins = earned
  saveData(data)
  return true
}

// --- Avatar Pool ---

const RARITY_TIERS = ['common', 'rare', 'super-rare', 'legendary', 'mythic']
const RARITY_WEIGHTS = { common: 50, rare: 30, 'super-rare': 12, legendary: 6, mythic: 2 }

export { RARITY_TIERS, RARITY_WEIGHTS }

export function getAvatarPool(orgId) {
  const data = loadData()
  return data.avatarPool.filter((a) => a.orgId === orgId)
}

export function addAvatarToPool(orgId, url, rarity = 'common', name = '') {
  const data = loadData()
  const id = generateId(8)
  data.avatarPool.push({ id, orgId, url, rarity, name })
  saveData(data)
  return { id, orgId, url, rarity, name }
}

export function updatePoolAvatar(avatarId, updates) {
  const data = loadData()
  const idx = data.avatarPool.findIndex((a) => a.id === avatarId)
  if (idx === -1) return null
  Object.assign(data.avatarPool[idx], updates)
  saveData(data)
  return data.avatarPool[idx]
}

export function deletePoolAvatar(avatarId) {
  const data = loadData()
  data.avatarPool = data.avatarPool.filter((a) => a.id !== avatarId)
  saveData(data)
  return true
}

export function rollEgg(studentId, orgId) {
  const data = loadData()
  const student = data.students[studentId]
  if (!student || student.tokens < 1) return null

  const pool = data.avatarPool.filter((a) => a.orgId === orgId)
  if (pool.length === 0) return null

  // Weighted rarity roll
  const totalWeight = Object.values(RARITY_WEIGHTS).reduce((a, b) => a + b, 0)
  let roll = Math.random() * totalWeight
  let pickedRarity = 'common'
  for (const tier of RARITY_TIERS) {
    roll -= RARITY_WEIGHTS[tier]
    if (roll <= 0) { pickedRarity = tier; break }
  }

  // Filter pool by rarity, fall back to nearest available tier
  let candidates = pool.filter((a) => a.rarity === pickedRarity)
  if (candidates.length === 0) {
    const idx = RARITY_TIERS.indexOf(pickedRarity)
    for (let d = 1; d < RARITY_TIERS.length; d++) {
      if (idx - d >= 0) candidates = pool.filter((a) => a.rarity === RARITY_TIERS[idx - d])
      if (candidates.length > 0) { pickedRarity = RARITY_TIERS[idx - d]; break }
      if (idx + d < RARITY_TIERS.length) candidates = pool.filter((a) => a.rarity === RARITY_TIERS[idx + d])
      if (candidates.length > 0) { pickedRarity = RARITY_TIERS[idx + d]; break }
    }
  }
  if (candidates.length === 0) return null

  const picked = candidates[Math.floor(Math.random() * candidates.length)]

  // Deduct token
  student.tokens = count(student.tokens) - 1

  // Unlock (check for duplicate → star upgrade)
  if (!student.unlockedAvatars) student.unlockedAvatars = []
  const existing = student.unlockedAvatars.find((a) => a.url === picked.url)
  const isDuplicate = !!existing
  let newStars = 1
  if (isDuplicate) {
    if (existing.stars < 3) {
      existing.stars += 1
      newStars = existing.stars
    } else {
      newStars = 3
    }
  } else {
    student.unlockedAvatars.push({ url: picked.url, rarity: picked.rarity, stars: 1 })
  }

  saveData(data)
  return { avatar: picked, isDuplicate, newStars }
}

// --- Topics ---

export function createTopic(name, classId, term = '') {
  const data = loadData()
  const maxOrder = data.topics.filter((t) => t.classId === classId).reduce((m, t) => Math.max(m, t.order ?? 0), -1)
  const id = 'topic-' + generateId(6)
  data.topics.push({ id, name, classId, order: maxOrder + 1, term })
  saveData(data)
  return data.topics[data.topics.length - 1]
}

export function updateTopic(topicId, updates) {
  const data = loadData()
  const topic = data.topics.find((t) => t.id === topicId)
  if (!topic) return null
  Object.assign(topic, updates)
  saveData(data)
  return topic
}

export function getTopicsForClass(classId) {
  const data = loadData()
  return data.topics.filter((t) => t.classId === classId).sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
}

export function reorderTopics(classId, orderedIds) {
  const data = loadData()
  orderedIds.forEach((id, i) => {
    const topic = data.topics.find((t) => t.id === id && t.classId === classId)
    if (topic) topic.order = i
  })
  saveData(data)
}

export function deleteTopic(topicId) {
  const data = loadData()
  data.topics = data.topics.filter((t) => t.id !== topicId)
  data.quizzes = data.quizzes.filter((q) => q.topicId !== topicId)
  data.quizAttempts = data.quizAttempts.filter((a) => {
    return data.quizzes.some((q) => q.id === a.quizId)
  })
  saveData(data)
  return true
}

// --- Quizzes ---
// quiz: { id, topicId, classId, number (1-8), timeLimit (minutes), unlockEventId (test event that unlocks this quiz), questions: [{ text, options: [string], correctIndex: number }] }

/**
 * How long a paper of this many questions should take, when nobody has said.
 *
 * A minute and a half a question, to the nearest five minutes, and never
 * less than ten or more than sixty.
 *
 * THE FLOOR IS TEN, NOT FIVE
 *
 * The arithmetic gives five for a paper of four questions or fewer, and ten
 * is what those papers have actually been running for - every unset paper
 * fell back to a hard-coded ten before the two sides were joined up. Keeping
 * the floor at five would have fixed the long papers by shortening the short
 * ones, which is a regression a student meets in the middle of a sitting.
 *
 * It is deliberately changed here rather than in effectiveTimeLimit. The
 * floor has to apply to the number the teacher is SHOWN as well as the one a
 * student is given, or the two disagree again - which is the whole bug this
 * function was lifted out of QuizBuilder to end.
 *
 * A teacher who genuinely wants five minutes types it, and a stored limit is
 * never overridden.
 *
 * @param {number} questionCount
 * @returns {number} minutes
 */
export function suggestedTimeLimit(questionCount) {
  const mins = Math.round((Number(questionCount) || 1) * 1.5 / 5) * 5
  return Math.max(10, Math.min(60, mins))
}

/**
 * The minutes a student actually gets for this paper.
 *
 * THE BUG THIS EXISTS TO END
 *
 * The teacher's library shows suggestedTimeLimit() as the placeholder in the
 * time box - a 33 question paper displays 50 - and a teacher who saw a
 * sensible number already sitting there reasonably left it alone. Nothing was
 * stored. The student player then fell back to a hard-coded 10, in four
 * separate places, none of which knew suggestedTimeLimit() existed.
 *
 * So the teacher's screen said 50 and the paper ran for 10, and both numbers
 * were "the default". Every screen on both sides now asks this one function,
 * so the number a teacher is shown is the number a student is given.
 *
 * A stored limit always wins, which is what makes the editor inside a quiz
 * authoritative: it writes a real number, and a real number is never
 * overridden by this.
 *
 * @param {{timeLimit?: number|null, questions?: Array}} quiz
 * @returns {number} minutes
 */
export function effectiveTimeLimit(quiz) {
  const stored = Number(quiz && quiz.timeLimit)
  if (Number.isFinite(stored) && stored > 0) return stored
  return suggestedTimeLimit((quiz && quiz.questions && quiz.questions.length) || 1)
}

/* timeLimit defaults to null, not 10.
 *
 * A stored 10 is indistinguishable from a teacher who meant ten minutes, and
 * it beats the suggestion - so a quiz created without one would be pinned to
 * ten for ever and nothing downstream could tell it was never chosen. null
 * says "nobody said", which is the true answer, and effectiveTimeLimit then
 * gives the same number the teacher is shown. */
export function createQuiz(topicId, classId, number, questions, timeLimit = null, unlockEventId = null) {
  const data = loadData()
  const id = 'quiz-' + generateId(6)
  data.quizzes.push({ id, topicId, classId, number, timeLimit, unlockEventId, questions })
  saveData(data)
  return data.quizzes[data.quizzes.length - 1]
}

export function updateQuiz(quizId, updates) {
  const data = loadData()
  const quiz = data.quizzes.find((q) => q.id === quizId)
  if (!quiz) return null
  Object.assign(quiz, updates)
  saveData(data)
  return quiz
}

export function deleteQuiz(quizId) {
  const data = loadData()
  data.quizzes = data.quizzes.filter((q) => q.id !== quizId)
  data.quizAttempts = data.quizAttempts.filter((a) => a.quizId !== quizId)
  saveData(data)
  return true
}

export function getQuizzesForTopic(topicId) {
  const data = loadData()
  return data.quizzes.filter((q) => q.topicId === topicId).sort((a, b) => a.number - b.number)
}

export function getQuizzesForClass(classId) {
  const data = loadData()
  return data.quizzes.filter((q) => q.classId === classId)
}

export function getQuizById(quizId) {
  const data = loadData()
  return data.quizzes.find((q) => q.id === quizId) || null
}

// --- Quiz Attempts ---
// attempt: { id, quizId, studentId, answers: [number], score, total, date }

// meta: { screenLeaves, lockedOut } from the screen-leave guard.
export function submitQuizAttempt(quizId, studentId, answers, questionTimes, meta = {}) {
  const data = loadData()
  const quiz = data.quizzes.find((q) => q.id === quizId)
  if (!quiz) return null
  const existing = getStudentArray(studentId, 'quizAttempts').find(a => a.quizId === quizId)
  if (existing) return null
  let score = 0
  quiz.questions.forEach((q, i) => {
    if (answers[i] === q.correctIndex) score++
  })
  const id = 'attempt-' + generateId(6)
  const student = data.students[studentId]
  const orgId = student?.orgId || null
  const term = orgId ? (data.organisations[orgId]?.activeTerm || null) : null
  const attempt = { id, quizId, studentId, answers, score, total: quiz.questions.length, date: new Date().toISOString(), questionTimes: questionTimes || [], questionCorrect: markPaper(quiz.questions, answers, id), term, orgId, ...screenMeta(meta) }
  mutateStudentArray(studentId, 'quizAttempts', (arr) => arr.push(attempt))
  archiveAttempt({ ...attempt, quizSetId: quizId }, quiz, 'checkpoint')
  return attempt
}

export function getAttemptsForStudent(studentId) {
  return getStudentArray(studentId, 'quizAttempts')
}

export function getAttemptForQuiz(quizId, studentId) {
  return getStudentArray(studentId, 'quizAttempts').find(a => a.quizId === quizId) || null
}

export function getAttemptsForQuiz(quizId) {
  const data = loadData()
  return data.quizAttempts.filter((a) => a.quizId === quizId)
}

export function deleteQuizAttempt(quizId, studentId) {
  mutateStudentArray(studentId, 'quizAttempts', (arr) => {
    const filtered = arr.filter(a => !(a.quizId === quizId && a.studentId === studentId))
    arr.length = 0
    arr.push(...filtered)
  })
  return true
}

export function saveReviewState(quizId, studentId, reviewState) {
  mutateStudentArray(studentId, 'quizAttempts', (arr) => {
    const attempt = arr.find(a => a.quizId === quizId && a.studentId === studentId)
    if (attempt) attempt.reviewState = reviewState
  })
  return true
}

export function getReviewState(quizId, studentId) {
  const attempt = getStudentArray(studentId, 'quizAttempts').find(a => a.quizId === quizId)
  return attempt?.reviewState || null
}

export function getQuizUnlockCount(studentId, classId) {
  const data = loadData()
  return data.scores.filter((s) => s.studentId === studentId && s.classId === classId).length
}

export function isQuizUnlocked(quizId, studentId) {
  const data = loadData()
  const quiz = data.quizzes.find((q) => q.id === quizId)
  if (!quiz) return false
  if (!quiz.unlockEventId) return true
  return data.scores.some((s) => s.studentId === studentId && s.testEventId === quiz.unlockEventId)
}

// --- Imported Quiz Sets ---

function friendlyQuizName(raw) {
  return raw
    .replace(/_/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .trim()
}

export function fixMojibake(text) {
  if (!text) return text
  return text
    // CP1252 mojibake (3-byte UTF-8 read as Windows-1252 then re-encoded)
    .replace(/\u00e2\u20ac\u02dc/g, '\u2018')
    .replace(/\u00e2\u20ac\u2122/g, '\u2019')
    .replace(/\u00e2\u20ac\u0153/g, '\u201c')
    .replace(/\u00e2\u20ac\u009d/g, '\u201d')
    .replace(/\u00e2\u20ac\u201c/g, '\u2013')
    .replace(/\u00e2\u20ac\u201d/g, '\u2014')
    .replace(/\u00e2\u20ac\u00a6/g, '\u2026')
    .replace(/\u00e2\u20ac\u2039/g, '\u2039')
    .replace(/\u00e2\u20ac\u203a/g, '\u203a')
    // ISO-8859-1 mojibake fallback (bytes 80-9F as control chars)
    .replace(/\u00e2\u0080\u0098/g, '\u2018')
    .replace(/\u00e2\u0080\u0099/g, '\u2019')
    .replace(/\u00e2\u0080\u009c/g, '\u201c')
    .replace(/\u00e2\u0080\u009d/g, '\u201d')
    .replace(/\u00e2\u0080\u0093/g, '\u2013')
    .replace(/\u00e2\u0080\u0094/g, '\u2014')
    .replace(/\u00e2\u0080\u00a6/g, '\u2026')
    // 2-byte sequences (same in Latin-1 and CP1252)
    .replace(/\u00c3\u0097/g, '\u00d7')
    .replace(/\u00c3\u00b7/g, '\u00f7')
    .replace(/\u00c2\u00a0/g, ' ')
    .replace(/\u00c2\u00b0/g, '\u00b0')
    .replace(/\u00c2\u00bd/g, '\u00bd')
    .replace(/\u00c2\u00bc/g, '\u00bc')
    .replace(/\u00c2\u00be/g, '\u00be')
    .replace(/\u00c2\u00b2/g, '\u00b2')
    .replace(/\u00c2\u00b3/g, '\u00b3')
    .replace(/\u00c3\u00a9/g, '\u00e9')
    .replace(/\u00c2\u00a3/g, '\u00a3')
    .replace(/\u00c2\u00ab/g, '\u00ab')
    .replace(/\u00c2\u00bb/g, '\u00bb')
}

export function unescapeHtml(text) {
  if (!text) return text
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&nbsp;/g, ' ')
}

function extractPrompt(html) {
  if (!html) return { body: '', prompt: '' }
  const parts = html.split(/<\/p>\s*/i).filter(Boolean)
  if (parts.length <= 1) return { body: html, prompt: '' }
  const lastRaw = parts.pop()
  const lastText = lastRaw.replace(/<[^>]*>/g, '').trim()
  if (lastText.endsWith('?') || lastText.endsWith(':') || /^(choose|select|which|what|how|find|calculate|determine|identify|complete|work out)/i.test(lastText)) {
    const promptParts = [lastRaw]
    while (parts.length > 0) {
      const prevText = parts[parts.length - 1].replace(/<[^>]*>/g, '').trim()
      if (prevText.endsWith('.') || prevText.endsWith('!') || prevText.endsWith('?') || prevText.endsWith(':') || prevText === '') break
      promptParts.unshift(parts.pop())
    }
    const prompt = promptParts.map(p => p.replace(/<p[^>]*>/gi, '').trim()).join(' ')
    const body = parts.map(p => p.endsWith('</p>') ? p : p + '</p>').join('')
    return { body, prompt }
  }
  return { body: html, prompt: '' }
}

function parseQuizMeta(key) {
  const termMatch = key.match(/T(\d)/)
  const yearMatch = key.match(/Y(\d+)/)
  const weekMatch = key.match(/W(\d+)/)
  return {
    term: termMatch ? `T${termMatch[1]}` : '',
    year: yearMatch ? `Y${yearMatch[1]}` : '',
    week: weekMatch ? `W${weekMatch[1]}` : '',
  }
}

export async function importQuizzesFromJSON(jsonArray, onProgress) {
  const data = loadData()
  if (!data.importedQuizSets) data.importedQuizSets = []
  if (!data.unassignedQuestions) data.unassignedQuestions = []
  const localSets = [...data.importedQuizSets]

  const unmatched = []
  for (const q of jsonArray) {
    if (!q || !q.title) continue
    const match = q.title.match(/^(.+?)Q(\d+)(?:\(([a-z])\))?$/)
    if (!match && q.answers) {
      const options = q.answers.map((a) => unescapeHtml(a.text))
      const correctIndex = q.answers.findIndex((a) => a.isCorrect)
      unmatched.push({
        id: 'uq-' + generateId(6),
        originalTitle: q.title,
        text: unescapeHtml(q.description || ''),
        options,
        correctIndex: correctIndex >= 0 ? correctIndex : 0,
        videoUrl: pickSolutionVideo(q),
        importedAt: Date.now(),
      })
      continue
    }
  }

  // Titled questions go through the classifier: composite CleverSpace items
  // (extracts, matching, drag sentences/summaries) are rebuilt into one
  // platform question each, and free-write questions (no answers) are kept.
  const plan = planImport(jsonArray.filter((q) => q && q.title && /^(.+?)Q(\d+)(?:\([a-z]\))?$/.test(q.title)))
  const entries = plan.sets.map((s) => [s.quizKey, s.questions])
  const typeCounts = { ...plan.totals.byType }
  const flagged = []
  const batchId = 'batch-' + Date.now()
  const added = []
  const duplicates = []
  // Same identity used to skip questions already in a set on re-import.
  const identity = (q) => `${q.type || 'multiple-choice'}|${(q.text || '').replace(/<[^>]*>/g, '').trim().slice(0, 100)}|${(q.descriptions || []).map((d) => (d.content || '').replace(/<[^>]*>/g, '').trim().slice(0, 40)).join('|')}`
  const storeHtml = async (html, key, number) => {
    try { return fixMojibake(await extractAndStoreImages(unescapeHtml(html || ''))) } catch (e) {
      console.warn(`Import: image extraction failed for ${key} Q${number}:`, e)
      return fixMojibake(unescapeHtml(html || ''))
    }
  }
  for (let i = 0; i < entries.length; i++) {
    const [key, questions] = entries[i]
    try {
      const newQs = []
      for (let pq of questions) {
        // A passage pasted into the question with no clear separator: Claude
        // says where the question ends and the passage starts.
        if (pq.needsAiSplit) {
          let ai
          try { ai = await (await import('../utils/readPassageSplit.js')).readPassageSplit(pq.text) } catch (e) { ai = { ok: false, error: e.message } }
          const rebuilt = ai.ok ? applyAiSplit(pq, ai) : null
          if (rebuilt) pq = rebuilt
          else pq.flags.push(`This item looks like it contains a passage but it could not be separated (${ai.error || 'passage not located'}) - imported as plain multiple choice.`)
        }
        const type = pq.type
        const q = {
          id: newQuestionId(),
          type,
          text: await storeHtml(pq.text, key, pq.number),
          prompt: '',
          explanation: '',
          videoUrl: pq.videoUrl || '',
          // Source question number (Q12 -> 1200, Q12(b) -> 1202) so a set whose
          // questions arrive across several import files stays in order.
          number: pq.number,
          // CleverSpace item numbers this question was built from; re-importing
          // them replaces this question rather than adding a copy.
          sourceItems: pq.source?.items || [],
          // Cloze, drag and matching already say which reading skill they test.
          tags: typeTagsFor({ type: pq.type }, subjectForQuizSet({ rawTitle: key })),
        }
        if (type === 'multiple-choice' || type === 'multi-description') {
          if (pq.prompt) {
            q.prompt = await storeHtml(pq.prompt, key, pq.number)
          } else {
            const split = extractPrompt(q.text)
            q.text = split.body
            q.prompt = split.prompt
          }
          q.options = (pq.options || []).map((o) => fixMojibake(unescapeHtml(o)))
          q.correctIndex = pq.correctIndex
        }
        if (type === 'dropdown-cloze') {
          q.blanks = pq.blanks.map((b) => ({ ...b, options: b.options.map((o) => fixMojibake(unescapeHtml(o))) }))
        }
        if (pq.descriptions) {
          q.descriptions = []
          for (const d of pq.descriptions) q.descriptions.push({ title: d.title, content: await storeHtml(d.content, key, pq.number) })
        }
        if (type === 'multi-matching') q.matchQuestions = pq.matchQuestions
        if (type === 'drag-sentence' || type === 'drag-summary') {
          q.dragType = pq.dragType
          q.correctOrder = pq.correctOrder
          q.gapNumbers = pq.gapNumbers
          q.summaryOptions = pq.summaryOptions
          // CleverSpace keeps the option sentences only as an image; read them.
          let read = null
          if (pq.optionsImage) {
            try { read = await (await import('../utils/readOptionImage.js')).readOptionImage(pq.optionsImage) } catch (e) { read = { ok: false, error: e.message } }
          }
          if (read?.ok) {
            const n = Math.max(read.options.length, pq.summaryOptions.length)
            q.summaryOptions = Array.from({ length: n }, (_, k) => read.options[k] || '')
            if (read.options.some((o) => !o)) pq.flags.push('Some option sentences could not be read from the image - check them.')
          } else if (pq.optionsImage) {
            // Keep the image in the passage so students still see the options.
            q.text = await storeHtml(`${pq.text}<p><img src="${pq.optionsImage}" alt="Options A-G"></p>`, key, pq.number)
            pq.flags.push(`Option sentences not read automatically (${read?.error || 'unknown error'}) - the options image is shown in the passage; type the sentences in Quiz Builder.`)
          }
        }
        if (pq.flags?.length) { q.needsReview = true; q.reviewReason = pq.flags.join(' '); flagged.push({ quiz: key, number: pq.number, type, flags: pq.flags }) }
        newQs.push(q)
      }

      const existingIdx = localSets.findIndex((s) => s.rawTitle === key)
      if (existingIdx !== -1) {
        const existing = localSets[existingIdx]
        // Rebuild: an existing question made from the same CleverSpace items
        // (recorded in sourceItems, or its item number for sets from the old
        // importer, which made every item plain multiple choice) is replaced by
        // the newly built one. It keeps its id, so students' dojo cards, reports
        // and past attempts stay linked. The set itself is kept.
        const itemsOf = (eq) => (eq.sourceItems?.length ? eq.sourceItems : typeof eq.number === 'number' ? [Math.floor(eq.number / 100)] : [])
        let rebuilt = 0
        const toAdd = []
        for (const nq of newQs) {
          const items = new Set(nq.sourceItems)
          const covered = existing.questions.filter((eq) => itemsOf(eq).some((n) => items.has(n)))
          // A cloze passage split across export files: fill in the gaps of the
          // one already here instead of replacing it with a partial copy.
          // (mergeCloze on a copy is just the "same passage?" test.)
          const clozeHere = nq.type === 'dropdown-cloze' && existing.questions.find((eq) => eq.type === 'dropdown-cloze' && mergeCloze({ ...eq }, nq))
          if (clozeHere && mergeCloze(clozeHere, nq)) {
            clozeHere.sourceItems = [...new Set([...itemsOf(clozeHere), ...nq.sourceItems])].sort((a, b) => a - b)
            existing.questions = existing.questions.filter((eq) => eq === clozeHere || !covered.includes(eq))
            rebuilt++
            continue
          }
          if (covered.length) {
            const keep = covered.find((eq) => itemsOf(eq)[0] === nq.sourceItems[0]) || covered[0]
            nq.id = keep.id || nq.id
            if (keep.explanation && !nq.explanation) nq.explanation = keep.explanation
            if (keep.videoUrl && !nq.videoUrl) nq.videoUrl = keep.videoUrl
            if (keep.tags?.length) nq.tags = [...new Set([...(nq.tags || []), ...keep.tags])]
            existing.questions = existing.questions.filter((eq) => !covered.includes(eq))
            existing.questions.push(nq)
            rebuilt++
            continue
          }
          toAdd.push(nq)
        }
        if (rebuilt) existing.questions.sort((a, b) => (a.number ?? 0) - (b.number ?? 0))
        const existingKeys = new Set(existing.questions.map(identity))
        const fresh = toAdd.filter((q) => !existingKeys.has(identity(q)))
        // Questions already in the set still pick up a solution video they
        // were imported without.
        const byKey = new Map(newQs.map((q) => [identity(q), q]))
        for (const eq of existing.questions) {
          if (eq.videoUrl) continue
          const match = byKey.get(identity(eq))
          if (match?.videoUrl) eq.videoUrl = match.videoUrl
        }
        duplicates.push({ title: existing.friendlyTitle || existing.rawTitle, existingCount: existing.questions.length, newInFile: newQs.length, appended: fresh.length, rebuilt, replaced: rebuilt > 0 })
        if (fresh.length > 0) {
          existing.questions.push(...fresh)
          if (existing.questions.every((eq) => typeof eq.number === 'number')) {
            existing.questions.sort((a, b) => a.number - b.number)
          }
        }
        added.push(existing)
      } else {
        const meta = parseQuizMeta(key)
        const set = {
          id: 'imp-' + generateId(6),
          batchId,
          rawTitle: key,
          friendlyTitle: friendlyQuizName(key),
          term: meta.term,
          year: meta.year,
          week: meta.week,
          questions: newQs,
        }
        localSets.push(set)
        added.push(set)
      }
    } catch (e) {
      console.error(`Import: failed to process quiz "${key}":`, e)
    }
    if (onProgress) onProgress(i + 1, entries.length)
  }

  for (const uq of unmatched) {
    try {
      uq.text = fixMojibake(await extractAndStoreImages(uq.text))
    } catch (e) {
      uq.text = fixMojibake(uq.text)
    }
    uq.options = uq.options.map((o) => fixMojibake(o))
    const existing = data.unassignedQuestions.findIndex((x) => x.originalTitle === uq.originalTitle)
    if (existing !== -1) data.unassignedQuestions.splice(existing, 1)
    data.unassignedQuestions.push(uq)
  }

  data.importedQuizSets = localSets
  saveData(data)
  // Which numbered items each paper actually contained. A paper that starts at
  // Q9, or skips numbers, was only partly exported - that is a scrape problem,
  // not an import one, and the teacher needs to see the difference.
  const coverage = plan.sets
    .filter((set) => !set.coverage.complete)
    .map((set) => ({ quiz: friendlyQuizName(set.quizKey), detail: describeCoverage(set.coverage), missing: set.coverage.missing.length }))
    .sort((a, b) => b.missing - a.missing)
  return { added, unassignedCount: unmatched.length, unmatchedTitles: unmatched.map((u) => u.originalTitle), duplicates, typeCounts, flagged, coverage, sourceCount: plan.totals.sourceQuestions, platformCount: plan.totals.platformQuestions }
}

export function importQuizSetsFromPDF(sections, meta) {
  const data = loadData()
  if (!data.importedQuizSets) data.importedQuizSets = []

  const batchId = 'batch-' + Date.now()
  const added = []

  for (const section of sections) {
    const rawTitle = (meta.subject + meta.term + meta.year + meta.week + '_' + section.sectionTitle).replace(/\s+/g, '')
    // A booklet is not all multiple choice. What the reader decided each
    // question is comes through here, so a question asked over ruled lines
    // stays a question asked over ruled lines.
    const questions = (section.questions || []).map((q) => {
      const kind = q.type === 'free-response' || q.type === 'writing' ? q.type : 'multiple-choice'
      // A comprehension set is one passage and several questions about it. The
      // student reads the passage on the left and answers on the right, so the
      // passage is the question's content and the question itself is its
      // statement. Where there is nothing to read, the question stays in the
      // content area on its own, as it always has.
      const passage = String(q.passage || '').trim()
      const asked = String(q.text || '').trim()
      const base = {
        type: kind,
        text: passage || asked,
        prompt: passage ? asked : '',
        explanation: '',
        needsReview: !!q.needsReview,
        reviewReason: q.reviewReason || '',
        originalType: q.originalType || 'mcq',
      }
      if (kind === 'writing') return { ...base, prompt: q.text || '' }
      if (kind === 'free-response') {
        return {
          ...base,
          // The statement belongs beside the answer box, where a student
          // answering looks for it, whether or not there is a passage to read.
          text: passage,
          prompt: asked,
          modelAnswer: q.modelAnswer || '',
          marks: Number(q.marks) > 0 ? Math.round(Number(q.marks)) : 1,
          // Without the answer it is marked against, nobody can mark it.
          needsReview: !!q.needsReview || !String(q.modelAnswer || '').trim(),
          reviewReason: q.reviewReason
            || (String(q.modelAnswer || '').trim() ? '' : 'No model answer was found for this written answer.'),
        }
      }
      return {
        ...base,
        options: q.options || [],
        correctIndex: typeof q.correctIndex === 'number' ? q.correctIndex : 0,
      }
    })

    if (questions.length === 0) continue

    const set = {
      id: 'imp-' + generateId(6),
      batchId,
      rawTitle,
      friendlyTitle: (meta.subject ? meta.subject + ' ' : '') + section.sectionTitle,
      term: meta.term,
      year: meta.year,
      week: meta.week,
      pdfImport: true,
      questions,
    }
    data.importedQuizSets.push(set)
    added.push(set)
  }

  saveData(data)
  return added
}

/**
 * Pulls the current version of one quiz set from the cloud, so a student who
 * signed in before a teacher's edit still sits the paper as it stands now.
 * @returns {Promise<object|null>}
 */
export async function refreshQuizSetFromCloud(quizSetId) {
  const fresh = await refreshQuizSet(quizSetId)
  return fresh || getImportedQuizSet(quizSetId)
}

/**
 * The quiz sets a teacher built, newest meta filled in.
 *
 * The daily reading quest writes six sets a night, which over a year is two
 * thousand of them. They are left out unless asked for, so a library of
 * papers somebody chose to make does not drown in papers nobody chose. The
 * quest's own panel lists today's and opens the editor on them directly.
 *
 * @param {string} [termFilter]
 * @param {{includeQuest?: boolean}} [opts]
 */
export function getImportedQuizSets(termFilter, opts = {}) {
  const data = loadData()
  const pool = opts.includeQuest
    ? (data.importedQuizSets || [])
    : (data.importedQuizSets || []).filter((s) => s && !s.questPaper)
  const sets = pool.map((s) => {
    if (s.year === undefined || s.week === undefined) {
      const meta = parseQuizMeta(s.rawTitle || '')
      if (!s.year) s.year = meta.year
      if (!s.week) s.week = meta.week
    }
    return s
  })
  if (!termFilter) return sets
  return sets.filter((s) => !s.term || s.term === termFilter)
}

export function getTrialTests(termFilter) {
  const data = loadData()
  const sets = (data.importedQuizSets || []).filter((s) => s.trialTest).map((s) => {
    if (s.year === undefined || s.week === undefined) {
      const meta = parseQuizMeta(s.rawTitle || '')
      if (!s.year) s.year = meta.year
      if (!s.week) s.week = meta.week
    }
    return s
  })
  if (!termFilter) return sets
  return sets.filter((s) => s.term === termFilter)
}

export function mergeImportedQuizSets(keepId, mergeId) {
  const data = loadData()
  const sets = data.importedQuizSets || []
  const keep = sets.find((s) => s.id === keepId)
  const merge = sets.find((s) => s.id === mergeId)
  if (!keep || !merge) return null
  const existingNums = new Set(keep.questions.map((q) => q.number))
  let maxNum = keep.questions.reduce((m, q) => Math.max(m, q.number || 0), 0)
  for (const q of merge.questions) {
    if (existingNums.has(q.number)) {
      maxNum++
      keep.questions.push({ ...q, number: maxNum })
    } else {
      keep.questions.push({ ...q })
    }
  }
  keep.questions.sort((a, b) => (a.number || 0) - (b.number || 0))
  data.importedQuizSets = sets.filter((s) => s.id !== mergeId)
  saveData(data)
  return keep
}

export function getImportedQuizSet(id) {
  const data = loadData()
  return (data.importedQuizSets || []).find((s) => s.id === id) || null
}

// Every quiz-set question carries a permanent id so attempts' dojo cards,
// reports and reviews can find it again after edits or reordering.
export function newQuestionId() {
  return 'q-' + generateId(10)
}

function withQuestionIds(questions) {
  return (questions || []).map((q) => (q.id ? q : { ...q, id: newQuestionId() }))
}

/**
 * Teacher-side, one-off: moves course covers, class images and organisation
 * logos that were saved as embedded data URIs into cloud storage, keeping only
 * the link. Embedded pictures were 150-400 KB each and pushed the shared
 * content and core records towards Firestore's 1 MiB per-record limit.
 * @returns {Promise<number>} images moved
 */
let _imageMigration = null
export function moveEmbeddedImagesToStorage() {
  // Once per page load: a second concurrent run would re-upload values the
  // first had already replaced with links.
  if (!_imageMigration) _imageMigration = runImageMigration()
  return _imageMigration
}

async function runImageMigration() {
  const { uploadImage } = await import('./imageStore.js')
  const data = loadData()
  const targets = [
    ...(data.courses || []).map((c) => [c, 'image']),
    ...Object.values(data.classes || {}).map((c) => [c, 'image']),
    ...Object.values(data.organisations || {}).map((o) => [o, 'logo']),
  ].filter(([obj, field]) => typeof obj?.[field] === 'string' && obj[field].startsWith('data:image'))
  let moved = 0
  for (const [obj, field] of targets) {
    const dataUri = obj[field]
    if (!String(dataUri).startsWith('data:image')) continue
    try {
      obj[field] = await uploadImage(dataUri)
      moved++
    } catch (e) {
      console.warn('Could not move an embedded image to storage; leaving it in place:', e)
    }
  }
  if (moved) saveData(data)
  return moved
}

/** Teacher-side backfill: give ids to questions in sets saved before ids existed. */
export function backfillQuestionIds() {
  const data = loadData()
  let changed = 0
  for (const set of data.importedQuizSets || []) {
    if ((set.questions || []).some((q) => !q.id)) {
      set.questions = withQuestionIds(set.questions)
      changed++
    }
  }
  if (changed) saveData(data)
  return changed
}

export function updateImportedQuizSet(id, updates) {
  const data = loadData()
  const set = (data.importedQuizSets || []).find((s) => s.id === id)
  if (!set) return null
  if (updates.questions) updates = { ...updates, questions: withQuestionIds(updates.questions) }

  // An explanation argues for a particular answer. Change the answer and every
  // word written about that question - the teacher's own explanation, the
  // per-option notes, and the AI copy shared with other students - is now
  // arguing for the wrong one, so the whole solution side is wiped and will be
  // written again from the corrected question.
  let wipedKeys = []
  // Everything the shared cache must let go of: the questions whose answer
  // moved, and the questions that merely read differently now. The first
  // loses the teacher's own explanation as well - it argues for the wrong
  // answer - while the second keeps it, because a teacher's words are theirs
  // to replace.
  const deadIds = updates.questions
    ? [...new Set([
      ...changedAnswerKeys(set.questions, updates.questions),
      ...changedWordingIds(set.questions, updates.questions),
    ])]
    : []
  if (updates.questions) {
    const changed = new Set(changedAnswerKeys(set.questions, updates.questions))
    if (changed.size) {
      updates.questions = updates.questions.map((q) => {
        if (!changed.has(q.id)) return q
        const { explanation, ...rest } = q
        return rest
      })
      wipedKeys = updates.questions
        .map((q, i) => (changed.has(q.id) ? (q.id ? `q_${q.id}` : `i_${i}`) : null))
        .filter(Boolean)
    }
  }

  // Deleting a question shifts every answer after it, and attempts store
  // answers by position. Work out where each surviving question moved to and
  // rewrite the stored answers to match, so old work still marks against the
  // questions it was actually given.
  if (updates.questions && set.questions?.length) {
    const before = set.questions
    const after = updates.questions
    const newIndexById = new Map(after.map((q, i) => [q.id, i]))
    const removed = before.some((q) => q.id && !newIndexById.has(q.id))
    if (removed) {
      const moves = before.map((q) => (q.id && newIndexById.has(q.id) ? newIndexById.get(q.id) : -1))
      remapAttemptAnswers(id, moves, after.length)
    }
  }

  Object.assign(set, updates)
  saveData(data)
  if (wipedKeys.length) {
    clearAiExplanationCache(id)
    deleteAiExplanations(id, wipedKeys)
  }
  // Sweeps up what the wipe above does not reach: reworded questions, deleted
  // ones, and the gap and match entries hanging off either.
  if (updates.questions) {
    pruneAiExplanations(id, deadIds, updates.questions)
      .catch((e) => console.warn('Could not tidy the shared explanations:', e))
  }
  return set
}

/**
 * Moves every stored answer to where its question now sits, for every student
 * who has sat this quiz. `moves[oldIndex]` is the new index, or -1 when the
 * question is gone; answers to deleted questions are dropped.
 */
function remapAttemptAnswers(quizSetId, moves, newLength) {
  const caches = getAllStudentCaches()
  for (const studentId of Object.keys(caches)) {
    for (const key of ['homeworkAttempts', 'homeworkRedos']) {
      const attempts = getStudentArray(studentId, key).filter((a) => a.quizSetId === quizSetId)
      if (!attempts.length) continue
      mutateStudentArray(studentId, key, (arr) => {
        for (const a of arr) {
          if (a.quizSetId !== quizSetId || !Array.isArray(a.answers)) continue
          const answers = new Array(newLength).fill(-1)
          const times = new Array(newLength).fill(0)
          moves.forEach((to, from) => {
            if (to < 0) return
            answers[to] = a.answers[from] ?? -1
            times[to] = a.questionTimes?.[from] ?? 0
          })
          a.answers = answers
          a.questionTimes = times
        }
      })
    }
  }
}

export function deleteImportedQuizSet(id) {
  const data = loadData()
  const set = (data.importedQuizSets || []).find((s) => s.id === id)
  const removedAttemptIds = new Set()
  for (const a of [...(data.homeworkAttempts || []), ...(data.homeworkRedos || [])]) {
    if (a.quizSetId === id) removedAttemptIds.add(a.id)
  }
  data.importedQuizSets = (data.importedQuizSets || []).filter((s) => s.id !== id)
  data.homeworkAttempts = (data.homeworkAttempts || []).filter(a => a.quizSetId !== id)
  data.homeworkRedos = (data.homeworkRedos || []).filter(a => a.quizSetId !== id)
  data.homeworkProgress = (data.homeworkProgress || []).filter(p => p.quizSetId !== id)
  data.questionReports = (data.questionReports || []).filter(r => r.quizSetId !== id)
  if (removedAttemptIds.size > 0) {
    data.writingMarks = (data.writingMarks || []).filter(m => !removedAttemptIds.has(m.attemptId))
    data.shortAnswerMarks = (data.shortAnswerMarks || []).filter(m => !removedAttemptIds.has(m.attemptId))
  }
  for (const course of (data.courses || [])) {
    for (const mod of course.modules) {
      mod.quizSetIds = (mod.quizSetIds || []).filter(qid => qid !== id)
    }
  }
  saveData(data)
  const affectedStudentIds = Object.keys(data.students || {})
  for (const sid of affectedStudentIds) {
    const sData = loadStudentData(sid)
    if (!sData || !sData._migrated) continue
    let changed = false
    if (sData.homeworkAttempts?.length) { const len = sData.homeworkAttempts.length; sData.homeworkAttempts = sData.homeworkAttempts.filter(a => a.quizSetId !== id); if (sData.homeworkAttempts.length !== len) changed = true }
    if (sData.homeworkRedos?.length) { const len = sData.homeworkRedos.length; sData.homeworkRedos = sData.homeworkRedos.filter(a => a.quizSetId !== id); if (sData.homeworkRedos.length !== len) changed = true }
    if (sData.homeworkProgress?.length) { const len = sData.homeworkProgress.length; sData.homeworkProgress = sData.homeworkProgress.filter(p => p.quizSetId !== id); if (sData.homeworkProgress.length !== len) changed = true }
    if (sData.quizAttempts?.length) { const len = sData.quizAttempts.length; sData.quizAttempts = sData.quizAttempts.filter(a => a.quizId !== id); if (sData.quizAttempts.length !== len) changed = true }
    if (changed) saveStudentData(sid, sData, ['homeworkAttempts', 'homeworkRedos', 'homeworkProgress', 'quizAttempts'])
  }
  if (set) {
    const imageKeys = []
    for (const q of set.questions) imageKeys.push(...findImageRefs(q.text))
    if (imageKeys.length > 0) deleteImages(imageKeys)
  }
  return true
}

export function getLastImportBatch() {
  const data = loadData()
  const sets = data.importedQuizSets || []
  const batches = [...new Set(sets.filter((s) => s.batchId).map((s) => s.batchId))]
  if (batches.length === 0) return null
  const lastBatch = batches.sort().pop()
  const batchSets = sets.filter((s) => s.batchId === lastBatch)
  return { batchId: lastBatch, count: batchSets.length, sets: batchSets }
}

export function undoLastImport() {
  const batch = getLastImportBatch()
  if (!batch) return 0
  const data = loadData()
  const toRemove = (data.importedQuizSets || []).filter((s) => s.batchId === batch.batchId)
  const imageKeys = []
  for (const set of toRemove) {
    for (const q of set.questions) imageKeys.push(...findImageRefs(q.text))
  }
  data.importedQuizSets = (data.importedQuizSets || []).filter((s) => s.batchId !== batch.batchId)
  saveData(data)
  if (imageKeys.length > 0) deleteImages(imageKeys)
  return toRemove.length
}

// --- Unassigned Questions ---

export function getUnassignedQuestions() {
  const data = loadData()
  return data.unassignedQuestions || []
}

export function deleteUnassignedQuestion(id) {
  const data = loadData()
  const q = (data.unassignedQuestions || []).find((x) => x.id === id)
  if (q) {
    const imageKeys = findImageRefs(q.text)
    if (imageKeys.length > 0) deleteImages(imageKeys)
  }
  data.unassignedQuestions = (data.unassignedQuestions || []).filter((x) => x.id !== id)
  saveData(data)
}

export function clearUnassignedQuestions() {
  const data = loadData()
  const all = data.unassignedQuestions || []
  const imageKeys = []
  for (const q of all) imageKeys.push(...findImageRefs(q.text))
  if (imageKeys.length > 0) deleteImages(imageKeys)
  data.unassignedQuestions = []
  saveData(data)
}

export function createQuizFromUnassigned(questionIds, title) {
  const data = loadData()
  if (!data.importedQuizSets) data.importedQuizSets = []
  const pool = data.unassignedQuestions || []
  const selected = questionIds.map((id) => pool.find((q) => q.id === id)).filter(Boolean)
  if (selected.length === 0) return null
  const set = {
    id: 'imp-' + generateId(6),
    batchId: 'manual-' + Date.now(),
    rawTitle: title,
    friendlyTitle: title,
    term: '',
    year: '',
    week: '',
    questions: selected.map((q, i) => {
      const split = extractPrompt(q.text)
      return {
        number: i + 1,
        text: split.body,
        prompt: split.prompt,
        options: q.options,
        correctIndex: q.correctIndex,
        explanation: '',
      }
    }),
  }
  data.importedQuizSets.push(set)
  data.unassignedQuestions = pool.filter((q) => !questionIds.includes(q.id))
  saveData(data)
  return set
}

/**
 * An empty paper, to be written rather than imported.
 *
 * Everything in the library arrived from a PDF or a JSON file, so a teacher
 * who simply wanted to write four questions had to import something first and
 * delete it. This makes the paper and one blank question to start on; it lands
 * in whichever folder is open, like an imported one would.
 *
 * @param {string} title what to call it
 * @param {string|null} folderId the folder to put it in, or null for the top
 * @returns {object} the new set
 */
export function createBlankQuizSet(title, folderId = null) {
  const data = loadData()
  if (!data.importedQuizSets) data.importedQuizSets = []
  const set = {
    id: 'imp-' + generateId(6),
    batchId: 'manual-' + Date.now(),
    rawTitle: title,
    friendlyTitle: title,
    term: '',
    year: '',
    week: '',
    folderId: folderId || null,
    questions: [{
      number: 1,
      type: 'multiple-choice',
      text: '',
      prompt: '',
      options: ['', '', '', ''],
      correctIndex: 0,
      explanation: '',
    }],
  }
  data.importedQuizSets.push(set)
  saveData(data)
  return set
}

// --- Quiz Folders ---

export function getQuizFolders(orgId) {
  const data = loadData()
  return (data.quizFolders || []).filter(f => f.orgId === orgId)
}

export function createQuizFolder(name, orgId, parentId = null) {
  const data = loadData()
  if (!data.quizFolders) data.quizFolders = []
  const id = 'qf-' + generateId(6)
  const folder = { id, name, orgId, parentId }
  data.quizFolders.push(folder)
  saveData(data)
  return folder
}

export function renameQuizFolder(folderId, name) {
  const data = loadData()
  const folder = (data.quizFolders || []).find(f => f.id === folderId)
  if (!folder) return null
  folder.name = name
  saveData(data)
  return folder
}

export function deleteQuizFolder(folderId) {
  const data = loadData()
  const folder = (data.quizFolders || []).find(f => f.id === folderId)
  if (!folder) return false
  const parentId = folder.parentId || null
  for (const s of data.importedQuizSets || []) {
    if (s.folderId === folderId) s.folderId = parentId
  }
  for (const f of data.quizFolders || []) {
    if (f.parentId === folderId) f.parentId = parentId
  }
  data.quizFolders = (data.quizFolders || []).filter(f => f.id !== folderId)
  saveData(data)
  return true
}

export function getFolderPath(folderId) {
  const data = loadData()
  const folders = data.quizFolders || []
  const path = []
  let current = folderId
  while (current) {
    const f = folders.find(x => x.id === current)
    if (!f) break
    path.unshift(f)
    current = f.parentId
  }
  return path
}

// --- Courses ---

export function createCourse(name, classId, orgId, term = '') {
  const data = loadData()
  if (!data.courses) data.courses = []
  const id = 'course-' + generateId(6)
  const course = { id, name, classId, orgId, term, modules: [] }
  data.courses.push(course)
  saveData(data)
  return course
}

export function updateCourse(courseId, updates) {
  const data = loadData()
  const course = (data.courses || []).find((c) => c.id === courseId)
  if (!course) return null
  if (updates.name !== undefined) course.name = updates.name
  if (updates.classId !== undefined) course.classId = updates.classId
  if (updates.image !== undefined) course.image = updates.image
  if (updates.term !== undefined) course.term = updates.term
  saveData(data)
  return course
}

export function deleteCourse(courseId) {
  const data = loadData()
  data.courses = (data.courses || []).filter((c) => c.id !== courseId)
  saveData(data)
  return true
}

export function getCoursesForOrg(orgId) {
  const data = loadData()
  return (data.courses || []).filter((c) => c.orgId === orgId)
}

export function getCourseById(courseId) {
  const data = loadData()
  return (data.courses || []).find((c) => c.id === courseId) || null
}

export function addModuleToCourse(courseId, name) {
  const data = loadData()
  const course = (data.courses || []).find((c) => c.id === courseId)
  if (!course) return null
  const id = 'mod-' + generateId(6)
  const mod = { id, name, quizSetIds: [] }
  course.modules.push(mod)
  saveData(data)
  return mod
}

export function updateModule(courseId, moduleId, updates) {
  const data = loadData()
  const course = (data.courses || []).find((c) => c.id === courseId)
  if (!course) return null
  const mod = course.modules.find((m) => m.id === moduleId)
  if (!mod) return null
  if (updates.name !== undefined) mod.name = updates.name
  if (updates.quizSetIds !== undefined) mod.quizSetIds = updates.quizSetIds
  saveData(data)
  return mod
}

export function deleteModule(courseId, moduleId) {
  const data = loadData()
  const course = (data.courses || []).find((c) => c.id === courseId)
  if (!course) return false
  course.modules = course.modules.filter((m) => m.id !== moduleId)
  saveData(data)
  return true
}

export function assignQuizToModule(courseId, moduleId, quizSetId) {
  const data = loadData()
  const course = (data.courses || []).find((c) => c.id === courseId)
  if (!course) return false
  const mod = course.modules.find((m) => m.id === moduleId)
  if (!mod) return false
  if (!mod.quizSetIds.includes(quizSetId)) mod.quizSetIds.push(quizSetId)
  saveData(data)
  return true
}

export function removeQuizFromModule(courseId, moduleId, quizSetId) {
  const data = loadData()
  const course = (data.courses || []).find((c) => c.id === courseId)
  if (!course) return false
  const mod = course.modules.find((m) => m.id === moduleId)
  if (!mod) return false
  mod.quizSetIds = mod.quizSetIds.filter((id) => id !== quizSetId)
  saveData(data)
  return true
}

export function getAssignedQuizSetIds() {
  const data = loadData()
  const ids = new Set()
  for (const course of (data.courses || [])) {
    for (const mod of (course.modules || [])) {
      for (const qsId of (mod.quizSetIds || [])) ids.add(qsId)
    }
  }
  return ids
}

/**
 * Whether a course is for this student.
 *
 * A course belongs to a class, and by default everyone in that class takes it.
 * A teacher can narrow it to named students instead - `studentIds` on the
 * course - for a stream, an extension group, or a catch-up set. No list at all
 * means the whole class, so courses made before this existed keep working.
 */
export function courseIncludesStudent(course, studentId) {
  if (!course) return false
  if (!Array.isArray(course.studentIds)) return true
  return course.studentIds.includes(studentId)
}

export function getCoursesForStudent(studentId) {
  const data = loadData()
  const studentClassIds = Object.entries(data.classes)
    .filter(([, cls]) => cls.studentIds.includes(studentId))
    .map(([id]) => id)
  return (data.courses || []).filter((c) => studentClassIds.includes(c.classId) && courseIncludesStudent(c, studentId))
}

/**
 * The students taking a course: the named list if there is one, otherwise
 * everyone on the class roll.
 */
export function getCourseStudentIds(courseId) {
  const data = loadData()
  const course = (data.courses || []).find((c) => c.id === courseId)
  if (!course) return []
  const roll = (data.classes[course.classId]?.studentIds) || []
  if (!Array.isArray(course.studentIds)) return [...roll]
  return roll.filter((id) => course.studentIds.includes(id))
}

/** True when the course is open to the whole class rather than a named list. */
export function courseTakesWholeClass(courseId) {
  const data = loadData()
  const course = (data.courses || []).find((c) => c.id === courseId)
  return !!course && !Array.isArray(course.studentIds)
}

/**
 * Sets who takes a course. Passing null restores "everyone in the class",
 * which is also what a new course starts as.
 */
export function setCourseStudentIds(courseId, studentIds) {
  const data = loadData()
  const course = (data.courses || []).find((c) => c.id === courseId)
  if (!course) return null
  if (studentIds === null) delete course.studentIds
  else course.studentIds = [...new Set(studentIds)]
  saveData(data)
  return course
}

// ------------------------------------------------------------
// Trial test courses
//
// A trial test runs like the real thing: the papers are sat one after another
// rather than a module a week, nobody sees a mark until the teacher releases
// them, and what comes back is a ranked report across the whole sitting rather
// than a score per quiz.
// ------------------------------------------------------------

/** Marks a course as a trial test (or back to an ordinary course). */
export function setCourseTrialTest(courseId, isTrial) {
  const data = loadData()
  const course = (data.courses || []).find((c) => c.id === courseId)
  if (!course) return null
  if (isTrial) course.trialTest = true
  else { delete course.trialTest; delete course.resultsReleased; delete course.resultsReleasedAt }
  saveData(data)
  return course
}

/** Publishes every mark in a trial test course to its students. */
export function setTrialResultsReleased(courseId, released) {
  const data = loadData()
  const course = (data.courses || []).find((c) => c.id === courseId)
  if (!course) return null
  if (released) {
    course.resultsReleased = true
    course.resultsReleasedAt = new Date().toISOString()
  } else {
    delete course.resultsReleased
    delete course.resultsReleasedAt
  }
  saveData(data)
  return course
}

/** The course a quiz set belongs to for this student, or null. */
export function courseForQuizSet(quizSetId, studentId) {
  const data = loadData()
  for (const course of data.courses || []) {
    if (studentId && !courseIncludesStudent(course, studentId)) continue
    if ((course.modules || []).some((m) => (m.quizSetIds || []).includes(quizSetId))) return course
  }
  return null
}

/**
 * Whether a student may see marks for this quiz yet. Always true outside a
 * trial test course; inside one, only once the teacher has released them.
 */
export function quizResultsVisible(quizSetId, studentId) {
  const course = courseForQuizSet(quizSetId, studentId)
  if (!course || !course.trialTest) return true
  return !!course.resultsReleased
}

/**
 * How many modules this student has opened.
 *
 * An ordinary course opens a module a week. A trial test opens the next paper
 * as soon as every quiz in the current one has been attempted - a student sits
 * the papers in order, at their own pace, not a week apart.
 */
/**
 * How many of a course's modules a student may open.
 *
 * Homework used to be released a module a week, counted from the day the
 * student first opened the course: a week per module, and the rest behind a
 * padlock. That is off. A module unlock will replace it, decided by the
 * school rather than by the calendar, and until then every module of a
 * homework course is open.
 *
 * A trial test is not weekly and never was. Its papers are sat in order, each
 * opening as the one before it is finished, which is the point of a trial, so
 * that is left alone.
 *
 * What a student is *expected* to have done by now is a different question,
 * and still weekly - see getExpectedModuleCount. Opening the course early is
 * allowed; the list of what is due has not moved.
 */
export function getUnlockedModuleCountForCourse(course, studentId) {
  if (!course) return 0
  const modules = course.modules || []
  if (course.trialTest) {
    const start = getHomeworkStart(studentId, course.id)
    if (!start) return 0
    const attempts = getStudentArray(studentId, 'homeworkAttempts')
    const done = (ids) => (ids || []).length > 0 && (ids || []).every((id) => attempts.some((a) => a.quizSetId === id))
    let unlocked = 1
    for (const mod of modules) {
      if (done(mod.quizSetIds)) unlocked++
      else break
    }
    return Math.min(unlocked, modules.length)
  }
  return modules.length
}

/**
 * How far through a course a student is meant to be by now, a module a week
 * from the day they started it.
 *
 * This is the pace, not a gate. It is what "due" and "overdue" are counted
 * against, so that turning the padlocks off did not turn a term's homework
 * into one list of sixty papers all due today.
 */
export function getExpectedModuleCount(course, studentId) {
  if (!course) return 0
  const modules = course.modules || []
  if (course.trialTest) return modules.length
  const start = getHomeworkStart(studentId, course.id)
  if (!start) return 0
  const days = Math.floor((Date.now() - new Date(start.startedDate).getTime()) / (1000 * 60 * 60 * 24))
  return Math.min(Math.floor(days / 7) + 1, modules.length)
}

function median(nums) {
  if (!nums.length) return null
  const s = [...nums].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2)
}

/**
 * The report for one trial test course.
 *
 * Every paper carries the same weight and the sitting is marked out of 100, so
 * a four paper trial is 25 marks each. Cohort figures come from the
 * server-maintained quizStats documents, which every signed-in user may read -
 * a student never reads another student's document to find their rank.
 *
 * @returns {null|{released:boolean, papers:Array, overall:object, weaknesses:Array}}
 */
export function getTrialCourseReport(courseId, studentId) {
  const data = loadData()
  const course = (data.courses || []).find((c) => c.id === courseId)
  if (!course || !course.trialTest) return null

  const quizSetIds = []
  for (const mod of course.modules || []) for (const id of mod.quizSetIds || []) quizSetIds.push(id)
  if (!quizSetIds.length) return null

  const weight = 100 / quizSetIds.length
  const myAttempts = getStudentArray(studentId, 'homeworkAttempts')
  // Two comparisons matter and they answer different questions: how a student
  // sits among the classmates taking this trial with them, and how they sit
  // against everyone who has ever sat these papers.
  const cohortIds = new Set(getCourseStudentIds(courseId).map(String))

  const spread = (rows, mine) => {
    const pcts = rows.map((r) => r.pct)
    const sorted = [...pcts].sort((a, b) => b - a)
    return {
      sat: rows.length,
      average: pcts.length ? Math.round(pcts.reduce((a, b) => a + b, 0) / pcts.length) : null,
      median: median(pcts),
      top: sorted.length ? sorted[0] : null,
      percentile: mine && pcts.length > 1
        ? Math.round((pcts.filter((p) => p < mine.pct).length / pcts.length) * 100)
        : null,
      rank: mine && pcts.length ? sorted.indexOf(mine.pct) + 1 : null,
    }
  }

  // pct per student per paper, from the shared aggregate.
  const perPaper = quizSetIds.map((qsId) => {
    subscribeQuizStats(qsId)
    const stats = getQuizStatsCache(qsId) || []
    const set = (data.importedQuizSets || []).find((s) => s.id === qsId)
    const rows = stats
      .filter((s) => s && s.total > 0)
      .map((s) => ({ studentId: String(s.studentId), pct: Math.round((s.score / s.total) * 100), score: s.score, total: s.total }))
    const mine = rows.find((r) => r.studentId === String(studentId))
      || (() => {
        const a = myAttempts.find((x) => x.quizSetId === qsId)
        return a && a.total > 0 ? { studentId: String(studentId), pct: Math.round((a.score / a.total) * 100), score: a.score, total: a.total } : null
      })()
    const cohortRows = rows.filter((r) => cohortIds.has(r.studentId))
    return {
      quizSetId: qsId,
      name: set ? (set.friendlyTitle || set.rawTitle || 'Paper') : 'Paper',
      subject: subjectForQuizSet(set) || 'other',
      weight: Math.round(weight),
      mine,
      rows,
      cohort: spread(cohortRows, mine),
      historical: spread(rows, mine),
    }
  })

  // Weighted totals out of 100, per student, across the papers they sat.
  const totals = new Map()
  for (const paper of perPaper) {
    for (const row of paper.rows) {
      const cur = totals.get(row.studentId) || 0
      totals.set(row.studentId, cur + (row.pct / 100) * weight)
    }
  }
  const myTotal = perPaper.reduce((sum, p) => sum + (p.mine ? (p.mine.pct / 100) * weight : 0), 0)
  totals.set(String(studentId), myTotal)
  const myRounded = Math.round(myTotal)
  const mineTotalRow = { pct: myRounded }

  const totalRows = [...totals.entries()].map(([sid, t]) => ({ studentId: sid, pct: Math.round(t) }))
  const overall = {
    mark: myRounded,
    outOf: 100,
    papersSat: perPaper.filter((p) => p.mine).length,
    papers: perPaper.length,
    cohort: spread(totalRows.filter((r) => cohortIds.has(r.studentId)), mineTotalRow),
    historical: spread(totalRows, mineTotalRow),
  }

  // Where this student lost marks, by tag: their own answers, their own paper.
  const tagMap = getTagMap()
  const tally = {}
  for (const qsId of quizSetIds) {
    const set = (data.importedQuizSets || []).find((s) => s.id === qsId)
    const attempt = myAttempts.find((a) => a.quizSetId === qsId)
    if (!set || !attempt) continue
    set.questions.forEach((q, qi) => {
      // The teacher's mark, where there is one. Without it this report judged
      // a short answer on what the marking assistant gave it and ignored the
      // teacher who had since overruled that.
      const tm = teacherMarkFor(attempt.id, qi, q)
      const right = scoreOneQuestion(q, attempt.answers?.[qi], tm) >= totalMarksForQuestion(q, tm)
      const tags = (q.tags && q.tags.length) ? q.tags : typeTagsFor(q)
      for (const t of tags || []) {
        if (!tally[t]) tally[t] = { id: t, name: tagMap[t]?.name || t, subject: tagMap[t]?.subject || subjectForQuizSet(set), asked: 0, right: 0 }
        tally[t].asked++
        if (right) tally[t].right++
      }
    })
  }
  const weaknesses = Object.values(tally)
    .filter((t) => t.asked >= 2)
    .map((t) => ({ ...t, pct: Math.round((t.right / t.asked) * 100) }))
    .filter((t) => t.pct < 70)
    .sort((a, b) => a.pct - b.pct)
    .slice(0, 6)

  return {
    courseId,
    courseName: course.name,
    released: !!course.resultsReleased,
    releasedAt: course.resultsReleasedAt || null,
    papers: perPaper,
    overall,
    weaknesses,
  }
}

export function getNewCourseCount(studentId) {
  const courses = getCoursesForStudent(studentId)
  const data = loadData()
  return courses.filter(c => !(data.homeworkStarts || []).some(h => h.studentId === studentId && h.courseId === c.id)).length
}

// --- Homework Attempts ---

// The most a writing question can score: every rubric category out of 5.
export const WRITING_MAX = 25

/**
 * Whether a question is the long written one a teacher marks.
 *
 * It is tagged "writing". It was tagged "free-writing", and both are accepted
 * for good: the archive keeps a copy of each paper's answer key as it stood
 * when it was sat, and those documents cannot be changed by anyone - so papers
 * handed in before the rename will say "free-writing" for as long as they are
 * kept, which is for ever.
 */
/**
 * Whether one answer to one question is right.
 *
 * This lived privately inside HomeworkDashboard, which meant anything else
 * that had to mark an answer kept its own copy of the rule - and a second
 * copy of a marking rule is a second chance to mark a child wrong. The
 * per-question statistics below mark with this, so they agree with the paper
 * by construction rather than by someone remembering to change both.
 */
export function isQuestionCorrect(q, answer) {
  const type = q?.type || 'multiple-choice'
  if (type === 'multiple-choice' || type === 'multi-description') return answer === q?.correctIndex
  if (type === 'dropdown-cloze') return Array.isArray(answer) && !!q?.blanks?.every((b, i) => answer[i] === b.correctIndex)
  if (type === 'drag-drop' || type === 'drag-sentence' || type === 'drag-summary') return Array.isArray(answer) && !!q?.correctOrder?.every((c, i) => answer[i] === c)
  if (type === 'multi-matching') return Array.isArray(answer) && !!q?.matchQuestions?.every((mq, i) => answer[i] === mq.correctExtract)
  return false
}

/** Whether the student put anything down at all. */
export function isAnswered(answer, type) {
  if (isWritingType(type)) return typeof answer === 'string' && answer.trim().length > 0
  if (type === 'free-response') return !!String(answer?.text || '').trim()
  if (Array.isArray(answer)) return answer.some((x) => x !== -1)
  return answer !== -1 && answer !== undefined && answer !== null
}

/**
 * How the school has done on each question of one paper.
 *
 * Computed from the attempts that are already stored, not from a counter kept
 * as answers come in. Every attempt has always carried its per-question
 * answers, so the entire history is already there to read: a counter would
 * have started at zero and been honest only about the future, and keeping it
 * would have meant letting students write to it, which is a thing to poison.
 *
 * One attempt a student - their first. A redo is the same child answering the
 * same question again, and counting it twice would weigh whoever came back
 * most heavily into how hard the question looks.
 *
 * Only students whose records are loaded on this device are counted, so a
 * teacher screen should preloadClassStudents or preloadAllStudents first.
 * `students` says how many were actually read, so a screen can be honest
 * about what the figures rest on.
 *
 * @param {string} sourceId the quiz set
 * @returns {{students: number, questions: Array<{index: number, id: string|null, seen: number, correct: number, pct: number|null}>}}
 */
export function getQuestionStats(sourceId) {
  const set = getImportedQuizSet(sourceId)
  const questions = set?.questions || []
  const tally = questions.map((q, index) => ({
    index, id: q?.id || null, seen: 0, correct: 0, pct: null,
  }))
  if (!sourceId || !questions.length) return { students: 0, questions: tally }

  let students = 0
  for (const sData of Object.values(getAllStudentCaches())) {
    // Homework attempts name the paper quizSetId and standalone quiz attempts
    // name it quizId. Matching only one of them - which this did at first -
    // silently ignored every homework attempt in the school, which is nearly
    // all of them, and the figures came back as though nobody had sat anything.
    const attempts = [
      ...(sData?.homeworkAttempts || []),
      ...(sData?.homeworkRedos || []),
      ...(sData?.quizAttempts || []),
    ].filter((a) => a && (a.quizSetId === sourceId || a.quizId === sourceId))
    if (!attempts.length) continue
    // Earliest first, and only the first counts. An attempt with no date is
    // treated as the oldest, because the dateless ones predate the field.
    attempts.sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')))
    const first = attempts[0]
    students++
    questions.forEach((q, i) => {
      const answer = (first.answers || [])[i]
      if (!isAnswered(answer, q?.type)) return
      tally[i].seen++
      if (isQuestionCorrect(q, answer)) tally[i].correct++
    })
  }
  for (const row of tally) {
    row.pct = row.seen ? Math.round((row.correct / row.seen) * 100) : null
  }
  return { students, questions: tally }
}

export function isWritingType(type) {
  // 'free-writing' is the name the first version used. Answer keys in the
  // archive are written once and never altered, so papers sat under that name
  // still carry it and it is accepted for good. 'guided-writing' is the same
  // kind of answer - a piece of writing marked against the rubric - and
  // everything that marks, reviews or reports on writing should treat it so;
  // what differs is only how the child was helped to write it.
  return type === 'writing' || type === 'free-writing' || type === 'guided-writing'
}

/** Writing that came with a coach beside it. */
export function isGuidedWriting(type) {
  return type === 'guided-writing'
}

function scoreOneQuestion(q, answer, writingMark) {
  const type = q.type || 'multiple-choice'
  // A writing question is worth nothing until a teacher marks it, and its mark
  // once given, so a marked paper's score is the whole paper.
  if (isWritingType(type)) return writingMark ? (writingMark.totalScore || 0) : 0
  // A short written answer is marked by the AI against the answer the teacher
  // wrote, at the moment the paper is handed in, and the mark it gave travels
  // with the answer. Scoring stays arithmetic, which is what everything that
  // re-scores a paper - a re-mark, a revision, a report - depends on.
  // A short written answer: the teacher's mark if they have given one, the
  // model's if not, and nought while it is waiting on a teacher. All three
  // decisions are in data/shortAnswer.js, which is pure and tested - the
  // arithmetic here stays arithmetic, which is what every re-score depends on.
  if (type === 'free-response') return SA.scoreOf(q, answer, writingMark)
  if (type === 'multiple-choice' || type === 'multi-description') return answer === q.correctIndex ? 1 : 0
  if (type === 'dropdown-cloze') {
    if (!Array.isArray(answer) || !q.blanks) return 0
    return q.blanks.filter((b, j) => answer[j] === b.correctIndex).length
  }
  if (type === 'drag-drop' || type === 'drag-sentence' || type === 'drag-summary') {
    if (!Array.isArray(answer) || !q.correctOrder) return 0
    return q.correctOrder.filter((c, j) => answer[j] === c).length
  }
  if (type === 'multi-matching') {
    if (!Array.isArray(answer) || !q.matchQuestions) return 0
    return q.matchQuestions.filter((mq, j) => answer[j] === mq.correctExtract).length
  }
  return 0
}

/**
 * Right or wrong for each question of a paper, recorded at marking time.
 *
 * Carried into the quizStats aggregate so the review screen can say what share
 * of the class got a question right. It used to work that out from everyone's
 * answers, which the aggregate does not carry and should not - see
 * classStats.js for what that cost.
 */
function markPaper(questions, answers, attemptId, questionIndices) {
  // A writing question is worth nothing until a teacher marks it, and its mark
  // once given, so the mark has to be in hand for the question to be judged at
  // all - otherwise every unmarked piece of writing reads as full marks.
  // Whichever kind of mark this question takes. Both are keyed the same way
  // and only one can ever exist for a given question, so one lookup serves.
  const mark = (i) => (attemptId ? teacherMarkFor(attemptId, i, questions?.[i]) : null)
  const list = questionCorrectness(
    questions, answers,
    (q, a, i) => scoreOneQuestion(q, a, mark(i)),
    (q, i) => totalMarksForQuestion(q, mark(i)),
  )
  // A revision sitting asks only the questions the student got wrong. The rest
  // were never put to them, so they are neither right nor wrong - marking them
  // would report a revision of two questions as thirty-six failures.
  if (!Array.isArray(questionIndices)) return list
  const asked = new Set(questionIndices)
  return list.map((v, i) => (asked.has(i) ? v : null))
}

function totalMarksForQuestion(q, writingMark) {
  const type = q.type || 'multiple-choice'
  if (type === 'dropdown-cloze') return q.blanks?.length || 1
  if (type === 'drag-drop' || type === 'drag-sentence' || type === 'drag-summary') return q.correctOrder?.length || 6
  if (type === 'multi-matching') return q.matchQuestions?.length || 1
  // Out of nothing until marked: an unmarked writing question must not drag a
  // student's percentage down while it waits on a teacher.
  if (isWritingType(type)) return writingMark ? WRITING_MAX : 0
  if (type === 'free-response') return freeResponseMarks(q)
  return 1
}

/** What a short written answer is worth. One mark unless the teacher says more. */
export function freeResponseMarks(q) {
  return SA.marksFor(q)
}

/**
 * How many writing questions in this attempt are still waiting on a teacher.
 *
 * A prompt the student left blank is not waiting on anybody - these papers
 * often offer two prompts and expect one - so it is neither pending nor
 * counted in the marks. Only what they actually wrote can be marked.
 */
function countWritingPending(set, attempt) {
  if (!set || !attempt) return 0
  return set.questions.filter((q, i) => {
    if (!isWritingType(q.type || 'multiple-choice')) return false
    const answer = attempt.answers?.[i]
    if (typeof answer !== 'string' || !answer.trim()) return false
    return !writingMarkFor(attempt.id, i)
  }).length
}

/** The teacher's mark for one writing question of one attempt, or null. */
export function writingMarkFor(attemptId, questionIndex) {
  return (loadData().writingMarks || []).find(
    (m) => m.attemptId === attemptId && m.questionIndex === questionIndex
  ) || null
}

/** A teacher's mark on one short written answer, or null. */
export function getShortAnswerMark(attemptId, questionIndex) {
  return (loadData().shortAnswerMarks || []).find(
    (m) => m.attemptId === attemptId && m.questionIndex === questionIndex
  ) || null
}

/**
 * Whichever kind of teacher mark a question takes.
 *
 * Writing is marked against a rubric and short answers out of a mark or two,
 * so the two are kept in separate arrays - but every place that scores a paper
 * wants the same thing: "has a teacher marked question i of this attempt".
 * One lookup, so a new call site cannot ask the wrong one.
 */
export function teacherMarkFor(attemptId, questionIndex, question) {
  if (!attemptId) return null
  const type = question?.type || 'multiple-choice'
  if (SA.isShortAnswer(type)) return getShortAnswerMark(attemptId, questionIndex)
  if (isWritingType(type)) return writingMarkFor(attemptId, questionIndex)
  return null
}

/**
 * A teacher's mark on a short written answer.
 *
 * Kept apart from the answer rather than written over it, exactly as a writing
 * mark is, and for the same two reasons. The answer lives in the student's own
 * record, which the student's own browser rewrites whole whenever they answer
 * anything - a mark stored there would be wiped by a reopened tab. And keeping
 * them apart means the model's mark stays visible as what it was, with the
 * teacher's as what counts, rather than one quietly becoming the other.
 */
export function saveShortAnswerMark({
  attemptId, questionIndex, studentId, quizSetId, teacherId, orgId,
  score, comment, marks,
}) {
  if (!attemptId || !studentId) return null
  const data = loadData()
  if (!data.shortAnswerMarks) data.shortAnswerMarks = []
  const existing = data.shortAnswerMarks.findIndex(
    (m) => m.attemptId === attemptId && m.questionIndex === questionIndex)
  const mark = {
    id: existing >= 0 ? data.shortAnswerMarks[existing].id : 'sa-' + generateId(6),
    attemptId,
    questionIndex,
    studentId: String(studentId),
    quizSetId,
    teacherId,
    orgId,
    score: SA.clampScore(score, marks),
    comment: String(comment || '').slice(0, 1000),
    date: new Date().toISOString(),
  }
  if (existing >= 0) data.shortAnswerMarks[existing] = mark
  else data.shortAnswerMarks.push(mark)
  saveData(data)
  // The mark is part of the student's score, not a note beside it.
  applyWritingMarkToAttempt(attemptId, studentId)
  return mark
}

/** Takes a short-answer mark back off, putting the answer back on the queue. */
export function clearShortAnswerMark(attemptId, questionIndex, studentId) {
  const data = loadData()
  data.shortAnswerMarks = (data.shortAnswerMarks || []).filter(
    (m) => !(m.attemptId === attemptId && m.questionIndex === questionIndex))
  saveData(data)
  applyWritingMarkToAttempt(attemptId, studentId)
  return true
}

function screenMeta(meta) {
  return { screenLeaves: meta.screenLeaves || 0, lockedOut: !!meta.lockedOut }
}

/**
 * Writes a paper to the archive as it was handed in, alongside the copy in the
 * student's own document.
 *
 * The answer key is recorded with it: a paper marked today should still be
 * checkable in a month, after the quiz has been edited. Fire and forget - a
 * student is never held up by it.
 */
/**
 * Keeps hold of the archive writes still in flight.
 *
 * The archive copy used to be started and forgotten, so a student who handed in
 * and closed the tab in the same breath left no archived paper - four of
 * Belmin's were missing this way, including a 44/46. flushPendingWrites now
 * waits for these too, and that is what a hand-in already waits on.
 */
const _archiveWrites = new Set()

function trackArchiveWrite(promise) {
  if (!promise || typeof promise.then !== 'function') return promise
  _archiveWrites.add(promise)
  promise.catch(() => {}).then(() => _archiveWrites.delete(promise))
  return promise
}

/** Every archive write still in flight, for flushPendingWrites to wait on. */
export function pendingArchiveWrites() {
  return Promise.all([..._archiveWrites].map((p) => p.catch(() => {})))
}

function archiveAttempt(attempt, set, kind) {
  try {
    trackArchiveWrite(archiveSubmission({
      id: attempt.id,
      kind,
      studentId: String(attempt.studentId),
      studentName: fullName(getStudentById(attempt.studentId) || {}) || '',
      quizSetId: attempt.quizSetId,
      quizTitle: set?.friendlyTitle || set?.rawTitle || '',
      answers: attempt.answers || [],
      questionTimes: attempt.questionTimes || [],
      score: attempt.score,
      total: attempt.total,
      date: attempt.date,
      term: attempt.term || null,
      orgId: attempt.orgId || null,
      screenLeaves: attempt.screenLeaves || 0,
      lockedOut: !!attempt.lockedOut,
      // The paper as it stood when they sat it.
      questionIds: (set?.questions || []).map((q) => q.id || null),
      answerKey: (set?.questions || []).map((q) => ({
        type: q.type || 'multiple-choice',
        correctIndex: q.correctIndex ?? null,
        blanks: (q.blanks || []).map((b) => b.correctIndex),
        correctOrder: q.correctOrder || null,
        match: (q.matchQuestions || []).map((m) => m.correctExtract),
      })),
    }))
  } catch (e) {
    console.warn('store: could not archive the submission:', e)
  }
}

/**
 * Snapshots a paper in progress to its own document, so a closed tab, a flat
 * battery or a crash does not cost a student their answers.
 */
export function snapshotAttempt(studentId, quizSetId, answers, questionTimes, extra = {}) {
  return saveAttemptDraft(studentId, quizSetId, {
    answers: answers || [],
    questionTimes: questionTimes || [],
    ...extra,
  })
}

/**
 * Every attempt currently sitting in a student's record, newest first, for the
 * teacher's reset tool. Covers work done before the archive existed, which the
 * archive itself cannot show.
 * @returns {Promise<Array<{studentId,studentName,quizSetId,quizTitle,score,total,date,kind}>>}
 */
export async function getCurrentAttempts() {
  await preloadAllStudents()
  const data = loadData()
  const setTitle = (id) => {
    const s = (data.importedQuizSets || []).find((x) => x.id === id)
    return s ? (s.friendlyTitle || s.rawTitle || id) : id
  }
  const rows = []
  for (const a of collectStudentArray('homeworkAttempts')) {
    const student = (data.students || {})[a.studentId]
    rows.push({
      studentId: a.studentId,
      studentName: student ? fullName(student) : a.studentId,
      quizSetId: a.quizSetId,
      quizTitle: setTitle(a.quizSetId),
      score: a.score,
      total: a.total,
      date: a.date,
      kind: 'homework',
    })
  }
  return rows.sort((x, y) => String(y.date || '').localeCompare(String(x.date || '')))
}

/** Everything the archive holds, newest first. Teacher tools only. */
export function getArchivedSubmissions() {
  return loadArchivedSubmissions()
}

/** Papers that were open but never handed in. */
export function getAttemptDrafts() {
  return loadAttemptDrafts()
}

/**
 * Puts an archived paper back into a student's record, for the day a paper
 * goes missing from their document. Leaves an existing attempt alone.
 * @returns {boolean} whether anything was restored
 */
export function restoreArchivedSubmission(record) {
  if (!record?.studentId || !record?.quizSetId) return false
  const existing = getStudentArray(record.studentId, 'homeworkAttempts')
  if (existing.some((a) => a.id === record.id || a.quizSetId === record.quizSetId)) return false
  mutateStudentArray(record.studentId, 'homeworkAttempts', (arr) => {
    arr.push({
      id: record.id,
      quizSetId: record.quizSetId,
      studentId: String(record.studentId),
      answers: record.answers || [],
      questionTimes: record.questionTimes || [],
      score: record.score ?? 0,
      total: record.total ?? 0,
      date: record.date || new Date().toISOString(),
      term: record.term || null,
      orgId: record.orgId || null,
      screenLeaves: record.screenLeaves || 0,
      lockedOut: !!record.lockedOut,
      restoredAt: new Date().toISOString(),
    })
  })
  return true
}

/**
 * Makes sure this device knows about a paper the student has already handed in.
 *
 * A submitted paper is written twice: to the archive, immediately, and to the
 * student's own record, through a queue. A tab that reloads mid-queue loses the
 * second one, and the device then believes the paper was never sat — which is
 * how students in the trial were able to start a finished paper again, and how
 * the archive ended up with three copies of one Reading paper.
 *
 * Asks the archive, and if it holds a paper this device has lost, puts it back.
 *
 * @returns {Promise<{alreadySat: boolean, recovered: boolean, attempt: object|null}>}
 */
/**
 * Papers handed in more than once by the same student, grouped so a teacher can
 * see what happened and choose which sitting counts.
 *
 * The trial produced these two ways: a paper filed twice in the same second by
 * a device on its way out, and a paper genuinely sat again because the device
 * had lost the first hand-in. Both are now prevented, but the copies already
 * archived still have to be resolved.
 *
 * @returns {Promise<Array<{studentId,studentName,quizSetId,quizTitle,kind,copies:Array,counted:object|null}>>}
 */
export async function findDuplicateSubmissions() {
  const all = await getArchivedSubmissions()
  const groups = new Map()
  for (const r of all) {
    const key = `${r.studentId}|${r.quizSetId}|${r.kind}`
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(r)
  }
  await preloadAllStudents()
  const out = []
  for (const copies of groups.values()) {
    if (copies.length < 2) continue
    copies.sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')))
    const first = copies[0]
    const held = first.kind === 'redo'
      ? getStudentArray(first.studentId, 'homeworkRedos').filter((a) => a.quizSetId === first.quizSetId)
      : getStudentArray(first.studentId, 'homeworkAttempts').filter((a) => a.quizSetId === first.quizSetId)
    out.push({
      studentId: first.studentId,
      studentName: first.studentName || first.studentId,
      quizSetId: first.quizSetId,
      quizTitle: first.quizTitle || first.quizSetId,
      kind: first.kind,
      copies,
      counted: held.find((a) => copies.some((c) => c.id === a.id)) || held[0] || null,
    })
  }
  return out.sort((a, b) => a.studentName.localeCompare(b.studentName))
}

/**
 * Makes one archived copy the sitting that counts, replacing whatever the
 * student's record currently holds for that paper. The archive is untouched:
 * every copy stays as the record of what happened.
 */
export function useArchivedCopy(record) {
  if (!record?.studentId || !record?.quizSetId) return false
  const field = record.kind === 'redo' ? 'homeworkRedos' : 'homeworkAttempts'
  mutateStudentArray(record.studentId, field, (arr) => {
    const kept = arr.filter((a) => a.quizSetId !== record.quizSetId)
    arr.length = 0
    arr.push(...kept, {
      id: record.id,
      quizSetId: record.quizSetId,
      studentId: String(record.studentId),
      answers: record.answers || [],
      questionTimes: record.questionTimes || [],
      score: record.score ?? 0,
      total: record.total ?? 0,
      questionIndices: record.questionIndices || undefined,
      date: record.date || new Date().toISOString(),
      term: record.term || null,
      orgId: record.orgId || null,
      screenLeaves: record.screenLeaves || 0,
      lockedOut: !!record.lockedOut,
      chosenAt: new Date().toISOString(),
    })
  })
  return true
}

/**
 * The answers a student's submitted paper holds, alongside the paper itself, so
 * a teacher can see and correct what was recorded.
 * @returns {{set: object, questions: Array, answers: Array, attempt: object}|null}
 */
export function getAttemptForEditing(quizSetId, studentId) {
  const data = loadData()
  const set = (data.importedQuizSets || []).find((s) => s.id === quizSetId)
  if (!set) return null
  const attempt = getStudentArray(studentId, 'homeworkAttempts').find((a) => a.quizSetId === quizSetId)
  if (!attempt) return null
  return { set, questions: set.questions || [], answers: attempt.answers || [], attempt }
}

/**
 * Puts answers into a paper that has already been handed in, and marks it again.
 *
 * For the sitting that went wrong on the day: a student who wrote answers on
 * paper while the screen misbehaved should not lose them. Every change is
 * recorded on the attempt — which question, from what, to what, by whom and
 * when — so an adjusted mark can always be told from a sat one.
 *
 * The archived copy is untouched. It stays the record of what was actually
 * submitted, which is the whole point of keeping it.
 *
 * @param {string} quizSetId
 * @param {string} studentId
 * @param {Array} answers the full answer list, as the paper would hold it
 * @param {string} by the teacher's name, for the record
 * @returns {{ok: boolean, score: number, total: number, changed: number}}
 */
export function injectAnswersIntoAttempt(quizSetId, studentId, answers, by) {
  const data = loadData()
  const set = (data.importedQuizSets || []).find((s) => s.id === quizSetId)
  if (!set) return { ok: false, score: 0, total: 0, changed: 0 }

  let changed = 0
  let score = 0
  let total = 0
  const changes = []

  mutateStudentArray(studentId, 'homeworkAttempts', (arr) => {
    const attempt = arr.find((a) => a.quizSetId === quizSetId)
    if (!attempt) return
    const before = attempt.answers || []
    set.questions.forEach((q, i) => {
      const was = before[i]
      const now = answers[i]
      if (JSON.stringify(was) !== JSON.stringify(now)) {
        changes.push({ question: i + 1, from: was === undefined ? null : was, to: now === undefined ? null : now })
        changed++
      }
      // A writing question, or a short answer, keeps whatever mark a teacher
      // gave it; injecting an answer elsewhere must not quietly zero it.
      const mark = teacherMarkFor(attempt.id, i, q)
      score += scoreOneQuestion(q, now, mark)
      total += totalMarksForQuestion(q, mark)
    })
    attempt.answers = answers
    attempt.score = score
    attempt.total = total
    attempt.adjustments = [...(attempt.adjustments || []), {
      at: new Date().toISOString(),
      by: by || 'a teacher',
      changes,
    }]
  })

  return { ok: true, score, total, changed }
}

export async function reconcileAttemptWithArchive(quizSetId, studentId) {
  const local = getStudentArray(studentId, 'homeworkAttempts').find((a) => a.quizSetId === quizSetId)
  if (local) return { alreadySat: true, recovered: false, attempt: local }

  // A paper cleared by a teacher is meant to be missing. Only a hand-in from
  // after the reset counts; the earlier copies stay in the archive as record.
  const clearedAt = attemptClearedAt(quizSetId, studentId)
  const archived = (await findArchivedPapers(studentId, quizSetId))
    .filter((r) => r.kind === 'homework')
    .filter((r) => !clearedAt || (r.date || '') > clearedAt)
  if (!archived.length) return { alreadySat: false, recovered: false, attempt: null }

  // Several copies means the paper was handed in more than once; the best of
  // them is the one that counts, which is also what a teacher would choose.
  const best = archived.reduce((a, b) => ((b.score ?? 0) > (a.score ?? 0) ? b : a))
  const restored = restoreArchivedSubmission(best)
  return {
    alreadySat: true,
    recovered: restored,
    attempt: getStudentArray(studentId, 'homeworkAttempts').find((a) => a.quizSetId === quizSetId) || null,
  }
}

export function submitHomeworkAttempt(quizSetId, studentId, answers, questionTimes, meta = {}) {
  const existing = getStudentArray(studentId, 'homeworkAttempts').find(a => a.quizSetId === quizSetId)
  if (existing) return null
  const data = loadData()
  const set = (data.importedQuizSets || []).find((s) => s.id === quizSetId)
  if (!set) return null
  let score = 0
  set.questions.forEach((q, i) => {
    score += scoreOneQuestion(q, answers[i])
  })
  const id = 'hwatt-' + generateId(6)
  let total = 0
  set.questions.forEach(q => { total += totalMarksForQuestion(q) })
  const student = data.students[studentId]
  const orgId = student?.orgId || null
  const term = orgId ? (data.organisations[orgId]?.activeTerm || null) : null
  const writingPending = set.questions.filter((q) => isWritingType(q.type || 'multiple-choice')).length
  const attempt = { id, quizSetId, studentId, answers, score, total, writingPending, questionTimes: questionTimes || [], questionCorrect: markPaper(set.questions, answers, id), date: new Date().toISOString(), term, orgId, ...screenMeta(meta) }
  mutateStudentArray(studentId, 'homeworkAttempts', (arr) => arr.push(attempt))
  archiveAttempt(attempt, set, 'homework')
  return attempt
}

// ------------------------------------------------------------
// Shared AI explanations
//
// The first student to ask "explain this question" pays for the generation;
// every student after them reads the same answer. Entries carry a fingerprint
// of the question they were written for, so an explanation is ignored - and
// regenerated - once a teacher edits the question or fixes its answer key.
// ------------------------------------------------------------
function explanationKey(question, questionIndex) {
  return question?.id ? `q_${question.id}` : `i_${questionIndex}`
}

function questionFingerprint(question) {
  const parts = [(question?.text || '').replace(/<[^>]*>/g, ''), ...(question?.options || []), String(question?.correctIndex ?? '')]
  const s = parts.join('|')
  let h = 0
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0
  return String(h)
}

/**
 * Keeps the shared explanation document to one live entry per question.
 *
 * An entry is written when a student asks and read by everyone after them, so
 * nothing in the ordinary run of things ever removes one. Two edits leave a
 * dead entry behind: rewording a question makes its entry unreadable - the
 * fingerprint stops it being served - but does not remove it, and deleting a
 * question orphans its entry altogether. Both would sit in the document for
 * good, and the cloze and matching entries hanging off a question id go with
 * it.
 *
 * Called as a paper is saved, where the two versions are both in hand. The
 * document is read back first because the sub-entries of a question are not
 * derivable from the question: only the document knows how many gaps a
 * student has asked about.
 *
 * @param {string} quizSetId
 * @param {string[]} deadIds question ids whose explanations no longer hold
 * @param {object[]} questions the paper as it now stands
 */
async function pruneAiExplanations(quizSetId, deadIds, questions) {
  if (!quizSetId || !questions) return
  clearAiExplanationCache(quizSetId)
  let all = {}
  try { all = await loadAiExplanations(quizSetId) } catch { return }
  const dead = new Set(deadIds || [])
  const byId = new Map(questions.filter((q) => q.id).map((q) => [q.id, q]))
  const count = questions.length
  const doomed = Object.keys(all || {}).filter((k) => {
    // q_<question id>, optionally #g<n> or #m<n> for one gap or one match.
    if (k.startsWith('q_')) {
      const base = k.slice(2).split('#')[0]
      const question = byId.get(base)
      if (!question) return true                    // its question is gone
      if (dead.has(base)) return true               // changed in this save
      // A gap or a match was written about a question made up on the review
      // screen, which cannot be reconstructed here, so those go only with the
      // question itself. A whole-question entry carries the fingerprint of
      // what it was written about, and anything that no longer matches is
      // already unreadable - left over from an edit made before any of this.
      if (k.includes('#')) return false
      const fp = all[k]?.fp
      return !!fp && fp !== questionFingerprint(question)
    }
    // i_<index> for the papers old enough to have questions without ids.
    if (k.startsWith('i_')) {
      const n = parseInt(k.slice(2), 10)
      return !Number.isFinite(n) || n >= count
    }
    return false
  })
  if (!doomed.length) return
  clearAiExplanationCache(quizSetId)
  await deleteAiExplanations(quizSetId, doomed)
  clearAiExplanationCache(quizSetId)
}

/** Question ids whose wording or options differ between two versions of a set. */
function changedWordingIds(before, after) {
  const old = new Map((before || []).map((q) => [q.id, questionFingerprint(q)]))
  return (after || [])
    .filter((q) => old.has(q.id) && old.get(q.id) !== questionFingerprint(q))
    .map((q) => q.id)
}

/**
 * The explanation already generated for this question, or null if there is none
 * (or the question has changed since it was written).
 * @returns {Promise<{general:string, options:object}|null>}
 */
export async function getSharedExplanation(quizSetId, question, questionIndex) {
  if (!quizSetId) return null
  const all = await loadAiExplanations(quizSetId)
  const entry = all[explanationKey(question, questionIndex)]
  if (!entry) return null
  if (entry.fp && entry.fp !== questionFingerprint(question)) return null
  return { general: entry.general || '', options: entry.options || {} }
}

/**
 * Every AI explanation held for a quiz set, keyed by question id, so the
 * teacher's editor can show what students are being told and correct it.
 * @returns {Promise<Object<string,{general:string,options:object}>>}
 */
export async function getSharedExplanationsForSet(quizSetId) {
  if (!quizSetId) return {}
  const all = await loadAiExplanations(quizSetId)
  const data = loadData()
  const set = (data.importedQuizSets || []).find((s) => s.id === quizSetId)
  const out = {}
  ;(set?.questions || []).forEach((q, i) => {
    const entry = all[explanationKey(q, i)]
    if (!entry) return
    if (entry.fp && entry.fp !== questionFingerprint(q)) return
    out[q.id || `i_${i}`] = { general: entry.general || '', options: entry.options || {} }
  })
  return out
}

/** Publishes a generated explanation for every other student to reuse. */
export function saveSharedExplanation(quizSetId, question, questionIndex, payload) {
  if (!quizSetId || !payload) return Promise.resolve(false)
  if (!payload.general && !Object.keys(payload.options || {}).length) return Promise.resolve(false)
  return saveAiExplanation(quizSetId, explanationKey(question, questionIndex), {
    general: payload.general || '',
    options: payload.options || {},
    fp: questionFingerprint(question),
    at: Date.now(),
  })
}

/**
 * A model answer the AI wrote for a question nobody wrote one for.
 *
 * Kept in the shared explanation document, which is the one place in this app
 * that any signed-in user may write and everybody reads - it exists so that
 * "the first student to ask pays for the generation, everyone after reads it",
 * and a model answer is exactly that shape of thing.
 *
 * It could not go on the question itself: quizSets is admin-write only, and a
 * student handing in a paper is not an admin. It must not go on the student's
 * own answer either, or every child in the class is marked against a different
 * invented standard for the same question - which is the whole reason this is
 * written once and shared rather than generated per hand-in.
 *
 * Keyed in its own namespace so it cannot collide with the explanation for the
 * same question, and fingerprinted like one: a question whose wording has been
 * changed since is a different question, and its old model answer is wrong.
 *
 * @returns {Promise<string>} the answer, or '' if none has been written
 */
export async function getSharedModelAnswer(quizSetId, question, questionIndex) {
  if (!quizSetId) return ''
  const all = await loadAiExplanations(quizSetId)
  const entry = all[`model_${explanationKey(question, questionIndex)}`]
  if (!entry) return ''
  if (entry.fp && entry.fp !== questionFingerprint(question)) return ''
  return String(entry.modelAnswer || '')
}

/** Every AI-written model answer held for a paper, by question index. */
export async function getSharedModelAnswers(quizSetId, questions) {
  if (!quizSetId) return {}
  const all = await loadAiExplanations(quizSetId)
  const out = {}
  ;(questions || []).forEach((q, i) => {
    const entry = all[`model_${explanationKey(q, i)}`]
    if (!entry) return
    if (entry.fp && entry.fp !== questionFingerprint(q)) return
    if (entry.modelAnswer) out[i] = String(entry.modelAnswer)
  })
  return out
}

/** Publishes a model answer the AI wrote, for every later marking to reuse. */
export function saveSharedModelAnswer(quizSetId, question, questionIndex, modelAnswer) {
  const text = String(modelAnswer || '').trim()
  if (!quizSetId || !text) return Promise.resolve(false)
  return saveAiExplanation(quizSetId, `model_${explanationKey(question, questionIndex)}`, {
    modelAnswer: text,
    by: 'ai',
    fp: questionFingerprint(question),
    at: Date.now(),
  })
}

export function getHomeworkAttempt(quizSetId, studentId) {
  return getStudentArray(studentId, 'homeworkAttempts').find(a => a.quizSetId === quizSetId) || null
}

/**
 * Gathers a per-student array across every student document currently cached,
 * falling back to the shared array for students not yet loaded.
 *
 * Per-student documents are authoritative (Phase 1 migrated and reconciled
 * them). The shared arrays remain only as a fallback until the dual write is
 * removed, so a student whose document has not been preloaded still appears.
 */
function collectStudentArray(key) {
  const caches = getAllStudentCaches()
  const ids = Object.keys(caches)
  const out = []
  const covered = new Set()
  for (const id of ids) {
    const sData = caches[id]
    if (!sData || !sData._migrated) continue
    covered.add(id)
    const arr = sData[key]
    if (Array.isArray(arr)) out.push(...arr)
  }
  const data = loadData()
  for (const item of data[key] || []) {
    if (item && covered.has(item.studentId)) continue
    out.push(item)
  }
  return out
}

/**
 * Cohort figures for one quiz (rank, class average, how many sat it).
 *
 * Served from the server-maintained quizStats collection: one tiny document
 * per student per quiz, holding score/total/pct. That is everything these
 * callers need, and it means a student never reads another student's document
 * - which is what allows the shared attempt array to go away.
 *
 * Falls back to per-student documents (teacher views preload them) when stats
 * have not arrived yet.
 */
export function getHomeworkAttemptsForQuiz(quizSetId) {
  subscribeQuizStats(quizSetId)
  const stats = getQuizStatsCache(quizSetId)
  if (stats && stats.length > 0) {
    return stats.map((s) => ({
      quizSetId,
      studentId: s.studentId,
      score: s.score,
      total: s.total,
      // The whole sitting, and the per-question breakdown behind it.
      //
      // Only the total used to come through, and the review strip reads the
      // list: it asks how long the class took on the question being looked
      // at. Every row it got carried a total and no list, so the class
      // average time was never once shown on a paper whose cohort came from
      // the aggregate - which is every paper, once anyone else has sat it.
      seconds: s.seconds || 0,
      questionTimes: Array.isArray(s.questionTimes) ? s.questionTimes : [],
      date: s.date,
      term: s.term,
      orgId: s.orgId,
    }))
  }
  return collectStudentArray('homeworkAttempts').filter((a) => a.quizSetId === quizSetId)
}

export function getHomeworkAttemptsForStudent(studentId) {
  return getStudentArray(studentId, 'homeworkAttempts')
}

export function deleteHomeworkAttempt(quizSetId, studentId) {
  mutateStudentArray(studentId, 'homeworkAttempts', (arr) => {
    const filtered = arr.filter(a => !(a.quizSetId === quizSetId && a.studentId === studentId))
    arr.length = 0
    arr.push(...filtered)
  })
  return true
}

/**
 * Notes that a paper was deliberately cleared for a student.
 *
 * The archive is the authority on what was handed in, and a missing attempt is
 * normally a lost write to be put back. A reset also leaves the attempt
 * missing, on purpose - so without this note the archive restored the paper the
 * moment the student opened it, and the reset did nothing at all.
 */
function markAttemptCleared(quizSetId, studentId) {
  mutateStudentArray(studentId, 'attemptResets', (arr) => {
    const at = new Date().toISOString()
    const existing = arr.find((r) => r.quizSetId === quizSetId)
    if (existing) existing.at = at
    else arr.push({ quizSetId, at })
  })
}

/** When this student's attempt at this paper was last cleared, if it was. */
export function attemptClearedAt(quizSetId, studentId) {
  const found = getStudentArray(studentId, 'attemptResets').find((r) => r.quizSetId === quizSetId)
  return found?.at || null
}

export function resetQuizForStudent(quizSetId, studentId) {
  markAttemptCleared(quizSetId, studentId)
  deleteQuizAttempt(quizSetId, studentId)
  deleteHomeworkAttempt(quizSetId, studentId)
  clearHomeworkProgress(quizSetId, studentId)
  mutateStudentArray(studentId, 'homeworkRedos', (arr) => {
    const filtered = arr.filter(r => r.quizSetId !== quizSetId)
    arr.length = 0
    arr.push(...filtered)
  })
  mutateStudentArray(studentId, 'dojoCards', (arr) => {
    const filtered = arr.filter(c => c.sourceId !== quizSetId)
    arr.length = 0
    arr.push(...filtered)
  })
  return true
}

/**
 * Hands a paper back to a student exactly as they left it: their answers, their
 * flags, and the time they actually had left.
 *
 * For the sitting that ended by accident — a closed tab, a refresh, a back
 * button — where the paper was submitted and marked but the student never
 * finished it. The submitted attempt is taken out of their record so the quiz
 * unlocks, and their work is written back as progress so it is waiting when they
 * sign in. The archived copy is never touched: it stays as the record of what
 * was handed in the first time.
 *
 * @param {object} record an archived submission, or a draft of one in progress
 * @param {object} [draft] the matching draft, when the record is an archived one
 * @returns {{ok: boolean, reason?: string, elapsedMs: number}}
 */
export function returnAttemptInProgress(record, draft = null) {
  if (!record?.studentId || !record?.quizSetId) return { ok: false, reason: 'no paper given', elapsedMs: 0 }
  const studentId = String(record.studentId)
  const quizSetId = record.quizSetId

  // The best record of their work is whichever was written last: a draft is
  // saved every ten seconds during the sitting, the submission at the end.
  const source = draft && (!record.date || (draft.savedAt || '') > (record.date || '')) ? draft : record

  // How long they had actually been sitting it. The draft knows when it started
  // and when it was last written; failing that, the time spent per question adds
  // up to the same thing.
  let elapsedMs = 0
  const started = draft?.startedAt || record.startedAt
  const lastSeen = draft?.savedAt || record.date
  if (started && lastSeen) elapsedMs = Math.max(0, new Date(lastSeen) - new Date(started))
  if (!elapsedMs) {
    elapsedMs = (source.questionTimes || []).reduce((sum, t) => sum + (Number(t) || 0), 0) * 1000
  }

  markAttemptCleared(quizSetId, studentId)
  deleteQuizAttempt(quizSetId, studentId)
  deleteHomeworkAttempt(quizSetId, studentId)
  // The cards raised from marking that attempt would be about questions they are
  // about to answer again.
  mutateStudentArray(studentId, 'dojoCards', (arr) => {
    const filtered = arr.filter((cd) => cd.sourceId !== quizSetId)
    arr.length = 0
    arr.push(...filtered)
  })

  saveHomeworkProgress(quizSetId, studentId, {
    answers: source.answers || [],
    questionTimes: source.questionTimes || [],
    currentQ: source.currentQ || 0,
    flagged: source.flagged || [],
    visited: source.visited || [],
    screenLeaves: source.screenLeaves || 0,
    elapsedMs,
    returnedAt: new Date().toISOString(),
  })
  return { ok: true, elapsedMs }
}

export function saveHomeworkReviewState(quizSetId, studentId, reviewState) {
  mutateStudentArray(studentId, 'homeworkAttempts', (arr) => {
    const attempt = arr.find(a => a.quizSetId === quizSetId && a.studentId === studentId)
    if (attempt) attempt.reviewState = reviewState
  })
  return true
}

export function getHomeworkReviewState(quizSetId, studentId) {
  const attempt = getStudentArray(studentId, 'homeworkAttempts').find(a => a.quizSetId === quizSetId)
  return attempt?.reviewState || null
}

export function saveHomeworkProgress(quizSetId, studentId, progress) {
  const entry = { quizSetId, studentId, ...progress, savedAt: new Date().toISOString() }
  mutateStudentArray(studentId, 'homeworkProgress', (arr) => {
    const idx = arr.findIndex(p => p.quizSetId === quizSetId && p.studentId === studentId)
    if (idx >= 0) arr[idx] = entry
    else arr.push(entry)
  })
}

export function getHomeworkProgress(quizSetId, studentId) {
  return getStudentArray(studentId, 'homeworkProgress').find(p => p.quizSetId === quizSetId) || null
}

export function clearHomeworkProgress(quizSetId, studentId) {
  mutateStudentArray(studentId, 'homeworkProgress', (arr, ctx) => {
    const filtered = arr.filter(p => !(p.quizSetId === quizSetId && p.studentId === studentId))
    arr.length = 0
    arr.push(...filtered)
  })
}

export function submitHomeworkRedo(quizSetId, studentId, answers, questionTimes, meta = {}) {
  const data = loadData()
  const set = (data.importedQuizSets || []).find((s) => s.id === quizSetId)
  if (!set) return null
  // A revision may legitimately be sat again another day, so this is not the
  // flat refusal an assignment gets — but the same answers arriving twice within
  // a few seconds is one sitting being filed twice, not two sittings.
  const recent = getStudentArray(studentId, 'homeworkRedos')
    .filter((r) => r.quizSetId === quizSetId)
    .slice(-1)[0]
  if (recent && Date.now() - new Date(recent.date).getTime() < 15000
      && JSON.stringify(recent.answers) === JSON.stringify(answers)) {
    return recent
  }
  // A revision sitting covers only the questions the student got wrong, so it is
  // marked out of those alone. The answers stay aligned to the whole paper, with
  // -1 where a question was not asked, so per-question analytics still line up.
  const asked = Array.isArray(meta.questionIndices) && meta.questionIndices.length
    ? meta.questionIndices.filter((i) => i >= 0 && i < set.questions.length)
    : set.questions.map((_, i) => i)
  let score = 0
  let total = 0
  asked.forEach((i) => {
    score += scoreOneQuestion(set.questions[i], answers[i])
    total += totalMarksForQuestion(set.questions[i])
  })
  const id = 'hwredo-' + generateId(6)
  const student = data.students[studentId]
  const orgId = student?.orgId || null
  const term = orgId ? (data.organisations[orgId]?.activeTerm || null) : null
  const attempt = { id, quizSetId, studentId, answers, score, total, questionIndices: asked, questionTimes: questionTimes || [], questionCorrect: markPaper(set.questions, answers, id, asked), date: new Date().toISOString(), term, orgId, ...screenMeta(meta) }
  mutateStudentArray(studentId, 'homeworkRedos', (arr) => arr.push(attempt))
  archiveAttempt(attempt, set, 'redo')
  return attempt
}

export function getHomeworkRedos(quizSetId, studentId) {
  return getStudentArray(studentId, 'homeworkRedos')
    .filter(a => a.quizSetId === quizSetId)
}

export function getLatestHomeworkRedo(quizSetId, studentId) {
  const redos = getHomeworkRedos(quizSetId, studentId)
  return redos.length > 0 ? redos[redos.length - 1] : null
}

// --- Analytics ---

export function getAllAttemptsForQuizSet(quizSetId, filters = {}) {
  const data = loadData()
  let attempts = collectStudentArray('homeworkAttempts').filter(a => a.quizSetId === quizSetId)
  const redos = collectStudentArray('homeworkRedos').filter(a => a.quizSetId === quizSetId)
  attempts = [...attempts, ...redos]

  // Cover students whose documents are not loaded on this client (a student
  // only holds their own). quizStats carries score/total for everyone who sat
  // the quiz, which is enough for counts and averages; per-question detail
  // still comes from the documents a teacher preloads.
  subscribeQuizStats(quizSetId)
  const stats = getQuizStatsCache(quizSetId)
  if (stats) {
    const have = new Set(attempts.map((a) => a.studentId))
    for (const s of stats) {
      if (have.has(s.studentId)) continue
      attempts.push({ quizSetId, studentId: s.studentId, score: s.score, total: s.total, date: s.date, term: s.term, orgId: s.orgId })
    }
  }
  if (filters.term) attempts = attempts.filter(a => a.term === filters.term)
  if (filters.orgId) attempts = attempts.filter(a => a.orgId === filters.orgId)
  return attempts.map(a => {
    const student = data.students[a.studentId]
    return { ...a, studentName: student ? fullName(student) : (a._deletedStudentName || 'Deleted Student'), isActive: !!student && !student.archived }
  })
}

export function getAllAttemptsForQuiz(quizId, filters = {}) {
  const data = loadData()
  let attempts = collectStudentArray('quizAttempts').filter(a => a.quizId === quizId)
  if (filters.term) attempts = attempts.filter(a => a.term === filters.term)
  if (filters.orgId) attempts = attempts.filter(a => a.orgId === filters.orgId)
  return attempts.map(a => {
    const student = data.students[a.studentId]
    return { ...a, studentName: student ? fullName(student) : (a._deletedStudentName || 'Deleted Student'), isActive: !!student && !student.archived }
  })
}

function computeStats(scores) {
  if (scores.length === 0) return { count: 0, mean: 0, median: 0, min: 0, max: 0, stdDev: 0, percentiles: {} }
  const sorted = [...scores].sort((a, b) => a - b)
  const count = sorted.length
  const sum = sorted.reduce((s, v) => s + v, 0)
  const mean = sum / count
  const median = count % 2 === 0 ? (sorted[count / 2 - 1] + sorted[count / 2]) / 2 : sorted[Math.floor(count / 2)]
  const variance = sorted.reduce((s, v) => s + (v - mean) ** 2, 0) / count
  const stdDev = Math.sqrt(variance)
  const pct = p => sorted[Math.min(Math.floor(p / 100 * count), count - 1)]
  return { count, mean: Math.round(mean * 100) / 100, median, min: sorted[0], max: sorted[count - 1], stdDev: Math.round(stdDev * 100) / 100, percentiles: { p10: pct(10), p25: pct(25), p50: pct(50), p75: pct(75), p90: pct(90) } }
}

export function getQuizSetAnalytics(quizSetId, filters = {}) {
  const attempts = getAllAttemptsForQuizSet(quizSetId, filters)
  if (attempts.length === 0) return { attempts: [], stats: computeStats([]), pctStats: computeStats([]), questionStats: [] }
  const scores = attempts.map(a => a.score)
  const pcts = attempts.map(a => a.total > 0 ? Math.round((a.score / a.total) * 100) : 0)
  const data = loadData()
  const set = (data.importedQuizSets || []).find(s => s.id === quizSetId)
  const questionStats = []
  if (set) {
    for (let i = 0; i < set.questions.length; i++) {
      const q = set.questions[i]
      const answeredAttempts = attempts.filter(a => a.answers && a.answers[i] !== undefined)
      const correct = answeredAttempts.filter(a => {
        if (q.correctIndex !== undefined) return a.answers[i] === q.correctIndex
        return scoreOneQuestion(q, a.answers[i]) > 0
      }).length
      const times = answeredAttempts.map(a => (a.questionTimes || [])[i]).filter(t => typeof t === 'number' && t > 0)
      questionStats.push({
        index: i,
        text: q.text || '',
        totalAttempts: answeredAttempts.length,
        correctCount: correct,
        correctRate: answeredAttempts.length > 0 ? Math.round((correct / answeredAttempts.length) * 100) : 0,
        avgTime: times.length > 0 ? Math.round(times.reduce((s, v) => s + v, 0) / times.length) : null
      })
    }
  }
  return { attempts, stats: computeStats(scores), pctStats: computeStats(pcts), questionStats }
}

export function getQuizAnalytics(quizId, filters = {}) {
  const attempts = getAllAttemptsForQuiz(quizId, filters)
  if (attempts.length === 0) return { attempts: [], stats: computeStats([]), pctStats: computeStats([]), questionStats: [] }
  const scores = attempts.map(a => a.score)
  const pcts = attempts.map(a => a.total > 0 ? Math.round((a.score / a.total) * 100) : 0)
  const data = loadData()
  const quiz = (data.quizzes || []).find(q => q.id === quizId)
  const questionStats = []
  if (quiz) {
    for (let i = 0; i < quiz.questions.length; i++) {
      const q = quiz.questions[i]
      const answeredAttempts = attempts.filter(a => a.answers && a.answers[i] !== undefined)
      const correct = answeredAttempts.filter(a => a.answers[i] === q.correctIndex).length
      const times = answeredAttempts.map(a => (a.questionTimes || [])[i]).filter(t => typeof t === 'number' && t > 0)
      questionStats.push({
        index: i,
        text: q.text || '',
        totalAttempts: answeredAttempts.length,
        correctCount: correct,
        correctRate: answeredAttempts.length > 0 ? Math.round((correct / answeredAttempts.length) * 100) : 0,
        avgTime: times.length > 0 ? Math.round(times.reduce((s, v) => s + v, 0) / times.length) : null
      })
    }
  }
  return { attempts, stats: computeStats(scores), pctStats: computeStats(pcts), questionStats }
}

export function getStudentPercentile(studentId, quizSetId) {
  // Server-maintained per-attempt stats: one tiny document per student per
  // quiz, so a percentile no longer requires everyone's attempt history.
  subscribeQuizStats(quizSetId)
  const stats = getQuizStatsCache(quizSetId)
  if (stats && stats.length >= 2) {
    const mine = stats.find((a) => a.studentId === studentId)
    if (!mine) return null
    const below = stats.filter((a) => (a.pct || 0) < (mine.pct || 0)).length
    return Math.round((below / stats.length) * 100)
  }

  const all = getAllAttemptsForQuizSet(quizSetId)
  const studentAttempt = all.find(a => a.studentId === studentId)
  if (!studentAttempt || all.length < 2) return null
  const studentPct = studentAttempt.total > 0 ? (studentAttempt.score / studentAttempt.total) * 100 : 0
  const below = all.filter(a => {
    const pct = a.total > 0 ? (a.score / a.total) * 100 : 0
    return pct < studentPct
  }).length
  return Math.round((below / all.length) * 100)
}

export function getCoursePercentile(studentId, courseId) {
  const data = loadData()
  const course = (data.courses || []).find(c => c.id === courseId)
  if (!course) return null
  const allQuizSetIds = course.modules.flatMap(m => m.quizSetIds)
  if (allQuizSetIds.length === 0) return null
  const attempts = collectStudentArray('homeworkAttempts')
  const relevantAttempts = attempts.filter(a => allQuizSetIds.includes(a.quizSetId))
  const studentIds = [...new Set(relevantAttempts.map(a => a.studentId))]
  if (studentIds.length < 2) return null
  const studentAvgs = []
  for (const sid of studentIds) {
    let totalScore = 0, totalMarks = 0
    for (const qsId of allQuizSetIds) {
      const attempt = relevantAttempts.find(a => a.quizSetId === qsId && a.studentId === sid)
      if (attempt) { totalScore += attempt.score; totalMarks += attempt.total }
    }
    if (totalMarks > 0) studentAvgs.push({ sid, pct: (totalScore / totalMarks) * 100 })
  }
  const me = studentAvgs.find(s => s.sid === studentId)
  if (!me || studentAvgs.length < 2) return null
  const below = studentAvgs.filter(s => s.pct < me.pct).length
  return Math.round((below / studentAvgs.length) * 100)
}

export function getOverallPercentile(studentId) {
  const attempts = collectStudentArray('homeworkAttempts')
  if (attempts.length === 0) return null
  const studentIds = [...new Set(attempts.map(a => a.studentId))]
  if (studentIds.length < 2) return null
  const studentAvgs = []
  for (const sid of studentIds) {
    const sa = attempts.filter(a => a.studentId === sid)
    const totalScore = sa.reduce((s, a) => s + a.score, 0)
    const totalMarks = sa.reduce((s, a) => s + a.total, 0)
    if (totalMarks > 0) studentAvgs.push({ sid, pct: (totalScore / totalMarks) * 100 })
  }
  const me = studentAvgs.find(s => s.sid === studentId)
  if (!me || studentAvgs.length < 2) return null
  const below = studentAvgs.filter(s => s.pct < me.pct).length
  return Math.round((below / studentAvgs.length) * 100)
}

// --- Homework Leaderboard ---

export function getHomeworkLeaderboard(classId, term) {
  // Prefer the server-maintained entries: they update within about a second of
  // any student's submission and cost one small document each, rather than
  // recomputing from every student's attempt history on every render.
  // Falls back to local computation until the first snapshot arrives.
  subscribeLeaderboard(classId)
  const entries = getLeaderboardCache(classId)
  if (entries) {
    return entries
      .map((e) => ({
        id: e.studentId,
        name: e.name || '',
        points: term ? (e.points?.[term] || 0) : (e.points?.all || 0),
        avatar: e.avatar || null,
      }))
      .sort((a, b) => {
        if (b.points !== a.points) return b.points - a.points
        return a.name.localeCompare(b.name)
      })
  }

  const data = loadData()
  const cls = data.classes[classId]
  if (!cls) return []
  const allAttempts = collectStudentArray('homeworkAttempts')
  const classCourses = (data.courses || []).filter(c => c.classId === classId && (!term || c.term === term))
  const quizModuleMap = new Map()
  for (const course of classCourses) {
    for (let mi = 0; mi < course.modules.length; mi++) {
      for (const qsId of course.modules[mi].quizSetIds) {
        quizModuleMap.set(qsId, { courseId: course.id, moduleIndex: mi })
      }
    }
  }
  return cls.studentIds
    .map(sid => {
      const student = data.students[sid]
      if (!student || student.archived) return null
      let totalScore = 0
      for (const a of allAttempts) {
        if (a.studentId !== sid) continue
        const loc = quizModuleMap.get(a.quizSetId)
        if (!loc) continue
        const start = (data.homeworkStarts || []).find(h => h.studentId === sid && h.courseId === loc.courseId)
        if (!start) { totalScore += a.score; continue }
        const deadlineMs = new Date(start.startedDate).getTime() + (loc.moduleIndex + 1) * 7 * 24 * 60 * 60 * 1000
        if (new Date(a.date).getTime() <= deadlineMs) totalScore += a.score
      }
      return { id: sid, name: student.name, points: totalScore, avatar: student.avatar || null }
    })
    .filter(Boolean)
    .sort((a, b) => {
      if (b.points !== a.points) return b.points - a.points
      return a.name.localeCompare(b.name)
    })
}

export function getHomeworkWeeklyStats(classId, studentId) {
  const data = loadData()
  const cls = data.classes[classId]
  if (!cls) return []
  const allAttempts = collectStudentArray('homeworkAttempts')
  const classCourses = (data.courses || []).filter(c => c.classId === classId && courseIncludesStudent(c, studentId))
  const results = []
  for (const course of classCourses) {
    for (let mi = 0; mi < course.modules.length; mi++) {
      const mod = course.modules[mi]
      if (mod.quizSetIds.length === 0) continue
      const studentScores = cls.studentIds.filter(sid => courseIncludesStudent(course, sid)).map(sid => {
        const attempts = mod.quizSetIds.map(qsId =>
          allAttempts.find(a => a.quizSetId === qsId && a.studentId === sid)
        ).filter(Boolean)
        if (attempts.length === 0) return null
        const score = attempts.reduce((s, a) => s + a.score, 0)
        const total = attempts.reduce((s, a) => s + a.total, 0)
        return { sid, pct: total > 0 ? Math.round((score / total) * 100) : 0 }
      }).filter(Boolean)
      const myEntry = studentScores.find(s => s.sid === studentId)
      if (!myEntry) continue
      const sorted = [...studentScores].sort((a, b) => b.pct - a.pct)
      const rank = sorted.findIndex(s => s.sid === studentId) + 1
      const firstAttempt = allAttempts.find(a => mod.quizSetIds.includes(a.quizSetId) && a.studentId === studentId)
      results.push({
        moduleName: mod.name,
        value: myEntry.pct,
        rank,
        totalStudents: studentScores.length,
        date: firstAttempt?.date || new Date().toISOString(),
      })
    }
  }
  return results
}

export function getHomeworkOverviewForStudent(studentId, classId) {
  const data = loadData()
  const classCourses = (data.courses || []).filter(c => c.classId === classId)
  const results = []
  for (const course of classCourses.filter(c => courseIncludesStudent(c, studentId))) {
    const start = (data.homeworkStarts || []).find(h => h.studentId === studentId && h.courseId === course.id)
    const moduleResults = course.modules.map((mod, i) => {
      const quizAttempts = mod.quizSetIds.map(qsId => {
        const attempt = collectStudentArray('homeworkAttempts').find(a => a.quizSetId === qsId && a.studentId === studentId)
        return attempt ? { score: attempt.score, total: attempt.total } : null
      }).filter(Boolean)
      const totalScore = quizAttempts.reduce((s, a) => s + a.score, 0)
      const totalMarks = quizAttempts.reduce((s, a) => s + a.total, 0)
      return { name: mod.name, index: i, quizCount: mod.quizSetIds.length, completed: quizAttempts.length, totalScore, totalMarks }
    })
    results.push({ courseId: course.id, courseName: course.name, term: course.term, started: !!start, modules: moduleResults })
  }
  return results
}

// --- Homework Start Tracking ---

export function startHomeworkCourse(studentId, courseId) {
  const existing = getStudentArray(studentId, 'homeworkStarts').find(h => h.courseId === courseId)
  if (existing) return existing
  const record = { id: 'hwstart-' + generateId(6), studentId, courseId, startedDate: new Date().toISOString() }
  mutateStudentArray(studentId, 'homeworkStarts', (arr) => arr.push(record))
  return record
}

export function getHomeworkStart(studentId, courseId) {
  return getStudentArray(studentId, 'homeworkStarts').find(h => h.courseId === courseId) || null
}

export function getUnlockedModuleCount(studentId, courseId) {
  const course = (loadData().courses || []).find((c) => c.id === courseId)
  return getUnlockedModuleCountForCourse(course, studentId)
}

export function getModuleDeadline(studentId, courseId, moduleIndex) {
  const start = getHomeworkStart(studentId, courseId)
  if (!start) return null
  return new Date(new Date(start.startedDate).getTime() + (moduleIndex + 1) * 7 * 24 * 60 * 60 * 1000)
}

export function getPendingHomeworkCount(studentId) {
  const data = loadData()
  const myAttempts = getStudentArray(studentId, 'homeworkAttempts')
  const studentClassIds = Object.entries(data.classes)
    .filter(([, cls]) => cls.studentIds.includes(studentId))
    .map(([id]) => id)
  const courses = (data.courses || []).filter((c) => studentClassIds.includes(c.classId) && courseIncludesStudent(c, studentId))
  let pending = 0, overdue = 0
  for (const course of courses) {
    // What is due, not what can be opened: every module is open now, and
    // counting them all would put a term of homework on one day's list.
    const expected = getExpectedModuleCount(course, studentId)
    if (expected === 0) continue
    const start = getHomeworkStart(studentId, course.id)
    const days = Math.floor((Date.now() - new Date(start.startedDate).getTime()) / (1000 * 60 * 60 * 24))
    const currentWeek = Math.floor(days / 7)
    const modules = course.modules || []
    for (let i = 0; i < Math.min(expected, modules.length); i++) {
      for (const qsId of (modules[i].quizSetIds || [])) {
        if (!myAttempts.some((a) => a.quizSetId === qsId)) {
          if (i < currentWeek) overdue++; else pending++
        }
      }
    }
  }
  return { pending, overdue }
}

export function getSchoolNewsfeed(orgId) {
  const data = loadData()
  const posts = (data.newsfeedPosts || []).filter(p => p.orgId === orgId)
  if (posts.length > 0) return posts.sort((a, b) => new Date(b.date) - new Date(a.date)).slice(0, 8)
  return [
    { id: 'welcome', title: 'Welcome Back!', body: 'A new term begins — set your goals and aim high this semester.', color: '#42a5f5', icon: '🎓', date: new Date().toISOString(), upvotes: 24, views: 128 },
    { id: 'tip1', title: 'Study Tip', body: 'Review your notes within 24 hours of each lesson to boost retention by 60%.', color: '#66bb6a', icon: '💡', date: new Date().toISOString(), upvotes: 18, views: 94 },
    { id: 'tip2', title: 'Revision Hall Reminder', body: 'Visit your Revision Hall daily — spacing out practice is the key to long-term memory.', color: '#ab47bc', icon: '🥷', date: new Date().toISOString(), upvotes: 12, views: 67 },
    { id: 'tip3', title: 'Coin Challenge', body: 'Complete all your assignments this week to earn bonus coins in the shop!', color: '#ffab00', icon: '🪙', date: new Date().toISOString(), upvotes: 31, views: 152 },
  ]
}

export function createNewsfeedPost(orgId, { title, body, color, icon }) {
  const data = loadData()
  if (!data.newsfeedPosts) data.newsfeedPosts = []
  const post = { id: 'nf-' + generateId(6), orgId, title, body, color: color || '#42a5f5', icon: icon || '📢', date: new Date().toISOString(), upvotes: 0, views: 0 }
  data.newsfeedPosts.push(post)
  saveData(data)
  return post
}

export function updateNewsfeedPost(postId, updates) {
  const data = loadData()
  const post = (data.newsfeedPosts || []).find(p => p.id === postId)
  if (!post) return null
  if (updates.title !== undefined) post.title = updates.title
  if (updates.body !== undefined) post.body = updates.body
  if (updates.color !== undefined) post.color = updates.color
  if (updates.icon !== undefined) post.icon = updates.icon
  saveData(data)
  return post
}

export function deleteNewsfeedPost(postId) {
  const data = loadData()
  data.newsfeedPosts = (data.newsfeedPosts || []).filter(p => p.id !== postId)
  saveData(data)
}

export function getStudentFeedData(studentId) {
  const data = loadData()
  // Attempts live in the student's own document. Reading the legacy shared
  // arrays here left the portal's "to do" and "recently completed" panels
  // permanently stale: a quiz finished a minute ago still showed as due.
  const attempts = getStudentArray(studentId, 'homeworkAttempts')
  const redos = getStudentArray(studentId, 'homeworkRedos')
  const progressAttempts = getStudentArray(studentId, 'quizAttempts')
  const hasAttemptFor = (quizSetId) => attempts.some(a => a.quizSetId === quizSetId)
  const twoDaysAgo = Date.now() - 2 * 24 * 60 * 60 * 1000

  // Who the student is still with. A student taken off a course keeps their
  // results — those live in My Reports — but the course's papers are no longer
  // theirs to open, and this feed was the way back into them.
  const enrolledClassIds = Object.entries(data.classes)
    .filter(([, cls]) => (cls.studentIds || []).includes(studentId))
    .map(([id]) => id)
  const enrolledCourses = (data.courses || [])
    .filter((c) => enrolledClassIds.includes(c.classId) && courseIncludesStudent(c, studentId))
  const enrolledSetIds = new Set(
    enrolledCourses.flatMap((c) => (c.modules || []).flatMap((m) => m.quizSetIds || [])),
  )

  const hwCompleted = [...attempts, ...redos]
    .filter(a => a.date && new Date(a.date).getTime() >= twoDaysAgo)
    .filter(a => enrolledSetIds.has(a.quizSetId))
    .map(a => {
      const set = (data.importedQuizSets || []).find(s => s.id === a.quizSetId)
      let courseId = null, moduleId = null
      for (const c of (data.courses || [])) {
        for (const m of (c.modules || [])) {
          if ((m.quizSetIds || []).includes(a.quizSetId)) { courseId = c.id; moduleId = m.id; break }
        }
        if (courseId) break
      }
      const course = courseId ? (data.courses || []).find(c => c.id === courseId) : null
      // A sealed trial paper shows that it was handed in and nothing else.
      const sealed = !quizResultsVisible(a.quizSetId, studentId)
      return { id: a.id, name: set ? (set.friendlyTitle || set.rawTitle || 'Quiz') : 'Quiz', courseName: course ? course.name : '', score: a.score, total: a.total, sealed, date: a.date, isRedo: !!a.redoOf, source: 'homework', courseId, moduleId, quizSetId: a.quizSetId }
    })

  const progressCompleted = progressAttempts
    .filter(a => a.date && new Date(a.date).getTime() >= twoDaysAgo)
    .filter(a => {
      const quiz = (data.quizzes || []).find(q => q.id === a.quizId)
      return quiz ? enrolledClassIds.includes(quiz.classId) : false
    })
    .map(a => {
      const quiz = (data.quizzes || []).find(q => q.id === a.quizId)
      const topic = quiz ? (data.topics || []).find(t => t.id === quiz.topicId) : null
      return { id: a.id, name: quiz ? quiz.title : 'Progress Test', courseName: topic ? topic.name : '', score: a.score, total: a.total, date: a.date, isRedo: false, source: 'progress', quizId: a.quizId, topicId: quiz?.topicId || null, classId: quiz?.classId || null }
    })

  const allSorted = [...hwCompleted, ...progressCompleted]
    .sort((a, b) => new Date(b.date) - new Date(a.date))
  const seen = new Set()
  const allCompleted = allSorted.filter(a => {
    const key = a.source === 'homework' ? `hw-${a.quizSetId}` : `prog-${a.quizId}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  }).slice(0, 5)

  const courses = enrolledCourses
  const dueAssignments = []
  for (const course of courses) {
    let start = getHomeworkStart(studentId, course.id)
    if (!start) {
      const hasAttempt = attempts.some(a => (course.modules || []).some(m => (m.quizSetIds || []).includes(a.quizSetId)))
      if (hasAttempt) {
        start = startHomeworkCourse(studentId, course.id)
      } else {
        continue
      }
    }
    const unlocked = getUnlockedModuleCount(studentId, course.id)
    if (unlocked === 0) continue
    const days = Math.floor((Date.now() - new Date(start.startedDate).getTime()) / (1000 * 60 * 60 * 24))
    const currentWeek = Math.floor(days / 7)
    const modules = course.modules || []
    for (let i = 0; i < Math.min(unlocked, modules.length); i++) {
      const mod = modules[i]
      for (const qsId of (mod.quizSetIds || [])) {
        const set = (data.importedQuizSets || []).find(s => s.id === qsId)
        if (set && set.trialTest) continue
        if (!hasAttemptFor(qsId)) {
          dueAssignments.push({ id: qsId, name: set ? (set.friendlyTitle || set.rawTitle || 'Quiz') : 'Quiz', module: mod.name || `Module ${i + 1}`, course: course.name, courseId: course.id, moduleId: mod.id, overdue: i < currentWeek })
        }
      }
    }
  }
  return { recentCompleted: allCompleted, dueAssignments }
}

// --- Revision Dojo ---

export function addDojoCard(studentId, question, sourceType, sourceId, questionIndex, meta) {
  // Only what the hall can actually ask. Everything else — cloze, matching,
  // sentence-dragging, writing — is revised in the module's revision quiz.
  const cardType = question?.type || 'multiple-choice'
  if (cardType !== 'multiple-choice' && cardType !== 'multi-description') return null
  const existingCards = getStudentArray(studentId, 'dojoCards')
  const exists = existingCards.find(c => c.sourceId === sourceId && !c.archived &&
    (question?.id && c.questionId ? c.questionId === question.id : c.questionIndex === questionIndex))
  if (exists) {
    if (meta && (!exists.courseName || !exists.quizTitle || !exists.className)) {
      mutateStudentArray(studentId, 'dojoCards', (arr) => {
        const card = arr.find(c => c.id === exists.id)
        if (card) {
          if (meta.courseName) card.courseName = meta.courseName
          if (meta.quizTitle) card.quizTitle = meta.quizTitle
          if (meta.className) card.className = meta.className
        }
      })
    }
    return exists
  }
  const data = loadData()
  const quizSet = (data.importedQuizSets || []).find(s => s.id === sourceId)
  // The question is not stored: the hall reads it from the quiz set through
  // withLiveQuestion, so a copy here is never looked at and was most of what
  // pushed two records past the size Firestore accepts. A custom card has no
  // quiz set to read from, so that one keeps its question.
  const snippet = String(question?.text || question?.prompt || '')
    .replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180)
  const card = {
    id: 'dojo_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8),
    studentId,
    questionSnippet: snippet,
    sourceType,
    sourceId,
    questionIndex,
    questionId: question?.id || null,
    className: meta?.className || '',
    courseName: meta?.courseName || '',
    quizTitle: meta?.quizTitle || '',
    topic: quizSet?.topic || meta?.topic || '',
    firstIncorrectDate: new Date().toISOString(),
    // Due now. A question got wrong today is exactly what a student wants to put
    // right today; the seven-day wait applied to the first attempt as well, so
    // the hall sat empty for a week after every test. Spacing starts once the
    // card has been answered — that is where it does its work.
    nextReviewDate: new Date().toISOString(),
    correctStreak: 0,
    answerCount: 0,
    archived: false,
    archivedDate: null,
    askTeacher: false,
  }
  mutateStudentArray(studentId, 'dojoCards', (arr) => arr.push(card))
  return card
}

// ============================================================
// THE TRAINING DOJO
//
// The suites themselves are shared and live in Firestore (trainingSuites).
// What is kept here is only this student's way through one: which suite, which
// heuristics it taught, and what they answered.
//
// Deliberately not a copy of the questions. A suite is around 6 KB and a
// student's record is one Firestore document with a 1 MiB ceiling on it - the
// ceiling that has already cost this school a record once. The reference plus
// the progress is under a kilobyte, and reads back identically.
// ============================================================

/**
 * The most runs one student keeps.
 *
 * At roughly 900 bytes each this is about 180 KB at the cap, which is a lot
 * of a student's document to spend on history. Finished runs are dropped
 * oldest-first when it is reached; an unfinished one is never dropped,
 * because that is work a child can still go back to.
 */
const MAX_TRAINING_RUNS = 200

/**
 * The question one run was built from, as it stands today.
 *
 * Read live rather than from the run, for the reason the dojo cards are: a
 * question edited since has to come back edited, and a question deleted since
 * has to come back as nothing so My Progress can say so instead of opening an
 * empty dojo.
 */
export function questionForTrainingRun(run) {
  if (!run?.sourceId) return null
  const data = loadData()
  const set = (data.importedQuizSets || []).find((x) => x.id === run.sourceId)
  if (!set) return null
  const byId = (set.questions || []).find((q) => q?.id === run.questionKey)
  if (byId) return { question: byId, index: set.questions.indexOf(byId), set }
  const m = /^idx-(\d+)$/.exec(String(run.questionKey || ''))
  if (!m) return null
  const i = Number(m[1])
  return set.questions?.[i] ? { question: set.questions[i], index: i, set } : null
}

/** Every Training Dojo this student has opened, newest last. */
export function getTrainingRuns(studentId) {
  return getStudentArray(studentId, 'dojoTraining')
}

/** This student's run on one question, if they have opened it before. */
export function getTrainingRun(studentId, sourceId, questionKey) {
  return getTrainingRuns(studentId).find(
    (r) => r && r.sourceId === sourceId && r.questionKey === questionKey) || null
}

/**
 * Writes a run, replacing the student's earlier state for the same question.
 *
 * Matched on the question rather than on the run id, so a second run started
 * because a device had not yet synced replaces the first instead of sitting
 * beside it as a duplicate row in My Progress.
 */
export function saveTrainingRun(studentId, run) {
  if (!studentId || !run?.id) return
  // Finishing a question in the dojo pays one token, once. The flag goes on
  // the run rather than being counted outside it, so a student who opens the
  // same question again - which the dojo allows, and which is good for them -
  // is not paid for it a second time.
  const before = getTrainingRun(studentId, run.sourceId, run.questionKey)
  const firstFinish = !!run.completedAt && !before?.tokenPaid
  const saved = firstFinish ? { ...run, tokenPaid: true } : run
  mutateStudentArray(studentId, 'dojoTraining', (arr) => {
    const at = arr.findIndex(
      (r) => r && r.sourceId === saved.sourceId && r.questionKey === saved.questionKey)
    if (at === -1) arr.push(saved)
    else arr[at] = saved

    if (arr.length <= MAX_TRAINING_RUNS) return
    // Oldest finished first. An unfinished run is work in progress and stays.
    const spare = arr
      .map((r, i) => ({ r, i }))
      .filter(({ r }) => r?.completedAt)
      .sort((a, b) => (a.r.completedAt || 0) - (b.r.completedAt || 0))
    let over = arr.length - MAX_TRAINING_RUNS
    const drop = new Set()
    for (const { i } of spare) { if (over-- <= 0) break; drop.add(i) }
    if (!drop.size) return
    const kept = arr.filter((_, i) => !drop.has(i))
    arr.length = 0
    arr.push(...kept)
  })
  if (firstFinish) addTokens(studentId, TRAINING_TOKENS)
  return firstFinish ? TRAINING_TOKENS : 0
}

export function findQuizSetLocation(quizSetId) {
  const data = loadData()
  for (const c of (data.courses || [])) {
    for (const m of (c.modules || [])) {
      if ((m.quizSetIds || []).includes(quizSetId)) return { courseId: c.id, moduleId: m.id, quizSetId }
    }
  }
  return null
}

// --- Live question lookup ---
// Cards keep a copy of the question from when they were created, but a teacher
// may edit it since. Show the current version from the quiz set, matched by
// the question's stable id (falling back to its position for cards made before
// ids existed). The stored copy is used only if the question is gone.
function findLiveQuestion(quizSetId, questionId, questionIndex) {
  const data = loadData()
  const set = (data.importedQuizSets || []).find((s) => s.id === quizSetId)
  if (!set) return null
  if (questionId) {
    const i = set.questions.findIndex((q) => q.id === questionId)
    return i === -1 ? null : { question: set.questions[i], index: i }
  }
  const q = set.questions[questionIndex]
  return q ? { question: q, index: questionIndex } : null
}

function isCustomCard(card) {
  return !!card?.custom || String(card?.sourceId || '').startsWith('custom_')
}

// Fills in where the card came from (quiz and course) when the card was saved
// without it, using the quiz set's current title and its place in a course.
function withOrigin(card, data) {
  if (isCustomCard(card) || (card.quizTitle && card.courseName && card.className)) return card
  const set = (data.importedQuizSets || []).find((s) => s.id === card.sourceId)
  const course = (data.courses || []).find((c) => (c.modules || []).some((m) => (m.quizSetIds || []).includes(card.sourceId)))
  const cls = course && (data.classes || {})[course.classId]
  return {
    ...card,
    className: card.className || cls?.name || '',
    courseName: card.courseName || course?.name || '',
    quizTitle: card.quizTitle || set?.friendlyTitle || set?.rawTitle || set?.name || '',
  }
}

function withLiveQuestion(card) {
  if (!card || isCustomCard(card)) return card
  const live = findLiveQuestion(card.sourceId, card.questionId, card.questionIndex)
  const base = live ? { ...card, question: live.question, questionIndex: live.index } : card
  const data = loadData()
  // Read from the quiz, here, every time - not stored on the card. See
  // setQuizSetSubject for why that matters.
  const set = (data.importedQuizSets || []).find((s) => s.id === card.sourceId)
  return withOrigin({ ...base, subject: subjectOfQuizSet(set) }, data)
}

/**
 * Which strip of the Revision Hall a card belongs on.
 *
 * Three subjects have a strip of their own and everything else shares the
 * fourth. Writing is deliberately among the everything else: a writing task is
 * marked by a teacher rather than being right or wrong, so it has no business
 * in a deck of multiple-choice cards - but a stray multiple-choice question
 * inside a writing quiz is still worth practising, and dropping it on the
 * floor would quietly lose revision a student had earned.
 */
export const HALL_STRIPS = ['reading', 'math', 'thinking', 'uncategorised']

export function hallStripOf(card) {
  const s = card?.subject
  return s === 'reading' || s === 'math' || s === 'thinking' ? s : 'uncategorised'
}

// A card only stays in the dojo while its question still exists. If quiz sets
// have not loaded at all (offline, failed read), keep everything rather than
// wiping the student's deck from view.
function questionStillExists(card) {
  if (isCustomCard(card)) return true
  const data = loadData()
  if (!(data.importedQuizSets || []).length) return true
  return !!findLiveQuestion(card.sourceId, card.questionId, card.questionIndex)
}

// The hall practises one question at a time, on a card with options to choose
// between. A cloze, a matching or a sentence-dragging question has no such
// shape, and one reaching the deck took the whole screen down with it. Those are
// revised in the module's revision quiz, which knows how to ask them.
function dojoCanPractise(card) {
  const type = card?.question?.type || 'multiple-choice'
  if (type !== 'multiple-choice' && type !== 'multi-description') return false
  return Array.isArray(card?.question?.options) && card.question.options.some(Boolean)
}

function liveDojoCards(studentId, keep) {
  return getStudentArray(studentId, 'dojoCards')
    .filter((c) => keep(c) && questionStillExists(c))
    .map(withLiveQuestion)
    .filter(dojoCanPractise)
}

// One-off per student: record the question id on cards created before ids
// existed, while positions still line up, so later reordering can't mislink them.
export function linkDojoCardQuestionIds(studentId) {
  const cards = getStudentArray(studentId, 'dojoCards')
  const updates = []
  for (const c of cards) {
    if (c.questionId || String(c.sourceId || '').startsWith('custom_')) continue
    const live = findLiveQuestion(c.sourceId, null, c.questionIndex)
    if (live?.question.id) updates.push([c.id, live.question.id])
  }
  if (!updates.length) return
  mutateStudentArray(studentId, 'dojoCards', (arr) => {
    for (const [id, qid] of updates) {
      const card = arr.find((c) => c.id === id)
      if (card) card.questionId = qid
    }
  })
}

export function getDojoCardsForStudent(studentId) {
  return liveDojoCards(studentId, c => !c.archived)
}

export function getDueDojoCards(studentId) {
  const now = new Date().toISOString()
  return liveDojoCards(studentId, c => !c.archived && !c.askTeacher && (!c.nextReviewDate || c.nextReviewDate <= now))
}

/**
 * Sends a question to the teachers of this student's classes.
 *
 * Flagging the revision card still happens - that is the student's own "ask for
 * help" deck - but the question now also leaves the record, because a flag
 * inside a child's own document was never seen by anybody.
 *
 * @param {string} studentId
 * @param {object} question the question as it stands in the quiz set
 * @param {string} quizSetId
 * @param {number} questionIndex
 * @param {string} [note] what the student says they do not understand
 * @returns {Promise<string|null>} the filed question's id
 */
/**
 * A line of a question with the markup taken out.
 *
 * Questions are stored as HTML, and stripping the tags alone leaves the
 * entities behind - an inbox then reads "How much is Johan paying?&nbsp;".
 */
export function plainSnippet(html) {
  return String(html || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim()
}

export function sendQuestionToTeachers(studentId, question, quizSetId, questionIndex, note = '') {
  const data = loadData()
  const student = data.students[studentId] || {}
  const set = (data.importedQuizSets || []).find((q) => q.id === quizSetId)
  // The groups this paper is taught in, narrowed to the ones the student is
  // actually in - a child taught by two teachers should not send a question
  // about one teacher's paper to both. The server decides this again as the
  // question lands, from data that cannot be stale; this is the first guess.
  const mine = (data.classGroups || [])
    .filter((g) => (g.studentIds || []).map(String).includes(String(studentId)))
    .map((g) => g.id)
  const course = (data.courses || []).find((c) =>
    (c.modules || []).some((m) => (m.quizSetIds || []).includes(quizSetId)))
  const ofThisClass = course?.classId
    ? new Set((data.classGroups || [])
      .filter((g) => String(g.classId) === String(course.classId))
      .map((g) => g.id))
    : null
  const scoped = ofThisClass ? mine.filter((id) => ofThisClass.has(id)) : []
  const groupIds = scoped.length ? scoped : mine
  return askTeacher({
    studentId: String(studentId),
    studentName: fullName(student) || student.name || '',
    groupIds,
    orgId: student.orgId || null,
    quizSetId,
    questionIndex,
    questionId: question?.id || null,
    quizTitle: set?.friendlyTitle || set?.rawTitle || '',
    // A line of the question, so an inbox reads without loading every quiz.
    questionSnippet: plainSnippet(question?.prompt || question?.text).slice(0, 180),
    studentNote: String(note || '').slice(0, 500),
  })
}

/**
 * Sends the question behind a revision card to the student's teachers.
 *
 * The card does not keep the question - the hall reads it from the quiz set -
 * so it is looked up here, with the card's own snippet as the fallback for a
 * custom card or a paper since deleted.
 */
export function askTeacherAboutCard(studentId, card) {
  if (!card) return Promise.resolve(null)
  const data = loadData()
  const set = (data.importedQuizSets || []).find((s) => s.id === card.sourceId)
  const question = set?.questions?.[card.questionIndex]
    || { id: card.questionId, text: card.questionSnippet || '' }
  return sendQuestionToTeachers(studentId, question, card.sourceId, card.questionIndex)
}

/** This student's questions and the answers to them, newest first. */
export function getMyAskedQuestions(studentId) {
  return loadAskedForStudent(studentId)
}

/** Every question waiting on the signed-in teacher's classes. */
export function getAskedForClasses() {
  return loadAskedForClasses()
}

/**
 * The question a student asked about, as it stands, with what they put for it.
 *
 * A filed question carries only a line of the prompt, which is enough to read
 * an inbox but not enough to answer anything: a teacher needs the question in
 * front of them, the options, and whether the child had a go at it. The paper
 * is pulled fresh from the cloud because it may have been edited since, and
 * the question is found by its permanent id first so a reordered paper does
 * not hand back somebody else's question.
 *
 * The answer is read from the student's own record. A teacher may not read the
 * submission archive - that is the recovery copy, and the rules keep it to
 * admins - so this is the same route the class dashboard takes.
 *
 * @param {object} ask a row from the asked-questions inbox
 * @returns {Promise<{question: object|null, index: number, answer: *,
 *   seconds: number, attempt: object|null, quizTitle: string, sat: boolean}>}
 */
export async function loadAskedQuestionContext(ask) {
  const empty = { question: null, index: 0, answer: undefined, seconds: 0, attempt: null, quizTitle: '', sat: false }
  if (!ask?.quizSetId) return empty
  const set = await refreshQuizSetFromCloud(ask.quizSetId)
  const questions = set?.questions || []
  const byId = ask.questionId ? questions.findIndex((q) => q.id === ask.questionId) : -1
  const index = byId >= 0 ? byId : Number(ask.questionIndex) || 0
  const question = questions[index] || null

  const studentId = String(ask.studentId || '')
  if (studentId) await loadStudentFirestore(studentId)
  // Their marked paper, or their latest redo of it if they asked while
  // working through it again.
  const attempt = getHomeworkAttempt(ask.quizSetId, studentId)
    || getStudentArray(studentId, 'homeworkRedos')
      .filter((a) => a.quizSetId === ask.quizSetId)
      .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))[0]
    || null

  return {
    question,
    index,
    answer: attempt?.answers?.[index],
    seconds: Number(attempt?.questionTimes?.[index]) || 0,
    attempt,
    quizTitle: set?.friendlyTitle || set?.rawTitle || ask.quizTitle || '',
    // Whether there is an answer to show at all - a question asked from the
    // revision hall was never sat as part of this paper.
    sat: !!attempt && attempt.answers?.[index] !== undefined,
  }
}

/** A teacher's reply to one question. */
export function answerAskedQuestion(askId, text, teacher) {
  return answerAsked(askId, {
    text: String(text || '').trim(),
    teacherId: String(teacher?.id || ''),
    teacherName: teacher?.name || '',
  })
}

/** The student has read the reply. */
/**
 * What finishing an answered question is worth.
 *
 * Less than mastering a revision card, which takes three correct answers in a
 * row: this takes one, and the answer has just been explained.
 */
export const ANSWER_PRACTICE_TOKENS = 2

/** What this student has already put right after their teacher answered. */
export function getAnswerPractice(studentId) {
  return getStudentArray(studentId, 'answerPractice')
}

/**
 * A student having another go at a question their teacher has answered.
 *
 * The point of the whole exercise is this attempt rather than the reading of
 * the reply, so it is what pays and what closes the card. Getting it wrong
 * costs nothing and is not recorded - the card stays open and they can try
 * again, because a child who is still stuck after an explanation needs another
 * go, not a mark against them.
 *
 * Getting it right also retires the revision card for that question where
 * there is one. They were sent to the hall for getting it wrong; they have now
 * got it right with the explanation in front of them, and leaving the card
 * there would ask them the same question twice over.
 *
 * @returns {number} tokens awarded, 0 if they had already done this one
 */
export function recordAnswerPractice(studentId, askId, questionId) {
  if (!studentId || !askId) return 0
  const already = getAnswerPractice(studentId).some((r) => r.askId === askId)
  if (already) return 0
  mutateStudentArray(studentId, 'answerPractice', (arr) => {
    arr.push({ askId, questionId: questionId || null, at: new Date().toISOString() })
  })
  if (questionId) {
    mutateStudentArray(studentId, 'dojoCards', (arr) => {
      for (const card of arr) {
        if (card.questionId === questionId && !card.archived) {
          card.archived = true
          card.archivedDate = new Date().toISOString()
          card.askTeacher = false
        }
      }
    })
  }
  addTokens(studentId, ANSWER_PRACTICE_TOKENS)
  return ANSWER_PRACTICE_TOKENS
}

export function markAskedQuestionSeen(askId) {
  return markAskedSeen(askId)
}

export function getDojoAskTeacherCards(studentId) {
  return liveDojoCards(studentId, c => c.askTeacher && !c.archived)
}

export function getDojoArchivedCards(studentId) {
  return liveDojoCards(studentId, c => c.archived)
}

/**
 * Whose card this is. Cards live in each student's own document now, so the
 * loaded student caches are searched first; the legacy shared array is only a
 * fallback for cards made before the migration. Reading the shared array alone
 * silently dropped every answer on a card created since.
 */
function findDojoCardOwner(cardId) {
  const caches = getAllStudentCaches()
  for (const [studentId, sData] of Object.entries(caches)) {
    if ((sData?.dojoCards || []).some((c) => c.id === cardId)) return studentId
  }
  const data = loadData()
  return (data.dojoCards || []).find((c) => c.id === cardId)?.studentId || null
}

/**
 * What a token is paid for. Decided 1 December.
 *
 * There are four, and all four are the same thing: going back over a
 * question that was wrong. A card reaching the archive - three correct
 * answers in a row, finished with - is worth five. A correct answer on the
 * daily revision, a question finished in the Training Dojo, and an
 * explanation accepted in Review All are worth one each.
 *
 * Nothing else pays. The daily puzzles, the arena and the trivia used to,
 * and the arena still costs a token to enter.
 *
 * These are decided here, in the function that writes the record, and not on
 * the screen that happened to be open. On the screen an award is lost when a
 * tab closes between the answer and the render, and paid twice when a
 * student reloads onto the same card - both of which have happened.
 */
const MASTERY_TOKENS = 5
const REVISION_TOKENS = 1
const TRAINING_TOKENS = 1

/**
 * One answer in the Revision Hall.
 *
 * Pays only when the card reaches the archive, which is the point: the Hall
 * is where a wrong answer is worked at until it is right three times, and it
 * is being finished with that is worth something, not each attempt.
 *
 * `masteryPaid` on the card is what stops it paying twice. A card that is
 * un-archived by a teacher and mastered again does not pay a second time,
 * because it is the same question.
 */
export function recordDojoAnswer(cardId, correct) {
  const studentId = findDojoCardOwner(cardId)
  if (!studentId) return null
  let result = null
  let mastered = false
  mutateStudentArray(studentId, 'dojoCards', (arr) => {
    const card = arr.find(c => c.id === cardId)
    if (!card) return
    card.answerCount = count(card.answerCount) + 1
    if (correct) {
      card.correctStreak = count(card.correctStreak) + 1
      if (card.correctStreak >= 3) {
        card.archived = true
        card.archivedDate = new Date().toISOString()
        if (!card.masteryPaid) { card.masteryPaid = true; mastered = true }
      } else {
        card.nextReviewDate = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString()
      }
    } else {
      card.correctStreak = 0
      card.nextReviewDate = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString()
    }
    result = { ...card }
  })
  if (!result) return null
  if (mastered) addTokens(studentId, MASTERY_TOKENS)
  return { ...result, tokensAwarded: mastered ? MASTERY_TOKENS : 0 }
}

/**
 * One answer on the daily revision.
 *
 * Unlike the Hall, every correct answer here pays - this is the run a
 * student is asked to do each day, and getting a question back is the whole
 * of it. Once per card per day: `tokenPaidDate` means re-running the day, or
 * reloading onto the same card, pays nothing further.
 *
 * An answer that also masters the card pays the mastery five INSTEAD of the
 * one, not as well. Five is already the larger of the two and a card can
 * only be finished with once.
 */
export function recordCompulsoryRevisionAnswer(cardId, correct) {
  const studentId = findDojoCardOwner(cardId)
  if (!studentId) return null
  const today = getTodayTriviaKey()
  let result = null
  let mastered = false
  let firstToday = false
  mutateStudentArray(studentId, 'dojoCards', (arr) => {
    const card = arr.find(c => c.id === cardId)
    if (!card) return
    card.answerCount = count(card.answerCount) + 1
    if (correct) {
      card.correctStreak = count(card.correctStreak) + 1
      if (card.tokenPaidDate !== today) { card.tokenPaidDate = today; firstToday = true }
      if (card.correctStreak >= 3) {
        card.archived = true
        card.archivedDate = new Date().toISOString()
        if (!card.masteryPaid) { card.masteryPaid = true; mastered = true }
      } else {
        card.nextReviewDate = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString()
      }
    } else {
      card.correctStreak = 0
    }
    result = { ...card }
  })
  if (!result) return null
  const gain = mastered ? MASTERY_TOKENS : (firstToday ? REVISION_TOKENS : 0)
  if (gain) addTokens(studentId, gain)
  return { ...result, tokensAwarded: gain, mastered }
}

export function markDojoAskTeacher(cardId) {
  const studentId = findDojoCardOwner(cardId)
  if (!studentId) return
  mutateStudentArray(studentId, 'dojoCards', (arr) => {
    const card = arr.find(c => c.id === cardId)
    if (card) card.askTeacher = true
  })
}

export function returnDojoCardToTraining(cardId) {
  const studentId = findDojoCardOwner(cardId)
  if (!studentId) return
  mutateStudentArray(studentId, 'dojoCards', (arr) => {
    const card = arr.find(c => c.id === cardId)
    if (card) {
      card.askTeacher = false
      card.correctStreak = 0
      card.nextReviewDate = new Date().toISOString()
    }
  })
}

export function getDojoKills(studentId) {
  const sData = loadStudentData(studentId)
  if (sData && sData._migrated && sData.dojoKills !== undefined) {
    return (sData.dojoKills || {})[studentId] || 0
  }
  const data = loadData()
  return (data.dojoKills || {})[studentId] || 0
}

/**
 * Turns mastered cards into tokens.
 *
 * The parameter used to be called `count`, which shadowed the helper of that
 * name that coerces a balance to a number - so `count(student.tokens)` called
 * a number and threw, every time, after the kills had already been cleared
 * from the student's own record and before the tokens were added. Mastery paid
 * nothing and cost the student their streak.
 */
/**
 * Pays out kills banked before mastery started paying directly.
 *
 * Mastering a card used to bank a "kill" that a student redeemed later, five
 * tokens each. Mastery now pays its five the moment the card archives, so
 * nothing adds to this counter any more and this function only ever drains
 * what was already there - at the same five, so no child is short-changed by
 * the change. When the last backlog is gone this can go with it.
 */
export function redeemDojoKills(studentId, howMany) {
  const available = getDojoKills(studentId)
  const redeemable = Math.min(count(howMany), available)
  if (redeemable <= 0) return 0
  const sData = loadStudentData(studentId)
  if (sData && sData._migrated) {
    if (!sData.dojoKills) sData.dojoKills = {}
    sData.dojoKills[studentId] = available - redeemable
    saveStudentData(studentId, sData, ['dojoKills'])
  }
  const data = loadData()
  if (!data.dojoKills) data.dojoKills = {}
  data.dojoKills[studentId] = available - redeemable
  const student = data.students[studentId]
  if (student) {
    student.tokens = count(student.tokens) + redeemable * 5
    student.tokensEarned = count(student.tokensEarned) + redeemable * 5
  }
  saveData(data)
  return redeemable * 5
}

export function saveDojoClones(cardId, studentId, questions) {
  const entry = {
    id: 'clone_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8),
    dojoCardId: cardId,
    studentId,
    questions,
    generatedDate: new Date().toISOString(),
    reviewed: false,
  }
  mutateStudentArray(studentId, 'dojoClones', (arr) => arr.push(entry))
  return entry
}

export function getDojoClonesForTeacher(orgId) {
  const data = loadData()
  const orgStudentIds = Object.values(data.students).filter(s => s.orgId === orgId).map(s => s.id)
  return (data.dojoClones || []).filter(c => orgStudentIds.includes(c.studentId) && !c.reviewed)
}

export function markDojoCloneReviewed(cloneId) {
  const data = loadData()
  const clone = (data.dojoClones || []).find(c => c.id === cloneId)
  if (clone) clone.reviewed = true
  saveData(data)
}

export function reportDojoClone(cardId, studentId, questionIndex) {
  const data = loadData()
  const clone = (data.dojoClones || []).find(c => c.dojoCardId === cardId && c.studentId === studentId)
  if (clone && clone.questions[questionIndex]) {
    clone.questions[questionIndex].reported = true
  }
  saveData(data)
}

// --- Dojo: Endless Practice ---
export function getDojoEndlessCards(studentId, { topic, count } = {}) {
  let cards = liveDojoCards(studentId, c => !c.archived && !c.askTeacher)
  if (topic && topic !== 'all') {
    cards = cards.filter(c => (c.topic || '') === topic)
  }
  cards.sort((a, b) => (a.answerCount || 0) - (b.answerCount || 0))
  if (count && count > 0 && count < cards.length) {
    cards = cards.slice(0, count)
  }
  return cards
}

export function getDojoTopics(studentId) {
  const cards = getStudentArray(studentId, 'dojoCards').filter(c => !c.archived && !c.askTeacher && questionStillExists(c))
  const topics = {}
  for (const c of cards) {
    const t = c.topic || 'Uncategorised'
    topics[t] = (topics[t] || 0) + 1
  }
  return topics
}

/**
 * Which subject a quiz is under: the teacher's answer, or a guess at it.
 *
 * An explicitly set subject always wins. `subjectForQuizSet` reads the title
 * and gets about 98 of every 100 right, which is what makes this worth having
 * as a fallback rather than a thousand quizzes needing to be labelled by hand
 * before the hall works at all. The panel shows the guess filled in so a
 * teacher corrects rather than enters.
 *
 * @returns {string|null} a TAG_SUBJECTS id, or null when nothing can say
 */
export function subjectOfQuizSet(set) {
  if (!set) return null
  const chosen = String(set.subject || '')
  if (TAG_SUBJECTS.some((s) => s.id === chosen)) return chosen
  return subjectForQuizSet(set) || null
}

/** True when the subject was a teacher's decision rather than read off a title. */
export function quizSetSubjectIsExplicit(set) {
  return TAG_SUBJECTS.some((s) => s.id === String(set?.subject || ''))
}

/**
 * Files a quiz under a subject. Every question in it is that subject.
 *
 * Nothing is written to the questions or to the revision cards made from them.
 * The card reads its subject back through the quiz set every time it is shown,
 * in the same breath as it reads the question itself - so a quiz filed wrongly
 * and put right later corrects every card ever made from it, including cards
 * made months ago. Copying the value onto the cards, which is what the older
 * `topic` field does below, would leave those needing a repair script.
 *
 * Passing null clears it, and the title guess takes over again.
 */
export function setQuizSetSubject(quizSetId, subject) {
  const data = loadData()
  const set = (data.importedQuizSets || []).find((s) => s.id === quizSetId)
  if (!set) return false
  const valid = TAG_SUBJECTS.some((s) => s.id === subject)
  if (!subject || !valid) delete set.subject
  else set.subject = subject
  saveData(data)
  return true
}

export function setQuizSetTopic(quizSetId, topic) {
  const data = loadData()
  const set = (data.importedQuizSets || []).find(s => s.id === quizSetId)
  if (!set) return
  set.topic = topic
  for (const card of (data.dojoCards || [])) {
    if (card.sourceId === quizSetId) card.topic = topic
  }
  saveData(data)
  // Cards in each student's own document need the new topic too.
  for (const [studentId, sData] of Object.entries(getAllStudentCaches())) {
    if (!(sData?.dojoCards || []).some((c) => c.sourceId === quizSetId)) continue
    mutateStudentArray(studentId, 'dojoCards', (arr) => {
      for (const card of arr) if (card.sourceId === quizSetId) card.topic = topic
    })
  }
}

export function archiveDojoCard(cardId) {
  const studentId = findDojoCardOwner(cardId)
  if (!studentId) return
  mutateStudentArray(studentId, 'dojoCards', (arr) => {
    const card = arr.find(c => c.id === cardId)
    if (card) { card.archived = true; card.archivedDate = new Date().toISOString() }
  })
}

export function unarchiveDojoCard(cardId) {
  const studentId = findDojoCardOwner(cardId)
  if (!studentId) return
  mutateStudentArray(studentId, 'dojoCards', (arr) => {
    const card = arr.find(c => c.id === cardId)
    if (card) { card.archived = false; card.archivedDate = null; card.correctStreak = 0; card.nextReviewDate = new Date().toISOString() }
  })
}

// --- Dojo: Custom Image Questions ---
export function addCustomDojoCard(studentId, question, orgId, topic) {
  const card = {
    id: 'dojo_custom_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8),
    studentId,
    question,
    sourceType: 'custom',
    sourceId: 'custom_' + Date.now(),
    questionIndex: 0,
    courseName: 'My Questions',
    quizTitle: 'Uploaded',
    topic: topic || '',
    firstIncorrectDate: new Date().toISOString(),
    nextReviewDate: new Date().toISOString(),
    correctStreak: 0,
    answerCount: 0,
    archived: false,
    archivedDate: null,
    askTeacher: false,
    custom: true,
  }
  mutateStudentArray(studentId, 'dojoCards', (arr) => arr.push(card))
  mutateStudentArray(studentId, 'dojoCustomReview', (arr) => arr.push({
    id: card.id,
    studentId,
    orgId,
    question,
    submittedDate: new Date().toISOString(),
    status: 'pending',
  }))
  return card
}

export function getCustomDojoReviewQueue(orgId) {
  const data = loadData()
  return (data.dojoCustomReview || []).filter(r => r.orgId === orgId && r.status === 'pending')
}

export function approveCustomDojoCard(reviewId) {
  const data = loadData()
  const review = (data.dojoCustomReview || []).find(r => r.id === reviewId)
  if (review) review.status = 'approved'
  saveData(data)
}

export function rejectCustomDojoCard(reviewId) {
  const data = loadData()
  const review = (data.dojoCustomReview || []).find(r => r.id === reviewId)
  if (review) review.status = 'rejected'
  const card = (data.dojoCards || []).find(c => c.id === reviewId)
  if (card) {
    data.dojoCards = data.dojoCards.filter(c => c.id !== reviewId)
  }
  saveData(data)
  // The card itself lives in the student's own document.
  const ownerId = review?.studentId || findDojoCardOwner(reviewId)
  if (ownerId) {
    mutateStudentArray(ownerId, 'dojoCards', (arr) => {
      const kept = arr.filter((c) => c.id !== reviewId)
      arr.length = 0
      arr.push(...kept)
    })
  }
}

// --- Shop Pools (Books / Tech & Novelty) ---

export function getPoolItems(orgId, pool) {
  const data = loadData()
  return data.shopPools.filter(i => i.orgId === orgId && i.pool === pool)
}

export function createPoolItem(pool, name, price, icon, orgId, description = '') {
  const data = loadData()
  const id = generateId(8)
  const item = { id, orgId, pool, name, price, icon, description }
  data.shopPools.push(item)
  saveData(data)
  return item
}

export function updatePoolItem(itemId, updates) {
  const data = loadData()
  const idx = data.shopPools.findIndex(i => i.id === itemId)
  if (idx === -1) return null
  Object.assign(data.shopPools[idx], updates)
  saveData(data)
  return data.shopPools[idx]
}

export function deletePoolItem(itemId) {
  const data = loadData()
  data.shopPools = data.shopPools.filter(i => i.id !== itemId)
  saveData(data)
  return true
}

// --- Loot Chest Pool ---

export function getLootChestPool(orgId) {
  const data = loadData()
  return (data.lootChestPool || []).filter(a => a.orgId === orgId)
}

export function addLootChestItem(orgId, url, rarity = 'common', name = '', lootType = 'decoration') {
  const data = loadData()
  const id = generateId(8)
  data.lootChestPool.push({ id, orgId, url, rarity, name, lootType })
  saveData(data)
  return { id, orgId, url, rarity, name, lootType }
}

export function updateLootChestItem(itemId, updates) {
  const data = loadData()
  const idx = (data.lootChestPool || []).findIndex(a => a.id === itemId)
  if (idx === -1) return null
  Object.assign(data.lootChestPool[idx], updates)
  saveData(data)
  return data.lootChestPool[idx]
}

export function deleteLootChestItem(itemId) {
  const data = loadData()
  data.lootChestPool = (data.lootChestPool || []).filter(a => a.id !== itemId)
  saveData(data)
  return true
}

export function rollLootChest(studentId, orgId) {
  const data = loadData()
  const student = data.students[studentId]
  if (!student || student.tokens < 1) return null

  const pool = (data.lootChestPool || []).filter(a => a.orgId === orgId)
  if (pool.length === 0) return null

  const totalWeight = Object.values(RARITY_WEIGHTS).reduce((a, b) => a + b, 0)
  let roll = Math.random() * totalWeight
  let pickedRarity = 'common'
  for (const tier of RARITY_TIERS) {
    roll -= RARITY_WEIGHTS[tier]
    if (roll <= 0) { pickedRarity = tier; break }
  }

  let candidates = pool.filter(a => a.rarity === pickedRarity)
  if (candidates.length === 0) {
    const idx = RARITY_TIERS.indexOf(pickedRarity)
    for (let d = 1; d < RARITY_TIERS.length; d++) {
      if (idx - d >= 0) candidates = pool.filter(a => a.rarity === RARITY_TIERS[idx - d])
      if (candidates.length > 0) { pickedRarity = RARITY_TIERS[idx - d]; break }
      if (idx + d < RARITY_TIERS.length) candidates = pool.filter(a => a.rarity === RARITY_TIERS[idx + d])
      if (candidates.length > 0) { pickedRarity = RARITY_TIERS[idx + d]; break }
    }
  }
  if (candidates.length === 0) return null

  const picked = candidates[Math.floor(Math.random() * candidates.length)]
  student.tokens = count(student.tokens) - 1
  if (!student.unlockedLoot) student.unlockedLoot = []
  const isDuplicate = student.unlockedLoot.some(a => a.url === picked.url)
  if (!isDuplicate) {
    student.unlockedLoot.push({ url: picked.url, rarity: picked.rarity, name: picked.name, lootType: picked.lootType })
  }

  saveData(data)
  return { loot: picked, isDuplicate }
}

// --- Voucher Config ---

export function getVoucherConfig(orgId) {
  const data = loadData()
  return data.voucherConfig[orgId] || {
    enabled: true,
    tiers: [
      { amount: 20, price: 2000, enabled: true },
      { amount: 50, price: 5000, enabled: true },
      { amount: 100, price: 10000, enabled: true },
    ],
  }
}

export function updateVoucherConfig(orgId, config) {
  const data = loadData()
  data.voucherConfig[orgId] = config
  saveData(data)
  return config
}

// --- Deterministic Shop Rotation ---

function seededRandom(seed) {
  let t = (seed + 0x6D2B79F5) | 0
  t = Math.imul(t ^ (t >>> 15), t | 1)
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

function seededShuffle(arr, seed) {
  const copy = [...arr]
  for (let i = copy.length - 1; i > 0; i--) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    const j = seed % (i + 1)
    ;[copy[i], copy[j]] = [copy[j], copy[i]]
  }
  return copy
}

export function getShopRotationEpoch() {
  const ANCHOR = new Date('2024-01-01T00:00:00Z').getTime()
  const TWO_WEEKS_MS = 14 * 24 * 60 * 60 * 1000
  const epoch = Math.floor((Date.now() - ANCHOR) / TWO_WEEKS_MS)
  const nextRefresh = ANCHOR + (epoch + 1) * TWO_WEEKS_MS
  return { epoch, nextRefreshMs: nextRefresh }
}

export function getRotatedShopItems(orgId) {
  const data = loadData()
  const { epoch } = getShopRotationEpoch()

  const booksPool = data.shopPools.filter(i => i.orgId === orgId && i.pool === 'books').sort((a, b) => a.id.localeCompare(b.id))
  const techPool = data.shopPools.filter(i => i.orgId === orgId && i.pool === 'tech').sort((a, b) => a.id.localeCompare(b.id))

  const books = seededShuffle(booksPool, epoch).slice(0, 5)
  const tech = seededShuffle(techPool, epoch).slice(0, 3)

  const vc = data.voucherConfig[orgId] || {
    enabled: true,
    tiers: [
      { amount: 20, price: 2000, enabled: true },
      { amount: 50, price: 5000, enabled: true },
      { amount: 100, price: 10000, enabled: true },
    ],
  }
  const vouchers = vc.enabled
    ? vc.tiers.filter(t => t.enabled).map(t => ({
        id: `voucher-${t.amount}`,
        name: `$${t.amount} Gift Voucher`,
        price: t.price,
        icon: '🎟️',
        isVoucher: true,
      }))
    : []

  const cosmetics = [
    { id: 'avatar-egg', name: 'Avatar Sprite Egg', price: 1, icon: '🥚', currency: 'tokens', type: 'egg' },
    { id: 'loot-chest', name: 'Treasure Loot Chest', price: 1, icon: '🎁', currency: 'tokens', type: 'lootChest' },
  ]

  return { books, tech, vouchers, cosmetics }
}

// --- Purchase Pool Item (rotated items) ---

export function getPurchasedTracks(studentId) {
  const data = loadData()
  const student = data.students[studentId]
  return (student && student.purchasedTracks) || []
}

export function getRotatedTracks(allTracks, studentId) {
  const { epoch } = getShopRotationEpoch()
  const shuffled = seededShuffle(allTracks, epoch * 7919)
  const onSale = shuffled.slice(0, 3)
  const owned = getPurchasedTracks(studentId)
  const onSaleIds = new Set(onSale.map(t => t.id))
  const ownedOffSale = allTracks.filter(t => owned.includes(t.id) && !onSaleIds.has(t.id))
  return { onSale, ownedOffSale }
}

export function purchaseTrack(studentId, trackId, price) {
  const data = loadData()
  const student = data.students[studentId]
  if (!student) return false
  if (!student.purchasedTracks) student.purchasedTracks = []
  if (student.purchasedTracks.includes(trackId)) return false
  const coins = coinBalance(student, pointsFor(data, studentId))
  if (coins < price) return false
  student.coinsSpent = count(student.coinsSpent) + count(price)
  student.purchasedTracks.push(trackId)
  saveData(data)
  return true
}

export function purchasePoolItem(studentId, item) {
  const data = loadData()
  const student = data.students[studentId]
  if (!student) return null

  if (item.currency === 'tokens') {
    if (student.tokens < item.price) return null
    student.tokens = count(student.tokens) - count(item.price)
  } else {
    const coins = coinBalance(student, pointsFor(data, studentId))
    if (coins < item.price) return null
    student.coinsSpent = count(student.coinsSpent) + count(item.price)
  }

  const id = generateId(10)
  const purchase = {
    id,
    studentId,
    itemId: item.id,
    itemName: item.name,
    price: item.price,
    currency: item.currency || 'coins',
    date: new Date().toISOString(),
    status: 'pending',
  }
  data.purchases.push(purchase)
  saveData(data)
  return purchase
}

// --- Lifetime Tokens Leaderboard ---

export function getLifetimeTokensLeaderboard(orgId) {
  const data = loadData()
  return Object.entries(data.students)
    .filter(([, s]) => s.orgId === orgId && !s.archived)
    .map(([id, s]) => ({ id, name: s.name, tokensEarned: s.tokensEarned || 0, avatar: s.avatar }))
    .sort((a, b) => b.tokensEarned - a.tokensEarned)
}

export function isBattlegroundsApproved(studentId) {
  const data = loadData()
  const s = data.students[studentId]
  return s ? !!s.battlegroundsApproved : false
}

export function setBattlegroundsApproval(studentId, approved) {
  const data = loadData()
  if (!data.students[studentId]) return false
  data.students[studentId].battlegroundsApproved = approved
  saveData(data)
  return true
}

export function pingBattlegroundsPresence(studentId) {
  const data = loadData()
  if (!data.students[studentId]) return
  data.students[studentId].battlegroundsLastActive = Date.now()
  saveData(data)
}

export function getBattlegroundsOnlineCount(orgId) {
  const data = loadData()
  const threshold = Date.now() - 5 * 60 * 1000
  return Object.values(data.students)
    .filter(s => s.orgId === orgId && !s.archived && s.battlegroundsApproved && s.battlegroundsLastActive > threshold)
    .length
}

export function getTodayTriviaKey() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/**
 * Today's trivia question, from the bank.
 *
 * The game used to ask a model for a question each morning and fall back to
 * five hardcoded ones when the call failed, so a bad week showed the same five
 * over and over. It now draws from a bank, and only asks a model if the bank
 * has somehow run dry.
 *
 * The question is chosen by the date, so everybody in the school gets the same
 * one and the comparison at the end means something. It walks forward from the
 * seeded position rather than picking again on a collision, so a retired
 * question costs one step rather than an unbounded retry.
 *
 * @param {string[]} [retired] ids to skip
 */
export function pickTriviaFromBank(bank, retired = []) {
  const live = bank.filter((q) => !retired.includes(q.id))
  if (!live.length) return null
  const d = getTodayTriviaKey().split('-').map(Number)
  // A plain day count, so consecutive days are consecutive questions rather
  // than landing on the same one twice in a month.
  const days = Math.floor(Date.UTC(d[0], d[1] - 1, d[2]) / 86400000)
  return live[((days % live.length) + live.length) % live.length]
}

/**
 * Which bank questions have proved useless, judged on how students did.
 *
 * A question nearly everybody gets right is not testing anything, and one
 * nearly everybody gets wrong is either broken or unfair. Both are retired,
 * but only once enough students have answered for the figure to mean
 * something - below that threshold a run of three wrong answers would bin a
 * perfectly good question.
 */
export function getRetiredTriviaIds(minAnswers = 12, tooEasy = 0.85, tooHard = 0.2) {
  const data = loadData()
  const log = data.triviaOutcomes || {}
  const out = []
  for (const [id, rec] of Object.entries(log)) {
    const n = count(rec?.seen)
    if (n < minAnswers) continue
    const rate = count(rec?.correct) / n
    if (rate >= tooEasy || rate <= tooHard) out.push(id)
  }
  return out
}

/** Records how one student went on one bank question. */
export function recordTriviaOutcome(questionId, correct) {
  if (!questionId) return
  const data = loadData()
  if (!data.triviaOutcomes) data.triviaOutcomes = {}
  const rec = data.triviaOutcomes[questionId] || { seen: 0, correct: 0 }
  rec.seen = count(rec.seen) + 1
  if (correct) rec.correct = count(rec.correct) + 1
  data.triviaOutcomes[questionId] = rec
  saveData(data)
}

/** Every bank question with its live accuracy, hardest first. */
export function getTriviaBankReport(bank) {
  const data = loadData()
  const log = data.triviaOutcomes || {}
  const retired = getRetiredTriviaIds()
  return bank.map((q) => {
    const rec = log[q.id] || { seen: 0, correct: 0 }
    const seen = count(rec.seen)
    return {
      id: q.id,
      category: q.category,
      question: q.question,
      seen,
      correct: count(rec.correct),
      pct: seen ? Math.round((count(rec.correct) / seen) * 100) : null,
      retired: retired.includes(q.id),
    }
  }).sort((a, b) => (a.pct ?? 999) - (b.pct ?? 999))
}

export function getDailyTrivia() {
  const data = loadData()
  const today = getTodayTriviaKey()
  if (data.dailyTrivia && data.dailyTrivia.date === today) return data.dailyTrivia
  return null
}

export function setDailyTrivia(trivia) {
  const data = loadData()
  data.dailyTrivia = { ...trivia, date: getTodayTriviaKey() }
  saveData(data)
}

export function hasDailyTriviaBeenAnswered(studentId) {
  const data = loadData()
  const s = data.students[studentId]
  if (!s) return true
  return s.lastTriviaDate === getTodayTriviaKey()
}

export function completeDailyTrivia(studentId, correct, chosenIndex) {
  const data = loadData()
  if (!data.students[studentId]) return false
  // Per-question accuracy is what lets a question that turns out to be too
  // easy or impossible retire itself.
  const qid = data.dailyTrivia?.id
  data.students[studentId].lastTriviaDate = getTodayTriviaKey()
  data.students[studentId].lastTriviaCorrect = correct
  data.students[studentId].lastTriviaChoice = chosenIndex
  // The trivia used to pay a token for a correct answer. It no longer does:
  // a general-knowledge question is not a question the student got wrong and
  // came back to, which is what a token is for now. The answer is still
  // recorded, because the whole-school comparison on the card reads it.
  saveData(data)
  if (qid) recordTriviaOutcome(qid, correct)
  return correct
}

export function getDailyTriviaStats() {
  const data = loadData()
  const todayKey = getTodayTriviaKey()
  let total = 0
  let correct = 0
  const choices = [0, 0, 0, 0]
  for (const s of Object.values(data.students)) {
    if (s.lastTriviaDate === todayKey) {
      total++
      if (s.lastTriviaCorrect) correct++
      if (s.lastTriviaChoice != null && s.lastTriviaChoice >= 0 && s.lastTriviaChoice < 4) {
        choices[s.lastTriviaChoice]++
      }
    }
  }
  const pct = total > 0 ? Math.round((correct / total) * 100) : 0
  const choicePcts = total > 0 ? choices.map(c => Math.round((c / total) * 100)) : [0, 0, 0, 0]
  return { total, correct, pct, choices, choicePcts }
}

/**
 * Today's slice of a dailyGames map, and nothing else.
 *
 * This is the whole of what the shared roster is allowed to keep. Why it is
 * allowed so little is in allDailyGames below.
 */
function todayOnly(dailyGames) {
  const key = getTodayTriviaKey()
  const today = dailyGames?.[key]
  return today ? { [key]: today } : {}
}

/**
 * One game's state, out of the two copies there can be of it.
 *
 * The student's own record wins, because it is the store. The exception is
 * the three flags that say a game is finished and paid for: if either copy
 * has one set, the merged state has it set. A finished game that read as
 * unfinished would be handed back to the child to play again, and `awarded`
 * is the only thing standing between that and a second token payout for the
 * same puzzle.
 */
const DAILY_GAME_TRUE_WINS = ['awarded', 'coinsAwarded', 'gameOver']
function mergeDailyGameState(mine, shared) {
  if (!shared) return mine || null
  if (!mine) return shared
  const out = { ...shared, ...mine }
  for (const flag of DAILY_GAME_TRUE_WINS) {
    if (mine[flag] === true || shared[flag] === true) out[flag] = true
  }
  return out
}

/**
 * Every day of one student's daily-game record.
 *
 * Their own document holds the history - all of it, back as far as it goes.
 * The roster holds today and only today, because a map per child per day
 * that never shrinks is what took appData/core to 103% of Firestore's
 * 40,000-index-entry ceiling, and over that ceiling EVERY write to it is
 * refused: no new students, no new classes, no new courses.
 *
 * Both are read, and not only out of caution. A tab running the previous
 * build writes the roster and nothing else, so during a rollout today's play
 * can be there and not yet here.
 */
function allDailyGames(studentId) {
  const prof = getStudentProfile(studentId)
  const roster = (loadData().students || {})[studentId] || {}
  const out = { ...(prof?.dailyGames || {}) }
  for (const [day, games] of Object.entries(roster.dailyGames || {})) {
    const mine = out[day]
    if (!mine) { out[day] = games; continue }
    const merged = { ...mine }
    for (const [gameId, state] of Object.entries(games || {})) {
      merged[gameId] = mergeDailyGameState(mine[gameId], state)
    }
    out[day] = merged
  }
  return out
}

/**
 * Writes one day's game state: to the record that keeps it, and the roster
 * that compares it.
 *
 * `mutateFn` is handed a dailyGames map and changes it in place. It is called
 * once for each copy, so it must not depend on what it finds there.
 *
 * Deliberately NOT mutateStudentProfile. That mirrors every profile field it
 * sees change, and for most students here the profile holds zeroes beside a
 * roster holding the real token and coin balances - so mirroring through it
 * would write those zeroes over the balances. Which of the two numbers is
 * true is a separate decision, written up in NEEDS-ROB.md. This moves
 * dailyGames and touches nothing else.
 */
function mutateDailyGames(studentId, mutateFn, alsoRoster = null) {
  const sData = loadStudentData(studentId)
  if (sData && sData._migrated) {
    if (!sData.profile) sData.profile = {}
    const days = { ...(sData.profile.dailyGames || {}) }
    mutateFn(days)
    sData.profile.dailyGames = days
    saveStudentData(studentId, sData, ['profile'])
  } else {
    // Their record has not arrived on this device. The roster write below
    // still happens, so nothing a child has just done is dropped - it is
    // only missing from their own record, and the next load reconciles it.
    console.warn(`store: ${studentId}'s record has not loaded - today's game state is going to the roster only`)
  }
  const data = loadData()
  const student = (data.students || {})[studentId]
  if (!student) return
  const days = { ...(student.dailyGames || {}) }
  mutateFn(days)
  student.dailyGames = todayOnly(days)
  if (alsoRoster) alsoRoster(student)
  saveData(data)
}

export function getDailyGameState(studentId, gameId) {
  if (!studentId) return null
  const key = getTodayTriviaKey()
  return allDailyGames(studentId)[key]?.[gameId] || null
}

export function saveDailyGameState(studentId, gameId, state) {
  const key = getTodayTriviaKey()
  mutateDailyGames(studentId, (days) => {
    days[key] = { ...(days[key] || {}), [gameId]: state }
  })
}

/**
 * What a daily puzzle pays, once a day.
 *
 * These pay tokens. Coins are what a student earns from the work - the first
 * attempt at a paper, and the marks a teacher enters - and the Battlegrounds
 * are deliberately kept clear of them, so that nothing a child plays can move
 * the balance they spend in the shop.
 *
 * This used to award coins, and it awarded them by taking the amount off
 * coinsSpent, which made a third way for coins to enter the system on top of
 * the scores and the bonus field. That is gone: tokens are one field, added
 * to in one way.
 *
 * The once-a-day guard still reads the old `coinsAwarded` flag as well as the
 * new one, so a student who has already played today cannot play again for
 * tokens.
 */
/**
 * Daily puzzles pay nothing. Decided 1 December.
 *
 * Tokens are earned by reviewing work, not by playing: a Revision Hall card
 * reaching archive, a correct answer on the daily revision, finishing a
 * question in the Training Dojo, and explaining a question in Review All. A
 * word puzzle is not one of those, however good it is for them.
 *
 * The six call sites stay, and the flag is still written, so the games go on
 * recording that today's puzzle was finished - which is what the
 * cross-student comparison and the streaks read - and turning payment back
 * on is one line here rather than seven files. The guard still reads both
 * copies of the day for the same reason it always did: if this is ever
 * switched back on, it must not be possible to claim a puzzle twice.
 *
 * @param {string} studentId
 * @param {string} gameId
 * @param {number} [amount] what it would have paid, under the old rules
 * @returns {boolean} false, always - nothing was awarded
 */
export function awardDailyGameTokens(studentId, gameId, amount = 0) {
  const key = getTodayTriviaKey()
  const played = allDailyGames(studentId)[key]?.[gameId]
  if (played?.awarded || played?.coinsAwarded) return false
  if (!(loadData().students || {})[studentId]) return false
  mutateDailyGames(studentId, (days) => {
    days[key] = { ...(days[key] || {}) }
    days[key][gameId] = { ...(days[key][gameId] || {}), awarded: true }
  })
  console.info(`store: ${studentId} finished ${gameId}; ${count(amount)} token(s) `
    + 'withheld - daily puzzles do not pay')
  return false
}

/**
 * How everybody else did at a daily game today.
 *
 * The trivia card has had this since it was built and it is the best thing on
 * the screen: a child who gets one wrong wants to know whether it was hard or
 * whether it was just them. Every other daily had nothing. This reads the same
 * per-student dailyGames store they all already write to, so a game gets
 * comparative results by passing a function that says what counts as a win.
 *
 * This is the one reader that needs every student at once, which is why the
 * roster keeps a copy of the day at all. It keeps TODAY only, so passing a
 * past `dayKey` now reports nothing played rather than a historical figure.
 *
 * @param {string} gameId
 * @param {(state: object) => boolean} [didWin] defaults to the `won` flag
 * @param {string} [dayKey] defaults to today
 */
export function getDailyGameStats(gameId, didWin = (st) => !!st?.won, dayKey = null) {
  const data = loadData()
  const key = dayKey || getTodayTriviaKey()
  let played = 0
  let won = 0
  for (const s of Object.values(data.students || {})) {
    if (s.archived) continue
    const st = s.dailyGames?.[key]?.[gameId]
    if (!st || !st.gameOver) continue
    played++
    if (didWin(st)) won++
  }
  return { played, won, pct: played > 0 ? Math.round((won / played) * 100) : 0 }
}

/**
 * One student's record at a daily game, back through however many days.
 *
 * Walks backwards a day at a time from today rather than reading whatever
 * keys happen to exist, because a gap in the record is the thing that ends a
 * streak and iterating the stored keys would skip straight over it.
 *
 * Today counts towards the streak only once it has been played: a streak
 * should not be reported as broken at breakfast.
 *
 * @param {string} studentId
 * @param {string} gameId
 * @param {(state: object) => boolean} [didWin]
 * @param {number} [days] how far back to look
 */
export function getDailyGameHistory(studentId, gameId, didWin = (st) => !!st?.won, days = 120) {
  const empty = { streak: 0, best: 0, played: 0, wins: 0, winPct: 0, results: [] }
  if (!studentId) return empty
  // The record, not the roster. The roster holds today, so a streak read
  // from it would be at most one day long.
  const stored = allDailyGames(studentId)
  if (!Object.keys(stored).length) return empty

  const results = []
  const d = new Date()
  for (let i = 0; i < days; i++) {
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    const st = stored[key]?.[gameId]
    results.push({ day: key, state: st && st.gameOver ? st : null })
    d.setDate(d.getDate() - 1)
  }

  let streak = 0
  for (let i = 0; i < results.length; i++) {
    const r = results[i]
    if (!r.state) {
      // An unplayed today has not broken anything yet.
      if (i === 0) continue
      break
    }
    if (!didWin(r.state)) break
    streak++
  }

  let best = 0
  let run = 0
  for (const r of results) {
    if (r.state && didWin(r.state)) { run++; if (run > best) best = run }
    else run = 0
  }

  const playedDays = results.filter((r) => r.state)
  const wins = playedDays.filter((r) => didWin(r.state)).length
  return {
    streak,
    best: Math.max(best, streak),
    played: playedDays.length,
    wins,
    winPct: playedDays.length ? Math.round((wins / playedDays.length) * 100) : 0,
    results,
  }
}

/**
 * How many guesses this student has needed, each time they solved the Wordle.
 *
 * Returned as a six-slot array so the bar chart can be drawn straight from it
 * without the caller having to know that six is the limit.
 */
export function getWordleDistribution(studentId) {
  const hist = getDailyGameHistory(studentId, 'wordle')
  const dist = [0, 0, 0, 0, 0, 0]
  for (const r of hist.results) {
    if (!r.state?.won) continue
    const n = (r.state.guesses || []).length
    if (n >= 1 && n <= 6) dist[n - 1]++
  }
  return { ...hist, dist }
}

/**
 * Everybody's score at a daily game today, and where one student sits in it.
 *
 * Separate from getDailyGameStats because a game scored out of points has a
 * different question to answer than a game you either win or lose: not "did
 * you get it" but "was that any good".
 *
 * @param {string} gameId
 * @param {(state: object) => number} scoreOf
 * @param {string} [studentId] whose rank to work out
 */
export function getDailyGameScores(gameId, scoreOf, studentId = null) {
  const data = loadData()
  const key = getTodayTriviaKey()
  const rows = []
  for (const [id, s] of Object.entries(data.students || {})) {
    if (s.archived) continue
    const st = s.dailyGames?.[key]?.[gameId]
    if (!st || !st.gameOver) continue
    rows.push({ id, score: count(scoreOf(st)) })
  }
  rows.sort((a, b) => b.score - a.score)
  const played = rows.length
  const total = rows.reduce((n, r) => n + r.score, 0)
  const mine = studentId ? rows.findIndex((r) => r.id === studentId) : -1
  return {
    played,
    best: played ? rows[0].score : 0,
    average: played ? Math.round(total / played) : 0,
    rank: mine === -1 ? null : mine + 1,
    score: mine === -1 ? null : rows[mine].score,
  }
}

/**
 * Writes down how a student's compulsory revision went today.
 *
 * The score has been on the results card since it was added, but only as
 * React state, which is thrown away the moment the session ends. Nothing
 * anywhere recorded that a child did their five cards, let alone how they
 * went - so the weekly summary for parents had nothing to summarise.
 *
 * Stored in the same per-day shape the daily games use, so the history and
 * streak helpers already work on it without changes.
 *
 * @param {string} studentId
 * @param {number} score how many were returned correctly
 * @param {number} total how many cards were in the deck
 * @param {string[]} [cardIds] which cards, for a teacher looking at a bad week
 */
export function recordDailyRevision(studentId, score, total, cardIds = []) {
  const key = getTodayTriviaKey()
  // Re-running the day must not overwrite a real result with a later, emptier
  // one; the first completed run of the day is the one that counts. Read from
  // both copies, because the roster now holds only today and the history is
  // in the record.
  if (allDailyGames(studentId)[key]?.revision?.gameOver) return
  const run = {
    score: count(score),
    total: count(total),
    cardIds,
    gameOver: true,
    won: count(total) > 0 && count(score) === count(total),
    at: new Date().toISOString(),
  }
  // This used to write straight onto the roster student, which is the one
  // thing that grew appData/core to its index-entry ceiling. It goes through
  // the same path as every other daily now: the history to the student's own
  // record, today alone mirrored to the roster.
  mutateDailyGames(studentId, (days) => {
    days[key] = { ...(days[key] || {}), revision: run }
  })
}

/**
 * A week of revision for one student, for the summary that goes to parents.
 *
 * Returns the days in order, oldest first, with nulls for days not done -
 * a parent wants to see the gaps as much as the scores.
 *
 * @param {string} studentId
 * @param {number} [days]
 */
export function getRevisionWeek(studentId, days = 7) {
  const hist = getDailyGameHistory(studentId, 'revision', (st) => st.total > 0 && st.score === st.total, days)
  const rows = hist.results.slice(0, days).reverse().map((r) => ({
    day: r.day,
    done: !!r.state,
    score: r.state ? count(r.state.score) : null,
    total: r.state ? count(r.state.total) : null,
  }))
  const done = rows.filter((r) => r.done)
  const score = done.reduce((n, r) => n + r.score, 0)
  const outOf = done.reduce((n, r) => n + r.total, 0)
  return {
    rows,
    daysDone: done.length,
    daysMissed: rows.length - done.length,
    score,
    outOf,
    pct: outOf ? Math.round((score / outOf) * 100) : null,
    streak: hist.streak,
  }
}

export function getDailyPuzzles() {
  const data = loadData()
  const today = getTodayTriviaKey()
  if (data.dailyPuzzles && data.dailyPuzzles.date === today) return data.dailyPuzzles
  return null
}

export function setDailyPuzzles(puzzles) {
  const data = loadData()
  data.dailyPuzzles = { ...puzzles, date: getTodayTriviaKey() }
  saveData(data)
}

export function getWordleHistory(studentId) {
  const data = loadData()
  const s = data.students[studentId]
  if (!s?.dailyGames) return { distribution: [0, 0, 0, 0, 0, 0], played: 0, won: 0 }
  const dist = [0, 0, 0, 0, 0, 0]
  let played = 0, won = 0
  for (const dateKey of Object.keys(s.dailyGames)) {
    const ws = s.dailyGames[dateKey]?.wordle
    if (!ws?.gameOver) continue
    played++
    if (ws.won && ws.guesses) {
      won++
      const idx = Math.min(ws.guesses.length, 6) - 1
      dist[idx]++
    }
  }
  return { distribution: dist, played, won }
}

export function recordWordleSolve(studentId) {
  const data = loadData()
  const today = getTodayTriviaKey()
  if (!data.wordleSolvers) data.wordleSolvers = {}
  if (!data.wordleSolvers[today]) data.wordleSolvers[today] = []
  if (!data.wordleSolvers[today].includes(studentId)) {
    data.wordleSolvers[today].push(studentId)
    saveData(data)
  }
  return data.wordleSolvers[today].indexOf(studentId) + 1
}

export function getWordleSolveOrder(studentId) {
  const data = loadData()
  const today = getTodayTriviaKey()
  const solvers = data.wordleSolvers?.[today] || []
  const idx = solvers.indexOf(studentId)
  return idx === -1 ? null : idx + 1
}

export function getWordleSolverCount() {
  const data = loadData()
  const today = getTodayTriviaKey()
  return data.wordleSolvers?.[today]?.length || 0
}

const ELO_TIERS = [
  { name: 'Bronze', min: 0, max: 1199, color: '#cd7f32', icon: '🥉' },
  { name: 'Silver', min: 1200, max: 1399, color: '#c0c0c0', icon: '🥈' },
  { name: 'Gold', min: 1400, max: 1599, color: '#ffd700', icon: '🥇' },
  { name: 'Platinum', min: 1600, max: 1799, color: '#00d4ff', icon: '💎' },
  { name: 'Diamond', min: 1800, max: 9999, color: '#b388ff', icon: '👑' },
]

export function getEloTiers() { return ELO_TIERS }

export function getArenaTier(elo) {
  return ELO_TIERS.find(t => elo >= t.min && elo <= t.max) || ELO_TIERS[0]
}

export function getArenaElo(studentId, arenaId) {
  const data = loadData()
  const s = data.students[studentId]
  if (!s) return { elo: 1000, tier: ELO_TIERS[0] }
  const elo = s.arenaElo?.[arenaId] || 1000
  return { elo, tier: getArenaTier(elo) }
}

export function updateArenaElo(studentId, arenaId, opponentElo, won) {
  const data = loadData()
  const s = data.students[studentId]
  if (!s) return { elo: 1000, change: 0 }
  if (!s.arenaElo) s.arenaElo = {}
  const current = s.arenaElo[arenaId] || 1000
  const K = 32
  const expected = 1 / (1 + Math.pow(10, (opponentElo - current) / 400))
  const score = won ? 1 : 0
  const change = Math.round(K * (score - expected))
  const newElo = Math.max(0, current + change)
  s.arenaElo[arenaId] = newElo
  saveData(data)
  return { elo: newElo, change }
}

export function getArenaGhosts(arenaId) {
  const data = loadData()
  return data.arenaGhosts?.[arenaId] || []
}

export function findGhostByElo(arenaId, targetElo, excludeStudentId) {
  const ghosts = getArenaGhosts(arenaId)
  const candidates = ghosts.filter(g => g.studentId !== excludeStudentId)
  if (candidates.length === 0) return null
  candidates.sort((a, b) => Math.abs(a.elo - targetElo) - Math.abs(b.elo - targetElo))
  const closePool = candidates.filter(g => Math.abs(g.elo - targetElo) <= 300)
  const pool = closePool.length > 0 ? closePool : candidates.slice(0, 5)
  return pool[Math.floor(Math.random() * pool.length)]
}

export function saveArenaGhost(arenaId, ghost) {
  const data = loadData()
  if (!data.arenaGhosts) data.arenaGhosts = {}
  if (!data.arenaGhosts[arenaId]) data.arenaGhosts[arenaId] = []
  const existing = data.arenaGhosts[arenaId]
  const dupeIdx = existing.findIndex(g => g.studentId === ghost.studentId)
  if (dupeIdx !== -1) existing[dupeIdx] = ghost
  else existing.push(ghost)
  saveData(data)
}

export function getArenaHistory(studentId, arenaId) {
  const data = loadData()
  const s = data.students[studentId]
  if (!s?.arenaHistory) return []
  return (s.arenaHistory[arenaId] || []).slice(-20)
}

export function saveArenaMatch(studentId, arenaId, match) {
  const data = loadData()
  const s = data.students[studentId]
  if (!s) return
  if (!s.arenaHistory) s.arenaHistory = {}
  if (!s.arenaHistory[arenaId]) s.arenaHistory[arenaId] = []
  s.arenaHistory[arenaId].push(match)
  saveData(data)
}

/**
 * Who is holding what, across the school.
 *
 * Two currencies, so two orders rather than a single rank: coins say who has
 * done the work, tokens say who has earned their play. Both are read from the
 * same place the student's own balance is read from, so what a child sees
 * against their name here is the number they see in the header.
 *
 * Archived students are left out - a leaderboard is a list of who is here -
 * and so is anyone holding nothing at all, which keeps a new child off the
 * bottom of a list they have not had a chance to climb.
 *
 * @param {string} [orgId] limits it to one school
 * @returns {{coins: object[], tokens: object[]}} each sorted, richest first
 */
export function getBalanceLeaderboard(orgId) {
  const data = loadData()
  const points = {}
  for (const row of data.scores || []) {
    points[row.studentId] = count(points[row.studentId]) + count(row.value)
  }
  const rows = []
  for (const [id, s] of Object.entries(data.students || {})) {
    if (s.archived) continue
    if (orgId && s.orgId !== orgId) continue
    const coins = coinBalance(s, points[id])
    const tokens = count(s.tokens)
    if (coins <= 0 && tokens <= 0) continue
    rows.push({ id, name: s.name || 'A student', avatar: s.avatar || null, coins, tokens })
  }
  return {
    coins: [...rows].sort((a, b) => b.coins - a.coins),
    tokens: [...rows].sort((a, b) => b.tokens - a.tokens),
  }
}

export function getArenaLeaderboard(arenaId) {
  const data = loadData()
  const entries = []
  for (const [id, s] of Object.entries(data.students)) {
    const elo = s.arenaElo?.[arenaId] || 1000
    const matches = s.arenaHistory?.[arenaId] || []
    const wins = matches.filter(m => m.result === 'win').length
    const losses = matches.filter(m => m.result === 'loss').length
    if (matches.length > 0) {
      entries.push({ id, name: s.name, avatar: s.avatar, elo, wins, losses, played: matches.length })
    }
  }
  return entries.sort((a, b) => b.elo - a.elo)
}

// ========== WRITING MARKS ==========

export const WRITING_RUBRIC = [
  { key: 'content', name: 'Content and Ideas', criteria: ['Focuses on the main topic or storyline', 'Includes relevant details and examples', 'Shows original thinking and creativity'] },
  { key: 'structure', name: 'Structure and Organization', criteria: ['Uses clear paragraphs with a beginning, middle, and end', 'Follows the correct text structure (like a story arc or report format)', 'Uses transition words to connect ideas smoothly'] },
  { key: 'vocabulary', name: 'Vocabulary and Word Choice', criteria: ['Uses varied and precise words', 'Includes interesting verbs, adjectives, and nouns', 'Avoids repeating the same words too often'] },
  { key: 'fluency', name: 'Sentence Structure and Fluency', criteria: ['Mixes simple, compound, and complex sentences', 'Writes sentences that flow well when read aloud', 'Avoids run-on or confusing sentences'] },
  { key: 'mechanics', name: 'Spelling, Punctuation, and Grammar', criteria: ['Spells common and grade-level words correctly', 'Uses capital letters and full stops accurately', 'Applies commas, quotation marks, and apostrophes correctly'] },
]

/** What each of the five rubric scores is called. */
export const WRITING_SCORE_LABELS = [
  '', 'Beginning', 'Developing', 'Competent', 'Proficient', 'Advanced',
]

/**
 * The score colours, in two sets, and why there have to be two.
 *
 * FILL is the app's palette: bright, made for a dark screen, and right for a
 * bar or a badge where the colour is a block with something dark on top of it.
 *
 * INK is the same five steps dark enough to be read as text. The writing
 * review is a paper surface - cream and white cards - and the bright set was
 * being used for the score text on it, where it could not be read at all.
 * Measured on white: Developing 2.3:1, Proficient 2.4:1, and Advanced, the
 * score a child most wants to see, 1.5:1. Against the 4.5:1 that ordinary
 * text needs, "Advanced" was very nearly invisible, and the better the mark
 * the less of it could be read. The INK set runs 5.1:1 to 6.5:1 on white and
 * no worse than 4.8:1 on the cream.
 *
 * Both live here rather than in each screen because there were three copies of
 * the bright one - this file's consumers had drifted into keeping their own -
 * and a palette kept in three places is how one of them stays wrong.
 */
export const WRITING_SCORE_FILL = [
  '', '#ff1744', '#ff9100', '#ffab00', '#66bb6a', '#00e5ff',
]
export const WRITING_SCORE_INK = [
  '', '#c62828', '#b03d00', '#8a6100', '#2e7d32', '#00696f',
]

/**
 * The writing waiting on one paper.
 *
 * @param {string} quizSetId the paper
 * @param {string} orgId the organisation
 * @param {object} [opts]
 * @param {string[]|null} [opts.groupIds] the groups the reader holds. Given,
 *   only their students' writing comes back; omitted, the whole organisation's
 *   does, which is what an administrator wants and what a teacher must not
 *   have. The filter is here rather than left to whichever students happen to
 *   be loaded: collectStudentArray falls back to the top-level arrays for any
 *   student it has no cache for, so "we only preloaded her groups" was never
 *   the guarantee it looked like.
 * @returns {Array<object>} newest first
 */
export function getWritingSubmissions(quizSetId, orgId, opts = {}) {
  const data = loadData()
  const set = data.importedQuizSets.find(s => s.id === quizSetId)
  if (!set) return []
  const scope = teacherScope(data.classGroups || [], opts.groupIds)
  const writingIndices = set.questions.map((q, i) => isWritingType(q.type) ? i : -1).filter(i => i >= 0)
  if (writingIndices.length === 0) return []
  const attempts = collectStudentArray('homeworkAttempts').filter(a => a.quizSetId === quizSetId && (!orgId || !a.orgId || a.orgId === orgId))
  const redos = collectStudentArray('homeworkRedos').filter(a => a.quizSetId === quizSetId && (!orgId || !a.orgId || a.orgId === orgId))
  const allAttempts = [...attempts, ...redos]
  const submissions = []
  for (const att of allAttempts) {
    if (!studentInScope(scope, att.studentId)) continue
    const student = data.students[att.studentId]
    if (!student) continue
    for (const qi of writingIndices) {
      const answer = att.answers?.[qi]
      if (typeof answer === 'string' && answer.trim().length > 0) {
        const mark = data.writingMarks.find(m => m.attemptId === att.id && m.questionIndex === qi)
        submissions.push({
          attemptId: att.id,
          questionIndex: qi,
          studentId: att.studentId,
          studentName: fullName(student),
          studentAvatar: student.avatar,
          question: set.questions[qi],
          answer,
          date: att.date,
          mark: mark || null,
        })
      }
    }
  }
  return submissions.sort((a, b) => new Date(b.date) - new Date(a.date))
}

/**
 * The short written answers on one paper that a teacher still has to mark.
 *
 * Mirrors getWritingSubmissions, including its scoping rule: given the groups
 * a teacher holds, only their own students' work comes back. That filter is
 * not optional and is not left to whichever students happen to be loaded -
 * collectStudentArray falls back to the top-level arrays for any student it
 * has no cache for, so "we only preloaded her groups" was never the guarantee
 * it looked like.
 *
 * @param {string} quizSetId
 * @param {string} orgId
 * @param {object} [opts] groupIds, and `pendingOnly` to list only what is
 *   waiting rather than everything that has ever been marked
 * @returns {Array<object>} newest first
 */
export function getShortAnswerSubmissions(quizSetId, orgId, opts = {}) {
  const data = loadData()
  const set = data.importedQuizSets.find((s) => s.id === quizSetId)
  if (!set) return []
  const scope = teacherScope(data.classGroups || [], opts.groupIds)
  const indices = set.questions
    .map((q, i) => (SA.isShortAnswer(q.type) ? i : -1))
    .filter((i) => i >= 0)
  if (!indices.length) return []

  const inSet = (a) => a.quizSetId === quizSetId && (!orgId || !a.orgId || a.orgId === orgId)
  const all = [
    ...collectStudentArray('homeworkAttempts').filter(inSet),
    ...collectStudentArray('homeworkRedos').filter(inSet),
  ]

  const out = []
  for (const att of all) {
    if (!studentInScope(scope, att.studentId)) continue
    const student = data.students[att.studentId]
    if (!student) continue
    for (const qi of indices) {
      const answer = att.answers?.[qi]
      // Nothing written is nothing to mark. These papers often offer a choice
      // of questions and expect one answer.
      if (!SA.hasWriting(answer)) continue
      const mark = getShortAnswerMark(att.id, qi)
      const status = SA.statusOf(set.questions[qi], answer, mark)
      if (opts.pendingOnly && status.state !== 'queued') continue
      out.push({
        attemptId: att.id,
        questionIndex: qi,
        studentId: att.studentId,
        studentName: fullName(student),
        studentAvatar: student.avatar,
        question: set.questions[qi],
        quizSetId,
        answer: String(answer?.text || ''),
        // What the model made of it, kept visible beside the teacher's own
        // view rather than replaced by it.
        aiScore: Number.isFinite(Number(answer?.score)) ? Number(answer.score) : null,
        aiComment: String(answer?.comment || ''),
        modelByAi: answer?.modelBy === 'ai',
        marks: status.marks,
        status: status.state,
        markedBy: status.by,
        score: status.score,
        comment: status.comment,
        mark: mark || null,
        date: att.date,
      })
    }
  }
  return out.sort((a, b) => new Date(b.date) - new Date(a.date))
}

/**
 * Papers with short answers a teacher could mark, newest submission first.
 *
 * Mirrors getQuizSetsWithWriting. `pendingCount` is what the badge shows, and
 * it is counted rather than stored: a count on the attempt would be a second
 * record of the same fact, and the first one to fail to save would be the one
 * everybody reads.
 */
export function getQuizSetsWithShortAnswers(orgId, opts = {}) {
  const data = loadData()
  const scope = teacherScope(data.classGroups || [], opts.groupIds)
  return (data.importedQuizSets || []).filter((s) => {
    if (orgId && s.orgId && s.orgId !== orgId) return false
    return (s.questions || []).some((q) => SA.isShortAnswer(q.type))
  }).map((s) => {
    const loc = findQuizSetLocation(s.id)
    const course = loc ? (data.courses || []).find((c) => c.id === loc.courseId) : null
    const cls = course ? (data.classes || {})[course.classId] : null
    const mod = course && loc ? (course.modules || []).find((m) => m.id === loc.moduleId) : null
    if (!classInScope(scope, course?.classId)) return null
    const subs = getShortAnswerSubmissions(s.id, orgId, opts)
    if (scope && subs.length === 0) return null
    return {
      id: s.id,
      title: s.friendlyTitle || s.rawTitle || s.name || 'Untitled quiz',
      courseName: course?.name || '',
      className: cls?.name || '',
      moduleName: mod?.name || '',
      submissionCount: subs.length,
      pendingCount: subs.filter((x) => x.status === 'queued').length,
      aiModelCount: subs.filter((x) => x.modelByAi).length,
      courseId: course?.id || null,
      lastSubmittedAt: subs[0]?.date || null,
    }
  }).filter(Boolean).sort((a, b) => {
    if (a.pendingCount !== b.pendingCount) return b.pendingCount - a.pendingCount
    if (a.lastSubmittedAt && b.lastSubmittedAt) return new Date(b.lastSubmittedAt) - new Date(a.lastSubmittedAt)
    if (a.lastSubmittedAt) return -1
    if (b.lastSubmittedAt) return 1
    return a.title.localeCompare(b.title)
  })
}

/** How many short answers are waiting on a teacher across everything. */
export function pendingShortAnswerCount(orgId, opts = {}) {
  return getQuizSetsWithShortAnswers(orgId, opts)
    .reduce((n, s) => n + s.pendingCount, 0)
}

/**
 * A sample of pieces already marked for the same question, to mark the next one
 * against.
 *
 * A score only means something next to the others. Marking one piece at a time
 * with nothing to compare drifts: the same writing scores a 3 on Monday and a 4
 * on Friday. So a handful of marked pieces come back as anchors, chosen to
 * spread across the range of scores rather than taken in order - the top, the
 * bottom and the middle teach the standard faster than five near-identical
 * fours - and shuffled within that so the same few are not always the ones.
 *
 * @param {string} quizSetId the paper
 * @param {number} questionIndex which writing question on it
 * @param {object} [opts] excludeAttemptId, limit (default 5)
 * @returns {Array<{studentText: string, totalScore: number, categories: object[]}>}
 */
export function getWritingExemplars(quizSetId, questionIndex, opts = {}) {
  const { excludeAttemptId = null, limit = 5 } = opts
  const data = loadData()
  const marks = (data.writingMarks || []).filter((m) =>
    m.quizSetId === quizSetId
    && m.questionIndex === questionIndex
    && m.attemptId !== excludeAttemptId
    && Number(m.totalScore) > 0)
  if (!marks.length) return []

  const attempts = [
    ...collectStudentArray('homeworkAttempts'),
    ...collectStudentArray('homeworkRedos'),
  ]
  const byId = new Map(attempts.map((a) => [a.id, a]))

  const withText = []
  for (const mark of marks) {
    const answer = byId.get(mark.attemptId)?.answers?.[questionIndex]
    if (typeof answer !== 'string' || !answer.trim()) continue
    withText.push({
      attemptId: mark.attemptId,
      studentId: mark.studentId,
      studentText: answer,
      totalScore: Number(mark.totalScore) || 0,
      categories: mark.categories || [],
      date: mark.date || '',
    })
  }
  if (withText.length <= limit) return shuffle(withText)

  // Bucket by total mark, then take one at random from each bucket in turn, so
  // the sample reaches across the range however many have been marked.
  const buckets = new Map()
  for (const item of withText) {
    const band = Math.min(4, Math.floor(((item.totalScore - 1) / 25) * 5))
    if (!buckets.has(band)) buckets.set(band, [])
    buckets.get(band).push(item)
  }
  const bands = [...buckets.keys()].sort((a, b) => b - a)
  for (const band of bands) buckets.set(band, shuffle(buckets.get(band)))
  const picked = []
  let round = 0
  while (picked.length < limit) {
    let took = false
    for (const band of bands) {
      const list = buckets.get(band)
      if (list.length > round) { picked.push(list[round]); took = true }
      if (picked.length >= limit) break
    }
    if (!took) break
    round += 1
  }
  return picked
}

function shuffle(list) {
  const out = [...list]
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  return out
}

export function getWritingMark(attemptId, questionIndex) {
  const data = loadData()
  return data.writingMarks.find(m => m.attemptId === attemptId && m.questionIndex === questionIndex) || null
}

export function saveWritingMark({ attemptId, questionIndex, studentId, quizSetId, teacherId, orgId, categories, annotations, overallComment }) {
  const data = loadData()
  const totalScore = categories.reduce((sum, c) => sum + (c.score || 0), 0)
  const existing = data.writingMarks.findIndex(m => m.attemptId === attemptId && m.questionIndex === questionIndex)
  const mark = {
    id: existing >= 0 ? data.writingMarks[existing].id : 'wm-' + generateId(6),
    attemptId, questionIndex, studentId, quizSetId, teacherId, orgId,
    categories,
    totalScore,
    annotations: annotations || [],
    overallComment: overallComment || '',
    date: new Date().toISOString(),
  }
  if (existing >= 0) {
    data.writingMarks[existing] = mark
  } else {
    data.writingMarks.push(mark)
  }
  saveData(data)
  // The mark is part of the student's score, not a note beside it.
  applyWritingMarkToAttempt(attemptId, studentId)
  return mark
}

/**
 * Rescores a paper that was marked earlier, for when marking a new piece shows
 * an older one is out of line with the standard.
 *
 * Only the scores and the reason move; the teacher's own comments and
 * annotations on that piece are left exactly as they were written.
 * @returns {boolean} whether a mark was found to adjust
 */
export function adjustWritingMark(attemptId, questionIndex, categoryScores, reason, teacherId) {
  const data = loadData()
  const idx = (data.writingMarks || []).findIndex(
    (m) => m.attemptId === attemptId && m.questionIndex === questionIndex)
  if (idx < 0) return false
  const mark = data.writingMarks[idx]
  const before = mark.totalScore
  const categories = (mark.categories || []).map((c) => {
    const next = categoryScores.find((s) => s.key === c.key)
    return next && next.score > 0 ? { ...c, score: next.score } : c
  })
  const totalScore = categories.reduce((sum, c) => sum + (c.score || 0), 0)
  data.writingMarks[idx] = {
    ...mark,
    categories,
    totalScore,
    adjustments: [
      ...(mark.adjustments || []),
      { from: before, to: totalScore, reason: reason || '', teacherId, date: new Date().toISOString() },
    ],
  }
  saveData(data)
  applyWritingMarkToAttempt(attemptId, mark.studentId)
  return true
}

/**
 * A student's second go at a piece of writing, kept beside the first.
 *
 * The teacher's mark on the original stands: it is the mark for the work that
 * was handed in. This is practice - the student reads the feedback, writes the
 * piece again, and finds out whether it actually got better - so it lives in
 * the student's own document and never touches the recorded score.
 */
export function saveWritingRewrite({ attemptId, questionIndex, studentId, quizSetId, text, mark }) {
  if (!attemptId || !studentId) return null
  const entry = {
    attemptId,
    questionIndex,
    studentId: String(studentId),
    quizSetId,
    text: text || '',
    categories: mark?.categories || [],
    totalScore: (mark?.categories || []).reduce((sum, c) => sum + (c.score || 0), 0),
    overallComment: mark?.overallComment || '',
    improvement: mark?.improvement || '',
    improved: mark?.improved || [],
    stillToWork: mark?.stillToWork || [],
    date: new Date().toISOString(),
  }
  mutateStudentArray(studentId, 'writingRewrites', (arr) => {
    const idx = arr.findIndex((r) => r.attemptId === attemptId && r.questionIndex === questionIndex)
    if (idx >= 0) arr[idx] = entry
    else arr.push(entry)
  })
  return entry
}

export function getWritingRewrite(attemptId, questionIndex, studentId) {
  return getStudentArray(studentId, 'writingRewrites')
    .find((r) => r.attemptId === attemptId && r.questionIndex === questionIndex) || null
}

export function deleteWritingMark(attemptId, questionIndex, studentId) {
  const data = loadData()
  data.writingMarks = data.writingMarks.filter(m => !(m.attemptId === attemptId && m.questionIndex === questionIndex))
  saveData(data)
  if (studentId) applyWritingMarkToAttempt(attemptId, studentId)
}

export function getStudentWritingMarks(studentId) {
  const data = loadData()
  return data.writingMarks.filter(m => m.studentId === studentId)
}

/**
 * Quizzes with writing in them, newest response first: a teacher marking work
 * wants what has just come in, not an alphabet of papers nobody has sat.
 * Papers with nothing submitted sort last, by name.
 */
/**
 * The papers with writing on them, with how much is waiting on each.
 *
 * @param {string} orgId the organisation
 * @param {object} [opts]
 * @param {string[]|null} [opts.groupIds] the groups the reader holds. Given,
 *   the list narrows to papers set in the classes those groups sit in, counted
 *   over those groups' students only, and papers nobody of theirs has
 *   submitted drop out: this screen is reached by a button called "Writing to
 *   mark", and a paper with nothing of theirs on it is not that. Omitted, the
 *   whole organisation comes back.
 */
export function getQuizSetsWithWriting(orgId, opts = {}) {
  const data = loadData()
  const scope = teacherScope(data.classGroups || [], opts.groupIds)
  return data.importedQuizSets.filter(s => {
    if (orgId && s.orgId && s.orgId !== orgId) return false
    return s.questions.some(q => isWritingType(q.type))
  }).map(s => {
    const writingCount = s.questions.filter(q => isWritingType(q.type)).length
    const loc = findQuizSetLocation(s.id)
    const course = loc ? (data.courses || []).find((c) => c.id === loc.courseId) : null
    const cls = course ? (data.classes || {})[course.classId] : null
    const mod = course && loc ? (course.modules || []).find((m) => m.id === loc.moduleId) : null
    if (!classInScope(scope, course?.classId)) return null
    const submissions = getWritingSubmissions(s.id, orgId, opts)
    if (scope && submissions.length === 0) return null
    const marked = submissions.filter(sub => sub.mark).length
    return {
      id: s.id,
      title: s.friendlyTitle || s.rawTitle || s.name || 'Untitled quiz',
      courseName: course?.name || '',
      className: cls?.name || '',
      moduleName: mod?.name || '',
      writingCount,
      submissionCount: submissions.length,
      markedCount: marked,
      courseId: course?.id || null,
      // getWritingSubmissions already returns newest first.
      lastSubmittedAt: submissions[0]?.date || null,
    }
  }).filter(Boolean).sort((a, b) => {
    if (a.lastSubmittedAt && b.lastSubmittedAt) return new Date(b.lastSubmittedAt) - new Date(a.lastSubmittedAt)
    if (a.lastSubmittedAt) return -1
    if (b.lastSubmittedAt) return 1
    return a.title.localeCompare(b.title)
  })
}

// ========== QUESTION & EXPLANATION REPORTS ==========

// --- Student error reports ---
// Written to the reporting student's own document. Teachers read them across
// the students they have preloaded (preloadAllStudents) and resolve them there.
// extra: { questionId, source: 'quiz'|'review'|'dojo'|'revision', option }

function questionIdAt(quizSetId, questionIndex) {
  const set = (loadData().importedQuizSets || []).find((s) => s.id === quizSetId)
  return set?.questions?.[questionIndex]?.id || null
}

export function reportQuestionError(quizSetId, questionIndex, studentId, errorType, details, extra = {}) {
  const id = 'qr-' + generateId(6)
  const report = {
    id, quizSetId, questionIndex, studentId, errorType, details: details || '',
    questionId: extra.questionId || questionIdAt(quizSetId, questionIndex),
    source: extra.source || null, option: extra.option ?? null,
    date: new Date().toISOString(), resolved: false,
  }
  mutateStudentArray(studentId, 'questionReports', (arr) => arr.push(report))
  return id
}

function reportsFor(key, orgId) {
  const data = loadData()
  return collectStudentArray(key)
    .filter((r) => r && (!orgId || !data.students[r.studentId]?.orgId || data.students[r.studentId].orgId === orgId))
    .sort((a, b) => new Date(b.date) - new Date(a.date))
}

function resolveReport(key, reportId, studentId) {
  const apply = (arr) => {
    const r = arr.find((x) => x.id === reportId)
    if (r) { r.resolved = true; r.resolvedAt = new Date().toISOString() }
  }
  if (studentId) { mutateStudentArray(studentId, key, apply); return }
  const data = loadData()
  apply(data[key] || [])
  saveData(data)
}

export function getQuestionReports(orgId) {
  return reportsFor('questionReports', orgId)
}

export function resolveQuestionReport(reportId, studentId) {
  resolveReport('questionReports', reportId, studentId)
}

export function reportExplanation(quizSetId, questionIndex, studentId, reason, details, extra = {}) {
  const id = 'er-' + generateId(6)
  const report = {
    id, quizSetId, questionIndex, studentId, reason, details: details || '',
    questionId: extra.questionId || questionIdAt(quizSetId, questionIndex),
    source: extra.source || null, option: extra.option ?? null,
    date: new Date().toISOString(), resolved: false,
  }
  mutateStudentArray(studentId, 'explanationReports', (arr) => arr.push(report))
  return id
}

export function getExplanationReports(orgId) {
  return reportsFor('explanationReports', orgId)
}

export function resolveExplanationReport(reportId, studentId) {
  resolveReport('explanationReports', reportId, studentId)
}

/** Question and explanation reports in one list, newest first, for teacher views. */
export function getAllStudentReports(orgId) {
  return [
    ...getQuestionReports(orgId).map((r) => ({ ...r, kind: 'question' })),
    ...getExplanationReports(orgId).map((r) => ({ ...r, kind: 'explanation', errorType: r.reason })),
  ].sort((a, b) => new Date(b.date) - new Date(a.date))
}

// ===== Vocabulary Bank =====
//
// A word is learned once it has been answered correctly five times in the
// flashcard trainer. Until then it is unlearned, and it is the unlearned words
// the trainer draws its questions from.
export const VOCAB_PASSES_TO_LEARN = 5

/** How many correct answers a word has to its name. */
export function vocabPasses(word) {
  return Math.max(0, Number(word?.passes ?? word?.familiarity ?? 0))
}

export function vocabIsLearned(word) {
  return vocabPasses(word) >= VOCAB_PASSES_TO_LEARN
}

/**
 * How a word has gone over its whole life in the trainer, across however many
 * times it has been learned and put back. Null until it has been asked once.
 * @returns {{asked: number, right: number, percent: number}|null}
 */
export function vocabAccuracy(word) {
  const asked = Number(word?.asked || 0)
  if (!asked) return null
  const right = Number(word?.right || 0)
  return { asked, right, percent: Math.round((right / asked) * 100) }
}

/** Newest first: a bank is read like a notebook, from the last word added. */
export function getVocabBank(studentId, includeArchived = false) {
  const all = getStudentArray(studentId, 'vocabBank')
  const filtered = includeArchived ? all : all.filter(w => !w.archived)
  return [...filtered].sort((a, b) => String(b.dateAdded || '').localeCompare(String(a.dateAdded || '')))
}

export function addToVocabBank(studentId, word, context, source, definition) {
  const lower = word.toLowerCase().trim()
  const existing = getStudentArray(studentId, 'vocabBank').find(v => v.word.toLowerCase() === lower)
  if (existing) return existing.id
  const id = 'vb_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8)
  mutateStudentArray(studentId, 'vocabBank', (arr) => arr.push({ id, studentId, word: word.trim(), definition: definition || '', context: context || '', source: source || '', dateAdded: new Date().toISOString(), familiarity: 0 }))

  return id
}

export function removeFromVocabBank(studentId, wordId) {
  mutateStudentArray(studentId, 'vocabBank', (arr) => {
    const filtered = arr.filter(v => v.id !== wordId)
    arr.length = 0
    arr.push(...filtered)
  })

}

/**
 * Changes one word in a student's bank.
 *
 * The student id has to be given. This used to look the word up in the shared
 * array, which has been empty since words moved into each student's own
 * document — so every edit, every definition and every archive quietly did
 * nothing.
 */
export function updateVocabWord(studentId, wordId, updates) {
  if (!studentId || !wordId) return
  mutateStudentArray(studentId, 'vocabBank', (arr) => {
    const idx = arr.findIndex(v => v.id === wordId)
    if (idx >= 0) Object.assign(arr[idx], updates)
  })
}

/**
 * Records one answer in the trainer. Five correct answers and the word is
 * learned; a wrong one costs a pass, so a word cannot be learned by guessing
 * through a deck twice.
 * @returns {{passes: number, justLearned: boolean}}
 */
export function recordVocabAnswer(studentId, wordId, correct) {
  let passes = 0
  let justLearned = false
  mutateStudentArray(studentId, 'vocabBank', (arr) => {
    const word = arr.find(v => v.id === wordId)
    if (!word) return
    const before = vocabPasses(word)
    passes = correct
      ? Math.min(before + 1, VOCAB_PASSES_TO_LEARN)
      : Math.max(before - 1, 0)
    word.passes = passes
    word.familiarity = passes          // kept for anything still reading the old name
    // The lifetime record, which survives a word being learned and put back:
    // what a student keeps missing is worth knowing long after they pass it.
    word.asked = Number(word.asked || 0) + 1
    word.right = Number(word.right || 0) + (correct ? 1 : 0)
    word.lastPractised = new Date().toISOString()
    if (correct && passes >= VOCAB_PASSES_TO_LEARN && before < VOCAB_PASSES_TO_LEARN) {
      word.learnedAt = word.lastPractised
      justLearned = true
    }
    if (passes < VOCAB_PASSES_TO_LEARN) word.learnedAt = null
  })
  return { passes, justLearned }
}

/** Puts a learned word back in the deck, at nothing learned. */
export function relearnVocabWord(studentId, wordId) {
  updateVocabWord(studentId, wordId, { passes: 0, familiarity: 0, learnedAt: null })
}

/**
 * A round of the trainer: up to ten unlearned words, newest first, each asked
 * once. A word needs a definition to be asked about, and the wrong answers are
 * other words from the same bank, which is what makes the choice worth making.
 * @returns {Array<{wordId, word, ask, prompt, options: string[], correctIndex}>}
 */
/** The word taken out of a sentence, so a hint cannot hand over the answer. */
export function blankWordIn(sentence, word) {
  if (!sentence || !word) return sentence || ''
  const safe = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // Also catches the word's endings: "deteriorated" must go the same way.
  return String(sentence).replace(new RegExp(`\\b${safe}\\w*`, 'ig'), '______')
}

export function buildVocabQuiz(studentId, size = 10) {
  const bank = getVocabBank(studentId)
  const pool = bank.filter((w) => !vocabIsLearned(w) && String(w.definition || '').trim())
  if (pool.length === 0) return []

  const words = pool.slice(0, size)
  const everyWord = bank.map((w) => w.word)

  return words.map((w) => {
    const context = String(w.context || '')
    const canBlank = context && new RegExp(`\\b${w.word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(context)
    // Alternate between the meaning and the sentence it was met in, so a word is
    // recognised rather than a shape on a card remembered.
    const ask = canBlank && Math.random() < 0.5 ? 'context' : 'definition'

    const distractors = everyWord
      .filter((x) => x.toLowerCase() !== w.word.toLowerCase())
      .sort(() => Math.random() - 0.5)
      .slice(0, 3)
    const options = [w.word, ...distractors].sort(() => Math.random() - 0.5)

    return {
      wordId: w.id,
      word: w.word,
      ask,
      prompt: ask === 'context' ? blankWordIn(context, w.word) : w.definition,
      // The two written sentences, offered one at a time while answering: the
      // first says little, the second says enough. Both have the word taken out,
      // or a hint would simply hand over the answer.
      hints: [w.sentenceLow, w.sentenceHigh]
        .filter((s) => String(s || '').trim())
        .map((s) => blankWordIn(s, w.word)),
      options,
      correctIndex: options.findIndex((o) => o === w.word),
    }
  })
}

export function getVocabBankStats(studentId) {
  const all = getStudentArray(studentId, 'vocabBank')
  const active = all.filter(w => !w.archived)
  const now = new Date()
  const weekAgo = new Date(now - 7 * 24 * 60 * 60 * 1000)
  return {
    total: active.length,
    archived: all.filter(w => w.archived).length,
    thisWeek: active.filter(v => new Date(v.dateAdded) >= weekAgo).length,
    learned: active.filter(vocabIsLearned).length,
    unlearned: active.filter((v) => !vocabIsLearned(v)).length,
    // Words that cannot be practised until someone writes down what they mean.
    needDefinition: active.filter((v) => !vocabIsLearned(v) && !String(v.definition || '').trim()).length,
  }
}

export function archiveVocabWord(studentId, wordId) {
  updateVocabWord(studentId, wordId, { archived: true })
}

// ===== SMS Notifications =====
/**
 * Parent contact details are stored in studentContacts (teachers only), never
 * on the shared student record that every signed-in user can read.
 */
export function updateStudentContact(studentId, { parentPhone, parentEmail }) {
  const fields = {}
  if (parentPhone !== undefined) fields.parentPhone = parentPhone
  if (parentEmail !== undefined) fields.parentEmail = parentEmail
  return saveContact(studentId, fields)
}

export function getOverdueStudents(orgId) {
  const data = loadData()
  const results = []
  for (const [id, s] of Object.entries(data.students || {})) {
    if (!s.classId) continue
    const cls = data.classes?.[s.classId]
    if (cls?.orgId !== orgId) continue
    const { pending, overdue } = getPendingHomeworkCount(id)
    if (overdue > 0) {
      const contact = getContact(id)
      results.push({ studentId: id, name: fullName(s), parentPhone: contact.parentPhone, parentEmail: contact.parentEmail, overdue, pending })
    }
  }
  return results.sort((a, b) => b.overdue - a.overdue)
}

export function logSms(entry) {
  const data = loadData()
  // The log sits in shared data, so keep only enough of the number to tell
  // entries apart - the full number stays in studentContacts.
  const digits = String(entry.phone || '').replace(/[^\d]/g, '')
  const phone = digits ? `••••${digits.slice(-3)}` : ''
  data.smsLog.push({ ...entry, phone, id: 'sms_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8), sentAt: new Date().toISOString() })
  saveData(data)

}

export function getSmsLog(orgId) {
  const data = loadData()
  return data.smsLog.filter(l => l.orgId === orgId).sort((a, b) => new Date(b.sentAt) - new Date(a.sentAt))
}

export function setNotificationPrefs(orgId, prefs) {
  const data = loadData()
  data.notificationPrefs[orgId] = { ...(data.notificationPrefs[orgId] || {}), ...prefs }
  saveData(data)

}

export function getNotificationPrefs(orgId) {
  const data = loadData()
  return data.notificationPrefs[orgId] || { smsEnabled: false, overdueReminderDays: 3 }
}

/**
 * Loads every student document for a class so the cross-student teacher views
 * can read per-student data synchronously. Call on entering a class view.
 * @returns {Promise<{loaded:number, missing:number}>}
 */
/** Every student in these teaching groups, for the screens that span them. */
export async function preloadGroupStudents(groupIds) {
  const data = loadData()
  const wanted = new Set(groupIds || [])
  const ids = new Set()
  for (const group of data.classGroups || []) {
    if (!wanted.has(group.id)) continue
    for (const sid of group.studentIds || []) ids.add(sid)
  }
  return preloadStudents([...ids])
}

export async function preloadClassStudents(classId, groupId = null) {
  const data = loadData()
  const cls = data.classes[classId]
  if (!cls) return { loaded: 0, missing: 0 }
  // A group's teacher may read that group's students and no others, so asking
  // for the rest of the class would be refused - noisily, and for nothing.
  const group = groupId ? (data.classGroups || []).find((g) => g.id === groupId) : null
  return preloadStudents(group ? (group.studentIds || []) : (cls.studentIds || []))
}

/** Preloads every student in the org - used by org-wide teacher views. */
export async function preloadAllStudents() {
  const data = loadData()
  return preloadStudents(Object.keys(data.students || {}))
}

export function getClassDashboardData(classId, groupId = null) {
  const data = loadData()
  const cls = data.classes[classId]
  if (!cls) return null
  // Narrowed to one teaching group when a teacher opened it that way.
  const group = groupId ? (data.classGroups || []).find((g) => g.id === groupId) : null
  const roll = group ? (group.studentIds || []) : (cls.studentIds || [])
  const classCourses = (data.courses || []).filter(c => c.classId === classId)
  const papersOf = (course) => (course.modules || []).flatMap((m) => m.quizSetIds || [])

  // A course can be limited to named students. Counting the whole class's
  // papers against a group that was never given half of them made "completed
  // 6/16" and the average completion beside it simply wrong - so the papers
  // shown are those of courses at least one of these students is on.
  const rollSet = new Set(roll.map(String))
  const coursesForRoll = classCourses.filter((c) => !Array.isArray(c.studentIds)
    || (c.studentIds || []).some((id) => rollSet.has(String(id))))
  const allQuizSetIds = [...new Set(coursesForRoll.flatMap(papersOf))]

  const allHwAttempts = collectStudentArray('homeworkAttempts')
  const allHwRedos = collectStudentArray('homeworkRedos')
  const studentRows = roll.map(sid => {
    const student = data.students[sid]
    if (!student || student.archived) return null
    const attempts = allHwAttempts.filter(a => a.studentId === sid && allQuizSetIds.includes(a.quizSetId))
    const redos = allHwRedos.filter(a => a.studentId === sid && allQuizSetIds.includes(a.quizSetId))
    const allAttempts = [...attempts, ...redos]
    const sat = new Set(allAttempts.map(a => a.quizSetId))
    // Their own denominator: the papers of the courses this student is on, plus
    // anything they sat anyway, so a paper they have done can never be missing
    // from the figure it is counted in.
    const theirs = new Set(classCourses
      .filter((c) => courseIncludesStudent(c, sid))
      .flatMap(papersOf))
    for (const id of sat) theirs.add(id)
    const totalScore = allAttempts.reduce((s, a) => s + a.score, 0)
    const totalMarks = allAttempts.reduce((s, a) => s + a.total, 0)
    const avgPct = totalMarks > 0 ? Math.round((totalScore / totalMarks) * 100) : 0
    return { id: sid, name: fullName(student), yearGroup: student.yearGroup || cls.yearGroup || '', school: student.school || '', completed: sat.size, total: theirs.size, avgPct, totalScore, totalMarks }
  }).filter(Boolean)
  return {
    cls: { id: classId, ...cls, ...(group ? { name: `${group.name} · ${cls.name}` } : {}) },
    courses: coursesForRoll,
    quizSetIds: allQuizSetIds,
    students: studentRows,
    studentIds: roll,
    group: group ? { id: group.id, name: group.name } : null,
    totalQuizzes: allQuizSetIds.length,
  }
}

export function getQuizResultsGrid(quizSetId) {
  const data = loadData()
  const qs = (data.importedQuizSets || []).find(s => s.id === quizSetId)
  if (!qs) return null
  const attempts = collectStudentArray('homeworkAttempts').filter(a => a.quizSetId === quizSetId)
  const redos = collectStudentArray('homeworkRedos').filter(a => a.quizSetId === quizSetId)
  const all = [...attempts, ...redos]
  const byStudent = new Map()
  for (const a of all) {
    const prev = byStudent.get(a.studentId)
    if (!prev || new Date(a.date) > new Date(prev.date)) byStudent.set(a.studentId, a)
  }
  const reports = (data.questionReports || []).filter(r => r.quizSetId === quizSetId && !r.resolved)
  const rows = []
  for (const [sid, attempt] of byStudent) {
    const student = data.students[sid]
    if (!student || student.archived) continue
    const questionResults = (qs.questions || []).map((q, i) => {
      const answer = attempt.answers?.[i]
      if (answer === undefined || answer === null) return 'skipped'
      return scoreOneQuestion(q, answer) > 0 ? 'correct' : 'incorrect'
    })
    const reportedQuestions = reports.filter(r => r.studentId === sid).map(r => r.questionIndex)
    rows.push({ studentId: sid, studentName: fullName(student), score: attempt.score, total: attempt.total, pct: attempt.total > 0 ? Math.round((attempt.score / attempt.total) * 100) : 0, date: attempt.date, questionResults, reportedQuestions, time: attempt.questionTimes })
  }
  const reportedQuestionIndices = [...new Set(reports.map(r => r.questionIndex))]
  return { quizSet: qs, rows, questionCount: qs.questions?.length || 0, reportedQuestionIndices }
}

export function getStudentClassScores(studentId, classId) {
  const data = loadData()
  const classCourses = (data.courses || []).filter(c => c.classId === classId)
  const student = data.students[studentId]
  if (!student) return null
  const cls = data.classes[classId]
  const result = []
  for (const course of classCourses) {
    const modules = course.modules.map(mod => {
      const quizzes = mod.quizSetIds.map(qsId => {
        const qs = (data.importedQuizSets || []).find(s => s.id === qsId)
        // Per-student documents are authoritative; shared arrays are no longer written.
        const attempt = getStudentArray(studentId, 'homeworkAttempts').find(a => a.quizSetId === qsId)
        const redo = getStudentArray(studentId, 'homeworkRedos').filter(a => a.quizSetId === qsId).pop()
        const best = redo && (!attempt || new Date(redo.date) > new Date(attempt.date)) ? redo : attempt
        return { id: qsId, title: qs?.rawTitle || qs?.name || qsId, score: best?.score ?? null, total: best?.total ?? null, pct: best && best.total > 0 ? Math.round((best.score / best.total) * 100) : null, date: best?.date || null, lockedOut: !!best?.lockedOut, screenLeaves: best?.screenLeaves || 0 }
      })
      return { name: mod.name, quizzes }
    })
    result.push({ courseId: course.id, courseName: course.name, term: course.term, modules })
  }
  return { student: { id: studentId, name: fullName(student), yearGroup: student.yearGroup || cls?.yearGroup || '', school: student.school || '' }, courses: result }
}

// ============================================================
// QUESTION TAGS
//
// A teacher-managed library of skills, grouped by subject. Questions carry
// `tags: [tagId]`; reports turn per-tag accuracy into strengths and weak spots.
// The library lives in shared content (tagLibrary) and is seeded with the
// OC / Selective skill areas the first time it is opened.
// ============================================================
export const TAG_SUBJECTS = [
  { id: 'reading', name: 'Reading' },
  { id: 'math', name: 'Mathematical Reasoning' },
  { id: 'thinking', name: 'Thinking Skills' },
  { id: 'writing', name: 'Writing' },
]

const DEFAULT_TAGS = {
  reading: ['Main idea', 'Inference', 'Vocabulary in context', "Author's purpose & tone", 'Text structure', 'Figurative language', 'Poetry analysis', 'Cloze vocabulary', 'Sentence insertion', 'Comparing texts'],
  math: ['Number & place value', 'Fractions, decimals & percentages', 'Ratio & rates', 'Algebra & patterns', 'Measurement', 'Geometry & spatial', 'Time & money', 'Data & probability', 'Multi-step word problems'],
  thinking: ['Identifying assumptions', 'Strengthen or weaken an argument', 'Drawing conclusions', 'Evaluating reasoning', 'Logic puzzles', 'Spatial reasoning', 'Sequences & codes', 'Mathematical problem solving'],
  writing: ['Ideas & content', 'Structure', 'Language & vocabulary', 'Grammar & punctuation', 'Narrative', 'Persuasive', 'Informative'],
}

function tagId(subject, name) {
  return `tag-${subject}-${String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`
}

/** Every tag, seeding the defaults on first use. Teachers only (writes shared content). */
export function getTagLibrary({ includeArchived = false } = {}) {
  const data = loadData()
  if (!Array.isArray(data.tagLibrary) || !data.tagLibrary.length) {
    data.tagLibrary = Object.entries(DEFAULT_TAGS).flatMap(([subject, names]) => names.map((name) => ({ id: tagId(subject, name), subject, name, archived: false })))
    saveData(data)
  }
  return includeArchived ? data.tagLibrary : data.tagLibrary.filter((t) => !t.archived)
}

/** Read-only lookup that never seeds (safe for students). */
export function getTagMap() {
  const map = {}
  for (const t of loadData().tagLibrary || []) map[t.id] = t
  return map
}

export function addTag(subject, name) {
  const clean = String(name || '').trim()
  if (!clean || !TAG_SUBJECTS.some((s) => s.id === subject)) return null
  const lib = getTagLibrary({ includeArchived: true })
  const data = loadData()
  const existing = lib.find((t) => t.subject === subject && t.name.toLowerCase() === clean.toLowerCase())
  if (existing) { if (existing.archived) { existing.archived = false; data.tagLibrary = lib; saveData(data) } return existing }
  let id = tagId(subject, clean)
  while (lib.some((t) => t.id === id)) id += '-' + generateId(3)
  const tag = { id, subject, name: clean, archived: false }
  lib.push(tag)
  data.tagLibrary = lib
  saveData(data)
  return tag
}

export function updateTag(id, fields) {
  const data = loadData()
  const tag = (data.tagLibrary || []).find((t) => t.id === id)
  if (!tag) return
  if (fields.name !== undefined) tag.name = String(fields.name).trim() || tag.name
  if (fields.archived !== undefined) tag.archived = !!fields.archived
  saveData(data)
}

/** Guesses a quiz set's subject from its trial subject or title. */
export function subjectForQuizSet(set) {
  const hint = `${set?.trialTestSubject || ''} ${set?.rawTitle || ''} ${set?.friendlyTitle || ''}`.toLowerCase()
  if (/writ/.test(hint)) return 'writing'
  if (/read|comprehension|cloze/.test(hint)) return 'reading'
  // "Y3TS_T4W9" has no separator before TS, so allow a digit in front.
  if (/think|critical|(?:^|[^a-z])ts(?![a-z])/.test(hint)) return 'thinking'
  if (/math|maths/.test(hint)) return 'math'
  return null
}

// Question types that already say which reading skill they test.
const TYPE_TAGS = {
  'dropdown-cloze': tagId('reading', 'Cloze vocabulary'),
  'drag-sentence': tagId('reading', 'Sentence insertion'),
  'drag-summary': tagId('reading', 'Text structure'),
  'multi-matching': tagId('reading', 'Comparing texts'),
}

/** Tags that follow from a question's type alone (used on import). */
export function typeTagsFor(question, subject) {
  if (subject !== 'reading') return []
  const t = TYPE_TAGS[question?.type]
  return t ? [t] : []
}

/** Sets the tags of many questions in one quiz set: { questionId: [tagId] }. */
export function setQuestionTags(quizSetId, tagsByQuestionId) {
  const data = loadData()
  const set = (data.importedQuizSets || []).find((s) => s.id === quizSetId)
  if (!set) return
  for (const q of set.questions) {
    if (q.id && tagsByQuestionId[q.id]) q.tags = [...new Set(tagsByQuestionId[q.id])]
  }
  saveData(data)
}

// ============================================================
// STUDENT REPORT (per course)
//
// One call gathers everything the per-course report and parent messages need:
// homework quizzes by module with on-time / late / missing status, checkpoint
// tests for the course's class, percentiles from the server-maintained
// quizStats (so no other student's document is read), skill accuracy from
// question tags, integrity flags, and a short list of next actions.
// ============================================================
const MIN_COHORT = 5 // fewer attempts than this gives no percentile
const WEEK = 7 * 24 * 60 * 60 * 1000

const pctOf = (score, total) => (total > 0 ? Math.round((score / total) * 100) : null)

/** Percentile of `studentId` among stats rows ({studentId, score, total}), summed per student. */
function percentileFrom(rows, studentId) {
  const byStudent = new Map()
  for (const r of rows) {
    const cur = byStudent.get(r.studentId) || { score: 0, total: 0 }
    cur.score += Number(r.score) || 0
    cur.total += Number(r.total) || 0
    byStudent.set(r.studentId, cur)
  }
  const pcts = [...byStudent.entries()].filter(([, v]) => v.total > 0).map(([sid, v]) => ({ sid, pct: v.score / v.total }))
  const me = pcts.find((p) => p.sid === studentId)
  if (!me || pcts.length < MIN_COHORT) return null
  const below = pcts.filter((p) => p.pct < me.pct).length
  const equal = pcts.filter((p) => p.pct === me.pct).length - 1
  return Math.round(((below + equal / 2) / (pcts.length - 1)) * 100)
}

function statsFor(quizId) {
  subscribeQuizStats(quizId)
  return getQuizStatsCache(quizId) || []
}

const minutesOf = (a) => {
  const t = (a?.questionTimes || []).reduce((s, x) => s + (Number(x) || 0), 0)
  if (!t) return null
  // Question times are seconds; guard against a record in milliseconds.
  return Math.max(1, Math.round((t > 20000 ? t / 1000 : t) / 60))
}

function addSkill(skills, tagMap, question, earned, marks) {
  for (const id of question?.tags || []) {
    const tag = tagMap[id]
    if (!tag || !marks) continue
    const cur = skills.get(tag.id) || { tagId: tag.id, name: tag.name, subject: tag.subject, correct: 0, total: 0 }
    cur.correct += earned
    cur.total += marks
    skills.set(tag.id, cur)
  }
}

export function getStudentReport(studentId) {
  const data = loadData()
  const student = data.students?.[studentId]
  if (!student) return null
  const tagMap = getTagMap()
  const setsById = new Map((data.importedQuizSets || []).map((s) => [s.id, s]))
  const hwAttempts = getStudentArray(studentId, 'homeworkAttempts')
  const hwRedos = getStudentArray(studentId, 'homeworkRedos')
  const cpAttempts = getStudentArray(studentId, 'quizAttempts')
  const now = Date.now()
  let dueRevision = 0
  try { dueRevision = getDueDojoCards(studentId).length } catch { dueRevision = 0 }

  const courses = []
  for (const [classId, cls] of Object.entries(data.classes || {})) {
    if (!(cls.studentIds || []).includes(studentId)) continue

    // Checkpoint tests: the class's progress-test topics and their quizzes.
    const checkpoints = []
    const topics = (data.topics || []).filter((t) => t.classId === classId).sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    for (const topic of topics) {
      const quizzes = (data.quizzes || []).filter((q) => q.topicId === topic.id).sort((a, b) => a.number - b.number)
      for (const quiz of quizzes) {
        const a = cpAttempts.find((x) => x.quizId === quiz.id)
        const skills = new Map()
        if (a) quiz.questions.forEach((q, i) => addSkill(skills, tagMap, q, a.answers?.[i] === q.correctIndex ? 1 : 0, 1))
        checkpoints.push({
          id: quiz.id, topic: topic.name, title: `${topic.name} · Quiz ${quiz.number}`,
          done: !!a, score: a?.score ?? null, total: a?.total ?? quiz.questions.length, pct: a ? pctOf(a.score, a.total) : null,
          date: a?.date || null, lockedOut: !!a?.lockedOut, screenLeaves: a?.screenLeaves || 0, minutes: minutesOf(a),
          percentile: a ? percentileFrom(statsFor(quiz.id), studentId) : null, skills: [...skills.values()],
        })
      }
    }

    const classCourses = (data.courses || []).filter((c) => c.classId === classId)
    if (!classCourses.length) {
      if (checkpoints.length) {
        courses.push({ courseId: `class-${classId}`, courseName: cls.name, className: cls.name, term: '', started: true, modules: [], checkpoints, coursePercentile: null, ...summarise([], checkpoints, checkpoints.flatMap((c) => c.skills), dueRevision) })
      }
      continue
    }

    for (const course of classCourses) {
      const start = getHomeworkStart(studentId, course.id)
      const startMs = start ? new Date(start.startedDate).getTime() : null
      const skills = new Map()
      const statRows = []
      const modules = (course.modules || []).map((mod, mi) => {
        const deadline = startMs != null ? startMs + (mi + 1) * WEEK : null
        const unlocked = startMs != null && now >= startMs + mi * WEEK
        const quizzes = (mod.quizSetIds || []).map((qsId) => {
          const set = setsById.get(qsId)
          const attempt = hwAttempts.find((a) => a.quizSetId === qsId)
          const redo = hwRedos.filter((a) => a.quizSetId === qsId).pop()
          const stats = statsFor(qsId)
          statRows.push(...stats)
          if (attempt && set) set.questions.forEach((q, i) => addSkill(skills, tagMap, q, scoreOneQuestion(q, attempt.answers?.[i]), totalMarksForQuestion(q)))
          let status = 'upcoming'
          if (attempt) status = deadline && new Date(attempt.date).getTime() > deadline ? 'late' : 'done'
          else if (startMs == null) status = 'not-started'
          else if (now > deadline) status = 'missing'
          else if (unlocked) status = 'due'
          return {
            id: qsId, title: set?.friendlyTitle || set?.rawTitle || 'Quiz', status,
            score: attempt?.score ?? null, total: attempt?.total ?? null, pct: attempt ? pctOf(attempt.score, attempt.total) : null,
            redoPct: redo ? pctOf(redo.score, redo.total) : null,
            date: attempt?.date || null, lockedOut: !!attempt?.lockedOut, screenLeaves: attempt?.screenLeaves || 0, minutes: minutesOf(attempt),
            percentile: attempt ? percentileFrom(stats, studentId) : null,
            classAvg: stats.length >= MIN_COHORT ? Math.round(stats.reduce((s, r) => s + (Number(r.pct) || 0), 0) / stats.length) : null,
          }
        })
        return { name: mod.name || `Week ${mi + 1}`, index: mi, deadline: deadline ? new Date(deadline).toISOString() : null, quizzes }
      })
      const quizRows = modules.flatMap((m) => m.quizzes)
      const allSkills = [...skills.values()]
      for (const s of checkpoints.flatMap((c) => c.skills)) {
        const cur = allSkills.find((x) => x.tagId === s.tagId)
        if (cur) { cur.correct += s.correct; cur.total += s.total } else allSkills.push({ ...s })
      }
      courses.push({
        courseId: course.id, courseName: course.name, className: cls.name, term: course.term || '', started: !!start,
        trialTest: !!course.trialTest, resultsReleased: !!course.resultsReleased,
        modules, checkpoints,
        coursePercentile: percentileFrom(statRows, studentId),
        ...summarise(quizRows, checkpoints, allSkills, dueRevision),
      })
    }
  }
  return { student: { id: studentId, name: fullName(student), yearGroup: student.yearGroup || '', school: student.schoolName || student.school || '' }, courses }
}

function summarise(quizRows, checkpoints, skillList, dueRevision) {
  const done = quizRows.filter((q) => q.status === 'done' || q.status === 'late')
  const assigned = quizRows.filter((q) => q.status !== 'upcoming' && q.status !== 'not-started')
  const missing = quizRows.filter((q) => q.status === 'missing')
  const due = quizRows.filter((q) => q.status === 'due')
  const score = done.reduce((s, q) => s + (q.score || 0), 0)
  const total = done.reduce((s, q) => s + (q.total || 0), 0)
  const cpDone = checkpoints.filter((c) => c.done)
  const trend = [...done, ...cpDone].filter((q) => q.date && q.pct != null).sort((a, b) => new Date(a.date) - new Date(b.date)).slice(-8).map((q) => q.pct)
  const skills = skillList.map((s) => ({ ...s, pct: pctOf(s.correct, s.total) })).filter((s) => s.total >= 3).sort((a, b) => a.pct - b.pct)
  const lockouts = [...done, ...cpDone].filter((q) => q.lockedOut)
  // Under ~15 seconds a question on a quiz of 10+ marks.
  const rushed = done.filter((q) => q.minutes != null && q.total >= 10 && (q.minutes * 60) / q.total < 15)
  const actions = []
  if (missing.length) actions.push({ kind: 'missing', text: `Finish ${missing.length} missed ${missing.length === 1 ? 'quiz' : 'quizzes'}: ${missing.slice(0, 3).map((q) => q.title).join(', ')}${missing.length > 3 ? '…' : ''}` })
  if (due.length) actions.push({ kind: 'due', text: `${due.length} ${due.length === 1 ? 'quiz is' : 'quizzes are'} due this week` })
  if (lockouts.length) actions.push({ kind: 'lockout', text: `${lockouts.length} ${lockouts.length === 1 ? 'quiz was' : 'quizzes were'} auto-submitted for leaving the quiz screen - talk about staying on task` })
  if (rushed.length) actions.push({ kind: 'rushed', text: `${rushed.length} ${rushed.length === 1 ? 'quiz was' : 'quizzes were'} finished very quickly - encourage checking answers` })
  const weakest = skills.find((s) => s.pct < 60)
  if (weakest) actions.push({ kind: 'skill', text: `Practise ${weakest.name} (${weakest.pct}% correct so far)` })
  if (dueRevision) actions.push({ kind: 'revision', text: `Revise ${dueRevision} ${dueRevision === 1 ? 'question' : 'questions'} waiting in the Revision Hall` })
  return {
    completion: { done: done.length, assigned: assigned.length, total: quizRows.length, missing: missing.length, late: quizRows.filter((q) => q.status === 'late').length, due: due.length },
    avgPct: pctOf(score, total),
    checkpointAvg: cpDone.length ? Math.round(cpDone.reduce((s, c) => s + c.pct, 0) / cpDone.length) : null,
    checkpointProgress: checkpoints.length ? Math.round((cpDone.length / checkpoints.length) * 100) : null,
    trend,
    strengths: [...skills].reverse().filter((s) => s.pct >= 75).slice(0, 3),
    weaknesses: skills.filter((s) => s.pct < 65).slice(0, 3),
    lockouts: lockouts.length,
    actions,
  }
}

/**
 * Quizzes auto-submitted for leaving the screen in the last `days`, newest
 * first. Teacher dashboards preload every student document first.
 */
export function getRecentLockouts(orgId, days = 7) {
  const data = loadData()
  const since = Date.now() - days * 24 * 60 * 60 * 1000
  const setTitle = (id) => {
    const set = (data.importedQuizSets || []).find((x) => x.id === id)
    if (set) return set.friendlyTitle || set.rawTitle || 'Quiz'
    const quiz = (data.quizzes || []).find((q) => q.id === id)
    if (!quiz) return 'Quiz'
    const topic = (data.topics || []).find((t) => t.id === quiz.topicId)
    return `${topic?.name || 'Checkpoint'} · Quiz ${quiz.number}`
  }
  const rows = []
  for (const key of ['homeworkAttempts', 'quizAttempts', 'homeworkRedos']) {
    for (const a of collectStudentArray(key)) {
      if (!a?.lockedOut || !a.date || new Date(a.date).getTime() < since) continue
      const student = data.students?.[a.studentId]
      if (!student || (orgId && student.orgId !== orgId) || student.archived) continue
      rows.push({
        id: a.id, studentId: a.studentId, studentName: fullName(student),
        title: setTitle(a.quizSetId || a.quizId), date: a.date,
        score: a.score, total: a.total, screenLeaves: a.screenLeaves || 0,
      })
    }
  }
  return rows.sort((a, b) => new Date(b.date) - new Date(a.date))
}

/** Active students whose family has no email for reports and alerts. */
export function getStudentsMissingParentEmail(orgId) {
  const data = loadData()
  // Student records are keyed by id in the map and don't repeat it inside.
  return Object.entries(data.students || {})
    .filter(([, s]) => s && !s.archived && s.approved !== false && (!orgId || s.orgId === orgId))
    .filter(([id]) => !getContact(id).parentEmail)
    .map(([id, s]) => ({ id, name: fullName(s), parentPhone: getContact(id).parentPhone || '' }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

// ============================================================
// RE-MARKING AFTER AN ANSWER-KEY FIX
//
// Every attempt stores the student's answers, so a corrected key can be applied
// to work already submitted: each attempt is scored again against the current
// questions. Scores may go up or down; coins are topped up when a score rises
// and never taken back. Teachers preview the effect before anything is written.
// ============================================================

/** Marking-relevant fields only: wording and explanation edits change nothing. */
function markingKey(q) {
  return JSON.stringify({
    type: q.type || 'multiple-choice',
    correctIndex: q.correctIndex ?? null,
    blanks: (q.blanks || []).map((b) => b.correctIndex),
    correctOrder: q.correctOrder || null,
    match: (q.matchQuestions || []).map((m) => m.correctExtract),
  })
}

/** Question ids whose correct answer differs between two versions of a set. */
export function changedAnswerKeys(before, after) {
  const old = new Map((before || []).map((q) => [q.id, markingKey(q)]))
  return (after || []).filter((q) => old.has(q.id) && old.get(q.id) !== markingKey(q)).map((q) => q.id)
}

function rescoreAttempt(set, attempt) {
  let score = 0
  let total = 0
  set.questions.forEach((q, i) => {
    const mark = isWritingType(q.type || 'multiple-choice') ? writingMarkFor(attempt.id, i) : null
    score += scoreOneQuestion(q, attempt.answers?.[i], mark)
    total += totalMarksForQuestion(q, mark)
  })
  return { score, total }
}

/**
 * True while a paper still holds writing nobody has marked. Used to hold back
 * the score, the ranking and the class figures, which would all be wrong.
 *
 * Answered from the attempt's own `writingPending` count wherever possible:
 * marks live in a shared document a student only reads at sign-in, while their
 * own document is live, so counting the marks here would leave a student
 * staring at PENDING long after their teacher had marked the work.
 */
export function attemptAwaitsMarking(quizSetId, studentId) {
  const attempt = getStudentArray(studentId, 'homeworkAttempts').find((a) => a.quizSetId === quizSetId)
  if (!attempt) return false
  if (typeof attempt.writingPending === 'number') return attempt.writingPending > 0
  const set = (loadData().importedQuizSets || []).find((s) => s.id === quizSetId)
  return !!set && countWritingPending(set, attempt) > 0
}

/**
 * Folds a freshly given writing mark into the student's attempt, so the score
 * reaches their results card, the class figures and the trial report without
 * waiting for them to sign in again. The server's aggregate rebuilds itself
 * from the student's document, so writing it here is enough.
 * @returns {boolean} whether a score changed
 */
export function applyWritingMarkToAttempt(attemptId, studentId) {
  if (!attemptId || !studentId) return false
  const data = loadData()
  for (const key of ['homeworkAttempts', 'homeworkRedos']) {
    const attempt = getStudentArray(studentId, key).find((a) => a.id === attemptId)
    if (!attempt) continue
    const set = (data.importedQuizSets || []).find((s) => s.id === attempt.quizSetId)
    if (!set) return false
    const { score, total } = rescoreAttempt(set, attempt)
    const pending = countWritingPending(set, attempt)
    // Right or wrong per question is recomputed too, not just the score. Until
    // a teacher marks it a writing question is recorded as null - nothing to be
    // right about yet - and if that were never refreshed, writing would stay
    // permanently absent from what the class is shown having got right.
    const correct = markPaper(set.questions, attempt.answers, attemptId, attempt.questionIndices)
    const sameCorrect = JSON.stringify(correct) === JSON.stringify(attempt.questionCorrect || [])
    if (score === attempt.score && total === attempt.total && pending === attempt.writingPending && sameCorrect) return false
    mutateStudentArray(studentId, key, (arr) => {
      const a = arr.find((x) => x.id === attemptId)
      if (!a) return
      a.score = score
      a.total = total
      a.writingPending = pending
      a.questionCorrect = correct
      a.markedAt = new Date().toISOString()
    })
    return true
  }
  return false
}

/**
 * What re-marking this quiz set would change. Teachers must have the students
 * loaded (class dashboards and the teacher dashboard preload them).
 * @returns {{quizTitle, rows: Array<{studentId,name,kind,oldScore,newScore,total,delta}>}|null}
 */
export function previewRemark(quizSetId) {
  const data = loadData()
  const set = (data.importedQuizSets || []).find((s) => s.id === quizSetId)
  if (!set) return null
  const rows = []
  for (const kind of ['homeworkAttempts', 'homeworkRedos']) {
    for (const a of collectStudentArray(kind)) {
      if (a.quizSetId !== quizSetId) continue
      const student = data.students?.[a.studentId]
      const { score, total } = rescoreAttempt(set, a)
      rows.push({
        id: a.id, studentId: a.studentId, name: student ? fullName(student) : a.studentId,
        kind: kind === 'homeworkRedos' ? 'redo' : 'attempt',
        oldScore: a.score, newScore: score, total, delta: score - a.score,
      })
    }
  }
  rows.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta) || a.name.localeCompare(b.name))
  return { quizTitle: set.friendlyTitle || set.rawTitle || 'Quiz', rows }
}

/**
 * Applies the re-marking: attempt scores are rewritten from the stored answers,
 * coins topped up where a score rose, and Revision Hall cards archived where the
 * student's answer is now correct.
 */
export function applyRemark(quizSetId) {
  const preview = previewRemark(quizSetId)
  if (!preview) return null
  const data = loadData()
  const set = (data.importedQuizSets || []).find((s) => s.id === quizSetId)
  const byStudent = new Map()
  for (const row of preview.rows) {
    if (!byStudent.has(row.studentId)) byStudent.set(row.studentId, [])
    byStudent.get(row.studentId).push(row)
  }

  let changed = 0
  let coinsAwarded = 0
  let cardsArchived = 0
  for (const [studentId, rows] of byStudent) {
    for (const kind of ['homeworkAttempts', 'homeworkRedos']) {
      const mine = rows.filter((r) => (kind === 'homeworkRedos' ? r.kind === 'redo' : r.kind === 'attempt'))
      if (!mine.length) continue
      mutateStudentArray(studentId, kind, (arr) => {
        for (const row of mine) {
          const a = arr.find((x) => x.id === row.id)
          if (!a || a.score === row.newScore) continue
          a.score = row.newScore
          a.total = row.total
          a.remarkedAt = new Date().toISOString()
          changed++
        }
      })
    }
    // Coins were awarded at 10 per mark; top up a rise, never claw back.
    const gain = rows.filter((r) => r.kind === 'attempt').reduce((n, r) => n + Math.max(0, r.delta), 0)
    if (gain > 0) { addCoins(studentId, gain * 10); coinsAwarded += gain * 10 }

    // A card exists because the answer was wrong; archive any that are now right.
    const attempt = getStudentArray(studentId, 'homeworkAttempts').find((a) => a.quizSetId === quizSetId)
    if (!attempt) continue
    const nowCorrect = new Set()
    set.questions.forEach((q, i) => {
      if (q.id && scoreOneQuestion(q, attempt.answers?.[i]) === totalMarksForQuestion(q)) nowCorrect.add(q.id)
    })
    if (!nowCorrect.size) continue
    mutateStudentArray(studentId, 'dojoCards', (arr) => {
      for (const card of arr) {
        if (card.archived || card.sourceId !== quizSetId || !nowCorrect.has(card.questionId)) continue
        card.archived = true
        card.archivedDate = new Date().toISOString()
        card.archivedReason = 'answer key corrected'
        cardsArchived++
      }
    })
  }
  return { changed, coinsAwarded, cardsArchived, students: byStudent.size }
}

// ============================================================
// CLASS GROUPS
//
// A group is a named subset of a class (a teaching group, an intervention
// group). Groups filter the skill analytics below so a teacher can look at the
// six students they are about to sit with.
// ============================================================
export function getClassGroups(classId) {
  return (loadData().classGroups || []).filter((g) => !classId || g.classId === classId)
}

/** Six characters, with the ones people misread left out. Mirrors newGroupCode() in functions/index.js. */
const GROUP_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

function freshGroupCode(groups) {
  const taken = new Set((groups || []).map((g) => String(g.code || '').toUpperCase()))
  let code
  do {
    code = Array.from({ length: 6 }, () =>
      GROUP_CODE_ALPHABET[Math.floor(Math.random() * GROUP_CODE_ALPHABET.length)]).join('')
  } while (taken.has(code))
  return code
}

/**
 * A teaching group, and the code that hands it to a teacher.
 *
 * The code is the group's, not the class's: a class is the whole cohort, and
 * what a teacher takes is the handful of students in front of them. Holding the
 * group is what lets them see those students' work, so who is in it is an
 * admin's to decide.
 */
export function createClassGroup(classId, name, studentIds = []) {
  const data = loadData()
  if (!data.classGroups) data.classGroups = []
  const group = {
    id: 'grp-' + generateId(6), classId,
    name: String(name).trim() || 'Group',
    studentIds: [...studentIds],
    code: freshGroupCode(data.classGroups),
    teacherIds: [],
    createdAt: new Date().toISOString(),
  }
  data.classGroups.push(group)
  saveData(data)
  for (const id of group.studentIds) syncGroupsOf(id, data)
  return group
}

export function updateClassGroup(groupId, fields) {
  const data = loadData()
  const group = (data.classGroups || []).find((g) => g.id === groupId)
  if (!group) return null
  const before = [...(group.studentIds || [])]
  if (fields.name !== undefined) group.name = String(fields.name).trim() || group.name
  if (fields.studentIds !== undefined) group.studentIds = [...fields.studentIds]
  saveData(data)
  // Anybody who joined or left needs the mapping the rules read updating, or a
  // teacher keeps sight of a student who has left their group.
  for (const id of new Set([...before, ...(group.studentIds || [])])) syncGroupsOf(id, data)
  return group
}

export function deleteClassGroup(groupId) {
  const data = loadData()
  const group = (data.classGroups || []).find((g) => g.id === groupId)
  const wereIn = [...(group?.studentIds || [])]
  data.classGroups = (data.classGroups || []).filter((g) => g.id !== groupId)
  saveData(data)
  for (const id of wereIn) syncGroupsOf(id, data)
}

// ============================================================
// SKILL ANALYTICS
//
// Accuracy per skill tag, for one student or for a whole class or group, built
// from the answers already stored on each attempt. Only tagged questions count,
// so a subject shows up once its quizzes have been tagged.
// ============================================================

/** quizSetIds a class is actually assigned, optionally limited to one course. */
function classQuizSetIds(classId, courseId) {
  const data = loadData()
  const ids = []
  for (const course of data.courses || []) {
    if (course.classId !== classId) continue
    if (courseId && course.id !== courseId) continue
    for (const mod of course.modules || []) ids.push(...(mod.quizSetIds || []))
  }
  return ids
}

/**
 * One student's accuracy per skill, from homework attempts (best of attempt and
 * redo) and checkpoint quizzes.
 * @returns {Array<{tagId,name,subject,correct,total,pct}>} weakest first
 */
export function getStudentSkillProfile(studentId, { classId = null, courseId = null } = {}) {
  const data = loadData()
  const tagMap = getTagMap()
  const skills = new Map()
  const add = (question, earned, marks) => {
    for (const id of question?.tags || []) {
      const tag = tagMap[id]
      if (!tag || !marks) continue
      const cur = skills.get(id) || { tagId: id, name: tag.name, subject: tag.subject, correct: 0, total: 0 }
      cur.correct += earned
      cur.total += marks
      skills.set(id, cur)
    }
  }

  const wanted = classId ? new Set(classQuizSetIds(classId, courseId)) : null
  const attempts = getStudentArray(studentId, 'homeworkAttempts')
  const redos = getStudentArray(studentId, 'homeworkRedos')
  for (const set of data.importedQuizSets || []) {
    if (wanted && !wanted.has(set.id)) continue
    const attempt = attempts.find((a) => a.quizSetId === set.id)
    const redo = redos.filter((r) => r.quizSetId === set.id).pop()
    const best = redo && attempt ? (redo.score >= attempt.score ? redo : attempt) : (attempt || redo)
    if (!best) continue
    set.questions.forEach((q, i) => add(q, scoreOneQuestion(q, best.answers?.[i]), totalMarksForQuestion(q)))
  }

  if (!courseId) {
    const cpAttempts = getStudentArray(studentId, 'quizAttempts')
    for (const quiz of data.quizzes || []) {
      if (classId && quiz.classId !== classId) continue
      const a = cpAttempts.find((x) => x.quizId === quiz.id)
      if (!a) continue
      quiz.questions.forEach((q, i) => add(q, a.answers?.[i] === q.correctIndex ? 1 : 0, 1))
    }
  }

  return [...skills.values()]
    .map((s) => ({ ...s, pct: s.total > 0 ? Math.round((s.correct / s.total) * 100) : null }))
    .sort((a, b) => a.pct - b.pct)
}

/**
 * Skill accuracy across a class, or one group within it.
 * @returns {{students: Array, skills: Array<{tagId,name,subject,pct,total,answered,struggling:Array}>}}
 */
export function getClassSkillSummary(classId, { courseId = null, groupId = null, minQuestions = 5 } = {}) {
  const data = loadData()
  const cls = data.classes?.[classId]
  if (!cls) return { students: [], skills: [] }
  const group = groupId ? (data.classGroups || []).find((g) => g.id === groupId) : null
  const studentIds = (cls.studentIds || []).filter((id) => !group || group.studentIds.includes(id))

  const students = studentIds.map((id) => ({
    id,
    name: data.students?.[id] ? fullName(data.students[id]) : id,
    skills: getStudentSkillProfile(id, { classId, courseId }),
  }))

  const totals = new Map()
  for (const student of students) {
    for (const s of student.skills) {
      const cur = totals.get(s.tagId) || { tagId: s.tagId, name: s.name, subject: s.subject, correct: 0, total: 0, answered: 0, struggling: [] }
      cur.correct += s.correct
      cur.total += s.total
      cur.answered++
      if (s.total >= 3 && s.pct < 60) cur.struggling.push({ id: student.id, name: student.name, pct: s.pct, total: s.total })
      totals.set(s.tagId, cur)
    }
  }

  const skills = [...totals.values()]
    .filter((s) => s.total >= minQuestions)
    .map((s) => ({ ...s, pct: Math.round((s.correct / s.total) * 100), struggling: s.struggling.sort((a, b) => a.pct - b.pct) }))
    .sort((a, b) => a.pct - b.pct)
  return { students, skills }
}

// ============================================================
// POLICY NOTICE (refunds and credits)
//
// The school writes the policy; students and parents see it when they sign in
// and must tick to say they have read it. Each edit can raise the version,
// which asks everyone again - so a change of terms is genuinely acknowledged
// rather than quietly applied. Nothing is shown until the school publishes it.
// ============================================================
const DEFAULT_POLICY = { title: 'Refunds and credits', body: '', version: 0, published: false, updatedAt: null }

export function getPolicy() {
  return { ...DEFAULT_POLICY, ...(loadData().policies?.refund || {}) }
}

/**
 * Saves the policy. `bumpVersion` asks every student to accept it again, which
 * is what you want when the terms themselves change (not for a typo fix).
 */
export function savePolicy({ title, body, published, bumpVersion }) {
  const data = loadData()
  if (!data.policies) data.policies = {}
  const current = { ...DEFAULT_POLICY, ...(data.policies.refund || {}) }
  data.policies.refund = {
    ...current,
    ...(title !== undefined ? { title } : {}),
    ...(body !== undefined ? { body } : {}),
    ...(published !== undefined ? { published } : {}),
    version: bumpVersion ? (current.version || 0) + 1 : (current.version || 1),
    updatedAt: new Date().toISOString(),
  }
  saveData(data)
  return data.policies.refund
}

/** Whether this student still needs to accept the current published policy. */
export function policyNeedsAcceptance(studentId) {
  const policy = getPolicy()
  if (!policy.published || !policy.body.trim()) return null
  const accepted = getStudentArray(studentId, 'policyAcceptances').find((a) => a.policy === 'refund')
  return accepted && accepted.version >= policy.version ? null : policy
}

export function acceptPolicy(studentId, version) {
  mutateStudentArray(studentId, 'policyAcceptances', (arr) => {
    const existing = arr.find((a) => a.policy === 'refund')
    const record = { policy: 'refund', version, acceptedAt: new Date().toISOString() }
    if (existing) Object.assign(existing, record)
    else arr.push(record)
  })
}

/** Who has accepted, for the teacher's records. */
export function getPolicyAcceptances() {
  const data = loadData()
  const rows = []
  for (const [id, s] of Object.entries(data.students || {})) {
    if (!s || s.archived) continue
    const accepted = getStudentArray(id, 'policyAcceptances').find((a) => a.policy === 'refund')
    rows.push({ id, name: fullName(s), version: accepted?.version ?? null, acceptedAt: accepted?.acceptedAt || null })
  }
  return rows.sort((a, b) => (a.acceptedAt ? 1 : 0) - (b.acceptedAt ? 1 : 0) || a.name.localeCompare(b.name))
}
