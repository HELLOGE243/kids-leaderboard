// Runtime: Node.js 22 (set in firebase.json and package.json engines).
const functions = require('firebase-functions')
const cors = require('cors')({ origin: true })

/**
 * Verifies the caller's Firebase ID token (`Authorization: Bearer <token>`).
 * These endpoints spend real money (Claude, Twilio), so they must not be usable
 * by anyone who simply finds the URL.
 * @returns decoded token, or null when missing/invalid
 */
async function verifyCaller(req) {
  const header = req.get('Authorization') || ''
  const idToken = header.startsWith('Bearer ') ? header.slice(7) : null
  if (!idToken) return null
  try {
    return await admin.auth().verifyIdToken(idToken)
  } catch {
    return null
  }
}

// --- Claude API credentials ---
// Preferred: Workload Identity Federation. The function's Google service
// account identity token is exchanged for a short-lived Anthropic token, so no
// static key is stored anywhere. Enabled when ANTHROPIC_FEDERATION_RULE_ID,
// ANTHROPIC_ORGANIZATION_ID and ANTHROPIC_SERVICE_ACCOUNT_ID are set (these are
// ids, not secrets). Falls back to CLAUDE_API_KEY until then.
const ANTHROPIC_AUDIENCE = 'https://api.anthropic.com'
let federatedToken = null // { value, expiresAt }

async function exchangeFederatedToken() {
  // Google identity tokens carry a jti and are single-use, so fetch a fresh one per exchange.
  const idRes = await fetch(
    'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity'
      + `?audience=${encodeURIComponent(ANTHROPIC_AUDIENCE)}&format=full`,
    { headers: { 'Metadata-Flavor': 'Google' } },
  )
  if (!idRes.ok) throw new Error(`Metadata identity token failed: ${idRes.status}`)
  const assertion = (await idRes.text()).trim()

  const body = {
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion,
    federation_rule_id: process.env.ANTHROPIC_FEDERATION_RULE_ID,
    organization_id: process.env.ANTHROPIC_ORGANIZATION_ID,
    service_account_id: process.env.ANTHROPIC_SERVICE_ACCOUNT_ID,
  }
  if (process.env.ANTHROPIC_WORKSPACE_ID) body.workspace_id = process.env.ANTHROPIC_WORKSPACE_ID

  const tokRes = await fetch('https://api.anthropic.com/v1/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!tokRes.ok) throw new Error(`Anthropic token exchange failed: ${tokRes.status} ${await tokRes.text()}`)
  const { access_token, expires_in } = await tokRes.json()
  return { value: access_token, expiresAt: Date.now() + expires_in * 1000 }
}

async function claudeAuthHeader() {
  if (process.env.ANTHROPIC_FEDERATION_RULE_ID) {
    // Refresh two minutes before expiry.
    if (!federatedToken || Date.now() > federatedToken.expiresAt - 120000) {
      federatedToken = await exchangeFederatedToken()
    }
    return { Authorization: `Bearer ${federatedToken.value}` }
  }
  const apiKey = process.env.CLAUDE_API_KEY
  return apiKey ? { 'x-api-key': apiKey } : null
}

// ============================================================
// CLAUDE API
//
// The proxy used to forward whatever the browser sent - any model, any
// prompt, any token count - on nothing but a signed-in check. Any student
// could spend the account's budget on anything they liked. It now serves a
// known list of models, caps what one call may cost, and gives every account
// a day's allowance.
// ============================================================

/** Models this app actually asks for. Anything else is refused. */
const ALLOWED_MODELS = new Set([
  'claude-haiku-4-5-20251001',
  'claude-sonnet-5',
])

/** No single call may ask for more than this, whatever the browser says. */
const MAX_TOKENS_CEILING = 4000

/** A day's calls, by who is asking. */
const DAILY_CALLS = { student: 120, parent: 20, teacher: 1500 }

/**
 * The whole request body, as a guard against a prompt built to be expensive.
 *
 * It was 120,000, which is about 88 KB of base64 image - so the question
 * uploader, whose whole purpose is sending a photo, was refused every time a
 * student used it. The browser now shrinks a photo to 380 KB before sending
 * (see imageForAi), and this leaves room for that plus the prompt around it.
 * Anthropic itself accepts 5 MB an image; this is far below that, and still
 * small enough that a text prompt cannot be made expensive by length.
 */
const MAX_BODY_CHARS = 600000

/**
 * Counts one call against today's allowance, and says whether to serve it.
 *
 * One document per account per day, so the count resets by itself and nothing
 * has to be swept up. Admins are not counted: marking a class's writing is a
 * burst of hundreds, and an admin who runs the platform can already spend its
 * money in a dozen other ways.
 */
async function withinAiAllowance(caller) {
  if (caller.admin === true) return { ok: true }
  const role = caller.role === 'teacher' ? 'teacher' : caller.role === 'parent' ? 'parent' : 'student'
  const limit = DAILY_CALLS[role]
  const day = new Date().toISOString().slice(0, 10)
  const ref = db.collection('aiUsage').doc(`${caller.uid}_${day}`)
  try {
    return await db.runTransaction(async (tx) => {
      const used = (await tx.get(ref)).data()?.calls || 0
      if (used >= limit) return { ok: false, used, limit }
      tx.set(ref, { calls: used + 1, role, day, updatedAt: Date.now() }, { merge: true })
      return { ok: true, used: used + 1, limit }
    })
  } catch (e) {
    // A counter that cannot be read must not stop a lesson.
    console.warn('AI allowance check failed, allowing the call:', e?.message || e)
    return { ok: true }
  }
}

/**
 * Sends a request to Claude with this project's credentials.
 * @returns {Promise<{status: number, body: string}>}
 */
async function callClaude(body) {
  const auth = await claudeAuthHeader()
  if (!auth) return { status: 500, body: JSON.stringify({ error: 'Claude API credentials not configured' }) }
  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...auth,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify(body),
  })
  return { status: response.status, body: await response.text() }
}

exports.claudeProxy = functions.https.onRequest((req, res) => {
  cors(req, res, async () => {
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' })
    }
    const caller = await verifyCaller(req)
    if (!caller) {
      return res.status(401).json({ error: { message: 'Sign in required' } })
    }

    const body = req.body || {}
    if (!ALLOWED_MODELS.has(String(body.model))) {
      console.warn(`claudeProxy: ${caller.uid} asked for model "${body.model}"`)
      return res.status(400).json({ error: { message: 'That model is not available here.' } })
    }
    if (JSON.stringify(body).length > MAX_BODY_CHARS) {
      return res.status(413).json({ error: { message: 'That request is too long.' } })
    }

    const allowance = await withinAiAllowance(caller)
    if (!allowance.ok) {
      console.info(`claudeProxy: ${caller.uid} (${caller.role}) is out of calls for today`)
      return res.status(429).json({
        error: { message: "That's all the AI help available today. It comes back tomorrow." },
      })
    }

    try {
      const capped = {
        ...body,
        max_tokens: Math.min(Number(body.max_tokens) || 1000, MAX_TOKENS_CEILING),
      }
      const out = await callClaude(capped)
      res.status(out.status).set('Content-Type', 'application/json').send(out.body)
    } catch (e) {
      res.status(500).json({ error: e.message })
    }
  })
})

// --- SMS via Twilio ---
exports.sendSMS = functions.https.onRequest((req, res) => {
  cors(req, res, async () => {
    if (req.method !== 'POST') {
      return res.status(405).json({ success: false, error: 'Method not allowed' })
    }
    // Only teachers send parent notifications.
    const caller = await verifyCaller(req)
    if (!caller || caller.role !== 'teacher' || caller.admin !== true) {
      return res.status(403).json({ success: false, error: 'Teacher sign-in required' })
    }

    const { phone, message } = req.body
    if (!phone || !message) {
      return res.status(400).json({ success: false, error: 'Missing phone or message' })
    }

    if (!smsConfigured()) {
      return res.status(500).json({ success: false, error: 'Twilio not configured' })
    }

    try {
      const result = await sendTwilio(phone, message)
      return res.json({ success: true, sid: result.sid })
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message })
    }
  })
})

function smsConfigured() {
  return !!(process.env.TWILIO_SID && process.env.TWILIO_AUTH && process.env.TWILIO_PHONE)
}

async function sendTwilio(to, body) {
  const twilio = require('twilio')
  const client = twilio(process.env.TWILIO_SID, process.env.TWILIO_AUTH)
  return client.messages.create({ body, from: process.env.TWILIO_PHONE, to })
}

/** Australian mobile in any common form -> "+614XXXXXXXX", else null. */
function normaliseAuMobile(raw) {
  let d = String(raw || '').replace(/[^\d]/g, '')
  if (d.startsWith('61')) d = '0' + d.slice(2)
  return /^04\d{8}$/.test(d) ? '+61' + d.slice(1) : null
}

// ============================================================
// LEADERBOARD + QUIZ STATS AGGREGATION
//
// Student work lives in studentData/{studentId}. Leaderboards and percentiles
// are inherently cross-student, so rather than have every client read every
// student's document (or contend on one shared aggregate doc, which Firestore
// caps at roughly one write per second), this trigger maintains small
// per-student summary documents:
//
//   leaderboards/{classId}/entries/{studentId}   -> points per term
//   quizStats/{quizSetId}/attempts/{studentId}   -> that student's percentage
//
// Every write targets a *different* document, so concurrent submissions never
// contend. Clients subscribe to these small collections and Firestore pushes
// only the changed entry, which is what makes updates instant without fanning
// a large document out to everyone.
//
// Writing them server-side also means a student cannot forge their own score.
// ============================================================
const admin = require('firebase-admin')
if (admin.apps.length === 0) admin.initializeApp()
const db = admin.firestore()

const WEEK_MS = 7 * 24 * 60 * 60 * 1000
const APP_DATA_TTL_MS = 30 * 1000

let _appDataCache = null
let _appDataCachedAt = 0

/** Reads the shared course/class structure, cached briefly across invocations. */
async function getAppData() {
  const now = Date.now()
  if (_appDataCache && now - _appDataCachedAt < APP_DATA_TTL_MS) return _appDataCache
  const [core, content, activity] = await Promise.all([
    db.collection('appData').doc('core').get(),
    db.collection('appData').doc('content').get(),
    db.collection('appData').doc('activity').get(),
  ])
  _appDataCache = {
    students: (core.exists && core.data().students) || {},
    classes: (core.exists && core.data().classes) || {},
    courses: (content.exists && content.data().courses) || [],
    homeworkStarts: (activity.exists && activity.data().homeworkStarts) || [],
  }
  _appDataCachedAt = now
  return _appDataCache
}

/** quizSetId -> { courseId, moduleIndex, term } for one class. */
function buildQuizModuleMap(courses, classId) {
  const map = new Map()
  for (const course of courses) {
    if (course.classId !== classId) continue
    const modules = course.modules || []
    for (let mi = 0; mi < modules.length; mi++) {
      for (const qsId of modules[mi].quizSetIds || []) {
        map.set(qsId, { courseId: course.id, moduleIndex: mi, term: course.term || '' })
      }
    }
  }
  return map
}

/**
 * Mirrors getHomeworkLeaderboard(): an attempt counts only if it landed before
 * its module deadline (course start + (moduleIndex + 1) weeks). Points are
 * tallied per term so clients can filter without another round trip.
 */
function computePoints(attempts, quizModuleMap, starts, studentId) {
  const points = { all: 0 }
  for (const a of attempts) {
    const loc = quizModuleMap.get(a.quizSetId)
    if (!loc) continue
    const start = starts.find((h) => h.studentId === studentId && h.courseId === loc.courseId)
    let counts = true
    if (start) {
      const deadline = new Date(start.startedDate).getTime() + (loc.moduleIndex + 1) * WEEK_MS
      counts = new Date(a.date).getTime() <= deadline
    }
    if (!counts) continue
    const score = Number(a.score) || 0
    points.all += score
    const term = loc.term || a.term || ''
    if (term) points[term] = (points[term] || 0) + score
  }
  return points
}

// Collocated with Firestore (australia-southeast1): a us-central1 function
// would add a cross-Pacific round trip to every update, which undermines the
// point of pushing these changes out instantly.
/**
 * Routes a question the moment it is filed.
 *
 * The student's browser works out which groups to send a question to, and it
 * gets it wrong in two ways. It reads the class groups from a copy taken when
 * the child signed in and never refreshed, so a child moved into a group that
 * morning sends their question to nobody - twenty of thirty-nine open
 * questions had no group on them at all, and five of them were one child's.
 * And it stamps every group the child is in rather than the one whose work it
 * is, so a child taught by two teachers sent each question to both.
 *
 * The server knows both things properly, so it decides. The browser's stamp is
 * left in place only if this cannot run; otherwise it is replaced.
 */
exports.onAskedQuestion = functions
  .region('australia-southeast1')
  .runWith({ memory: '256MB', timeoutSeconds: 60 })
  .firestore.document('askedQuestions/{askId}')
  .onCreate(async (snap) => {
    try {
      const ask = snap.data() || {}
      const content = await getContent()
      const groupIds = groupsForQuestion(
        ask.studentId, ask.quizSetId, content.classGroups || [], content.courses || [])
      const had = (ask.groupIds || []).map(String).sort()
      if (groupIds.length === had.length && groupIds.every((g, i) => g === had[i])) return null
      await snap.ref.update({ groupIds })
      console.info(`onAskedQuestion: ${snap.id} routed to [${groupIds.join(', ')}] (was [${had.join(', ')}])`)
    } catch (e) {
      // The browser's own stamp stands. Better a question routed by a stale
      // roster than a write that fails and loses the question.
      console.error('onAskedQuestion failed:', e)
    }
    return null
  })

exports.onStudentDataWrite = functions
  .region('australia-southeast1')
  .runWith({ memory: '256MB', timeoutSeconds: 60 })
  .firestore.document('studentData/{studentId}')
  .onWrite(async (change, context) => {
    const studentId = context.params.studentId
    const after = change.after.exists ? change.after.data() : null

    /* Did this write take something away?
     *
     * Nothing here prevents anything - by the time a trigger runs, the write
     * has landed. It exists because every one of the five records damaged
     * since 22 Nov was found by a child noticing something missing, days
     * later, and for three of them the last good copy had already aged out of
     * point-in-time recovery by the time anyone looked.
     *
     * So this says so immediately, and keeps the document as it stood before
     * the write, which is what stops recovery depending on a seven-day window.
     * It sees every write whatever made it: a tab on an old bundle, a path
     * nobody has audited, a function, a script, an edit in the console.
     *
     * Wrapped whole and never rethrown. A watcher that fails must not take the
     * leaderboard and stats writes below down with it.
     */
    try {
      const { describeLoss } = require('./lossWatch')
      const loss = describeLoss(change.before.exists ? change.before.data() : null, after)
      if (loss) {
        console.error(`DATA LOSS [${loss.severity}] studentId=${studentId}: ${loss.summary}`)
        if (loss.severity === 'damage' || loss.severity === 'deleted') {
          // The pre-write document goes in whole, so this alert is on its own
          // enough to put the record back. A record that had overflowed into
          // `parts` is only its parent document here, because that is all a
          // trigger is given - noted on the alert rather than left to surprise
          // somebody during a restore.
          const before = change.before.exists ? change.before.data() : null
          const alert = db.collection('studentDataLossAlerts').doc(`${studentId}-${Date.now()}`)
          const summary = {
            studentId,
            severity: loss.severity,
            summary: loss.summary,
            lostKeys: loss.lostKeys,
            shrunk: loss.shrunk,
            hadOverflowParts: !!(before && before._overflow),
            noticedAt: admin.firestore.FieldValue.serverTimestamp(),
          }
          try {
            await alert.set({ ...summary, documentBefore: before })
          } catch (e) {
            // A record close to the one-megabyte limit does not fit in an alert
            // that also carries a copy of it. The copy is the better half of
            // this and losing it is bad, but losing the alert as well would
            // mean nobody ever finds out - so the alert goes in without it,
            // saying so, and point-in-time recovery is the fallback for the
            // copy as it was before any of this existed.
            console.error(`onStudentDataWrite: could not store the pre-write copy for ${studentId}:`, e)
            await alert.set({ ...summary, documentBefore: null, copyFailed: String(e?.message || e) })
          }
        }
      }
    } catch (e) {
      console.error(`onStudentDataWrite: the loss watcher failed for ${studentId}:`, e)
    }

    // The record is gone, however it went. Everything drawn from it goes too,
    // by path: the collection-group query this used needs an index that does
    // not exist, so it threw, and the figures stayed behind.
    if (!after) {
      const core = (await db.collection('appData').doc('core').get()).data() || {}
      try {
        const removed = await purgeStudentFigures(studentId, Object.keys(core.classes || {}))
        console.info(`onStudentDataWrite: ${studentId} removed from`, removed)
      } catch (e) {
        console.error(`onStudentDataWrite: could not clear figures for ${studentId}:`, e)
      }
      return null
    }

    const app = await getAppData()
    const student = app.students[studentId]
    if (!student) return null

    const attempts = Array.isArray(after.homeworkAttempts) ? after.homeworkAttempts : []
    // Checkpoint (progress test) attempts get the same per-quiz stats, keyed by
    // quiz id, so reports can show a percentile for them too.
    const checkpointAttempts = (Array.isArray(after.quizAttempts) ? after.quizAttempts : []).map((a) => ({ ...a, quizSetId: a.quizId }))
    const writes = []

    // --- leaderboard entries, one per class the student belongs to ---
    for (const [classId, cls] of Object.entries(app.classes)) {
      if (!Array.isArray(cls.studentIds) || !cls.studentIds.includes(studentId)) continue
      const ref = db.collection('leaderboards').doc(classId).collection('entries').doc(studentId)
      if (student.archived) {
        writes.push(ref.delete())
        continue
      }
      const map = buildQuizModuleMap(app.courses, classId)
      const points = computePoints(attempts, map, app.homeworkStarts, studentId)
      writes.push(
        ref.set({
          studentId,
          name: student.name || '',
          avatar: student.avatar || null,
          points,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        })
      )
    }

    // --- quiz stats, only for attempts that actually changed ---
    const before = change.before.exists ? change.before.data() : null
    const beforeAttempts = before
      ? [...(Array.isArray(before.homeworkAttempts) ? before.homeworkAttempts : []), ...(Array.isArray(before.quizAttempts) ? before.quizAttempts : []).map((a) => ({ ...a, quizSetId: a.quizId }))]
      : []
    const beforeById = new Map(beforeAttempts.map((a) => [a.id, JSON.stringify(a)]))

    // An attempt that has gone - a teacher clearing a paper so a student can
    // sit it again, or voiding a sitting - must leave the figures too. This
    // only ever added and updated, so a cleared paper kept its entry here and
    // the student went on counting towards that paper's average, its ranks and
    // every percentile drawn from it. The student's record is the authority on
    // what they have sat; anything here without a matching attempt is stale.
    const liveQuizIds = new Set([...attempts, ...checkpointAttempts]
      .filter((a) => a && a.quizSetId).map((a) => a.quizSetId))
    for (const quizSetId of new Set(beforeAttempts.filter((a) => a && a.quizSetId).map((a) => a.quizSetId))) {
      if (liveQuizIds.has(quizSetId)) continue
      writes.push(
        db.collection('quizStats').doc(quizSetId).collection('attempts').doc(studentId)
          .delete().catch(() => {})
      )
    }
    for (const a of [...attempts, ...checkpointAttempts]) {
      if (!a || !a.quizSetId) continue
      if (beforeById.get(a.id) === JSON.stringify(a)) continue
      const total = Number(a.total) || 0
      const score = Number(a.score) || 0
      writes.push(
        db.collection('quizStats').doc(a.quizSetId).collection('attempts').doc(studentId).set({
          studentId,
          score,
          total,
          pct: total > 0 ? (score / total) * 100 : 0,
          // How long the paper took. Without it the results card could not say
          // what the average sitting was - it had only its own figure to go on,
          // so the line never appeared at all.
          seconds: Math.round((a.questionTimes || []).reduce((n, t) => n + (Number(t) || 0), 0)),
          /* The per-question list as well as the total.
             The review strip asks "how long did the class take on THIS
             question", and it was reading a.questionTimes on rows served from
             here - which carried a total and nothing else, so the figure was
             never once shown. One number cannot answer a per-question
             question. A sitting is a few dozen small integers, which is a
             few hundred bytes against a document that already holds eight
             fields; the answers are what was worth leaving out of this
             collection, and they still are. */
          questionTimes: (a.questionTimes || []).map((t) => Math.round(Number(t) || 0)),
          /* Right or wrong per question, as the paper was marked.
             The review screen asks what share of the class got a question
             right. It used to work that out from everyone's answers, which
             these rows do not carry - so it showed a dash reading "no class
             data yet" on one screen and a flat 0% on the other, telling a
             student nobody had answered correctly when most had. One number
             per question answers it without publishing a single answer.
             null means there was nothing to be right about yet: a writing
             question is zero out of zero until a teacher marks it. */
          questionCorrect: (a.questionCorrect || []).map((v) => (v === 1 || v === 0 ? v : null)),
          date: a.date || null,
          term: a.term || null,
          orgId: a.orgId || null,
        })
      )
    }

    await Promise.all(writes)
    // Parent alerts (auto-submitted, test finished). Never blocks the stats.
    try { await queueAttemptAlerts(studentId, after, before) } catch (e) { console.error('queueAttemptAlerts failed', e) }
    return null
  })

// ============================================================
// AUTHENTICATION
//
// The app previously compared passwords in the browser against values stored
// in a world-readable Firestore document. That left every student's password,
// name and parent contact details retrievable by anyone with the project id,
// and it meant request.auth was always null - so security rules had no
// identity to enforce against.
//
// These endpoints verify credentials server-side and mint a Firebase Auth
// custom token. The sign-in experience is unchanged (nickname + password);
// what changes is that the browser never receives a stored credential, and
// every client ends up holding a real auth token - which is what makes
// meaningful security rules possible.
//
// Password hashes live in credentials/{role}_{id}: a collection no client may
// read, kept separate from the profile data clients legitimately need.
// ============================================================
const crypto = require('crypto')

const SCRYPT_KEYLEN = 64

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex')
  const hash = crypto.scryptSync(String(password), salt, SCRYPT_KEYLEN).toString('hex')
  return `scrypt$${salt}$${hash}`
}

function isLegacyPlaintext(stored) {
  return !!stored && !String(stored).startsWith('scrypt$')
}

function verifyPassword(password, stored) {
  if (!stored) return false
  // Legacy plaintext value: compare directly so existing accounts keep
  // working, then the caller upgrades it to a hash.
  if (isLegacyPlaintext(stored)) return String(password) === String(stored)
  const [, salt, expected] = String(stored).split('$')
  const actual = crypto.scryptSync(String(password), salt, SCRYPT_KEYLEN).toString('hex')
  const a = Buffer.from(actual, 'hex')
  const b = Buffer.from(expected, 'hex')
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

// The core document is ~700 KB. Reading it on every sign-in call (lookup, then
// login) was most of the sign-in delay, so it is cached briefly per instance.
const CORE_TTL_MS = 30 * 1000
let _core = null
let _coreAt = 0

async function getCore(fresh = false) {
  if (!fresh && _core && Date.now() - _coreAt < CORE_TTL_MS) return _core
  const snap = await db.collection('appData').doc('core').get()
  _core = snap.exists ? snap.data() : {}
  _coreAt = Date.now()
  return _core
}

function findIn(core, role, name) {
  const bucket = role === 'teacher' ? core.teachers || {} : core.students || {}
  const wanted = String(name || '').trim().toLowerCase()
  const entry = Object.entries(bucket).find(([, u]) => String(u.name || '').toLowerCase() === wanted)
  return entry ? { id: entry[0], ...entry[1] } : null
}

/**
 * Looks a user up by name. Uses the cached core document, and on a miss
 * re-reads it once - an account created seconds ago must still be found.
 */
async function findUser(role, name) {
  const cached = findIn(await getCore(), role, name)
  if (cached) return cached
  return findIn(await getCore(true), role, name)
}

function credentialRef(role, id) {
  return db.collection('credentials').doc(`${role}_${id}`)
}

// Parent contact details live in studentContacts/{studentId}, readable only by
// teachers. They used to sit on each student record in the shared core
// document, where any signed-in student could read other families' numbers.
function contactRef(studentId) {
  return db.collection('studentContacts').doc(String(studentId))
}

/** "0412 345 678" -> "••••678": enough to tell entries apart, not to call. */
function maskPhone(phone) {
  const digits = String(phone || '').replace(/[^\d]/g, '')
  return digits ? `••••${digits.slice(-3)}` : ''
}

/** A student's parent contact, preferring the private store over legacy fields. */
async function readContact(user) {
  const snap = await contactRef(user.id).get()
  const c = snap.exists ? snap.data() : {}
  return {
    parentPhone: c.parentPhone || user.parentPhone || '',
    parentEmail: c.parentEmail || user.parentEmail || '',
  }
}

/** Reads the effective stored credential, preferring the private collection. */
async function readCredential(role, user) {
  const credSnap = await credentialRef(role, user.id).get()
  if (credSnap.exists && credSnap.data().password) {
    return { stored: credSnap.data().password }
  }
  return { stored: user.password || null }
}

/**
 * Strips fields the client has no business receiving during sign-in.
 * Parent contact details are verified server-side (password reset) and must
 * not be handed to anyone who merely knows a student's nickname.
 */
function publicUser(user) {
  const copy = { ...user }
  delete copy.password
  delete copy.parentEmail
  delete copy.parentPhone
  return copy
}

function sendJson(res, status, body) {
  res.set('Cache-Control', 'no-store')
  return res.status(status).json(body)
}


// ============================================================
// ONE DEVICE PER ACCOUNT
//
// Each successful sign-in records a fresh session id in sessions/{userId}.
// Every signed-in client watches that document: when a newer sign-in replaces
// the id, the older device signs itself out. This is what stops one student's
// login being shared around a class.
// ============================================================
async function startSession(userId, role) {
  const sessionId = crypto.randomBytes(16).toString('hex')
  try {
    await db.collection('sessions').doc(String(userId)).set({ sessionId, role, issuedAt: Date.now() })
  } catch (e) {
    // A failure here must not block sign-in; it only weakens the device check.
    console.warn('Could not record session:', e)
  }
  return sessionId
}

exports.authLookup = functions
  .region('australia-southeast1')
  // Kept warm: every sign-in calls this, and a cold start added ~5s.
  .runWith({ minInstances: 1 })
  .https.onRequest((req, res) => {
    cors(req, res, async () => {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' })
      try {
        const { role, name } = req.body || {}
        if (!role || !name) return sendJson(res, 400, { error: 'role and name are required' })
        const user = await findUser(role, name)
        if (!user) return sendJson(res, 200, { exists: false })
        const { stored } = await readCredential(role, user)
        return sendJson(res, 200, { exists: true, hasPassword: !!stored, user: publicUser(user) })
      } catch (e) {
        console.error('authLookup failed:', e)
        return sendJson(res, 500, { error: 'Lookup failed' })
      }
    })
  })

/**
 * Password reset, verified against the parent email held on the account.
 * The comparison happens here so the email is never sent to the browser.
 */
exports.authResetPassword = functions
  .region('australia-southeast1')
  .https.onRequest((req, res) => {
    cors(req, res, async () => {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' })
      try {
        const { role, name, parentEmail, newPassword } = req.body || {}
        if (!role || !name || !parentEmail || !newPassword) {
          return sendJson(res, 400, { error: 'Missing details' })
        }
        const user = await findUser(role, name)
        // Same response whether or not the account exists, so this cannot be
        // used to discover which nicknames are registered.
        const contact = user ? await readContact(user) : {}
        const stored = String(contact.parentEmail || '').trim().toLowerCase()
        if (!user || !stored || stored !== String(parentEmail).trim().toLowerCase()) {
          return sendJson(res, 401, { error: 'Email does not match our records.' })
        }
        await credentialRef(role, user.id).set({ password: hashPassword(newPassword), updatedAt: Date.now() })
        const sessionId = await startSession(user.id, role)
        const token = await admin.auth().createCustomToken(String(user.id), {
          role,
          orgId: user.orgId || null,
        })
        return sendJson(res, 200, { ok: true, token, sessionId, user: publicUser(user) })
      } catch (e) {
        console.error('authResetPassword failed:', e)
        return sendJson(res, 500, { error: 'Reset failed' })
      }
    })
  })

exports.authLogin = functions
  .region('australia-southeast1')
  // Kept warm: every sign-in calls this, and a cold start added ~5s.
  .runWith({ minInstances: 1 })
  .https.onRequest((req, res) => {
    cors(req, res, async () => {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' })
      try {
        const { role, name, password } = req.body || {}
        if (!role || !name) return sendJson(res, 400, { error: 'role and name are required' })

        let user = await findUser(role, name)
        if (!user) return sendJson(res, 401, { error: 'Incorrect details' })

        const { stored } = await readCredential(role, user)

        // The cached copy of the student list is up to half a minute old, so a
        // student who was just archived - or just approved - would be judged on
        // stale data. Re-read before acting on either.
        if (role === 'student' && (user.archived || user.approved === false)) {
          const fresh = findIn(await getCore(true), role, name)
          if (fresh) user = fresh
          if (user.archived) {
            return sendJson(res, 403, { error: 'This account has been archived. Please speak to your teacher.' })
          }
        }

        // A teacher token grants read access to every student's work, so
        // self-registered teachers wait for an admin. Existing teachers have no
        // `approved` field and are unaffected.
        if (role === 'teacher' && user.approved === false) {
          if (stored && !verifyPassword(password, stored)) {
            return sendJson(res, 401, { error: 'Incorrect password' })
          }
          return sendJson(res, 403, { error: 'pending-approval' })
        }

        if (!stored) {
          // No credential yet: the set-password step supplies it.
          if (!password) return sendJson(res, 400, { error: 'password required' })
          await credentialRef(role, user.id).set({ password: hashPassword(password), updatedAt: Date.now() })
        } else if (!verifyPassword(password, stored)) {
          return sendJson(res, 401, { error: 'Incorrect password' })
        } else if (isLegacyPlaintext(stored)) {
          // Correct password against a legacy plaintext value - upgrade it.
          await credentialRef(role, user.id).set({ password: hashPassword(password), updatedAt: Date.now() })
        }

        const isAdmin = role === 'teacher' && isAdminTeacher(user, user.id)
        const sessionId = await startSession(user.id, role)
        // A teacher's groups ride in the token, the way a parent's children
        // do, so a rule can place a student without reading a document to do
        // it. An admin needs none: they are not limited to a group.
        const groupIds = role === 'teacher' && !isAdmin
          ? groupsForTeacher(await getGroups(), user.id)
          : []
        const token = await admin.auth().createCustomToken(String(user.id), {
          role,
          orgId: user.orgId || null,
          admin: isAdmin,
          groupIds,
        })
        return sendJson(res, 200, { ok: true, token, isAdmin, sessionId, user: publicUser(user) })
      } catch (e) {
        console.error('authLogin failed:', e)
        return sendJson(res, 500, { error: 'Login failed' })
      }
    })
  })

// ============================================================
// ADMIN
//
// Admin used to be a hardcoded name/password compared in the browser - so the
// credential shipped in the public JavaScript bundle. Admin is now an ordinary
// teacher account whose name is listed here (a name is not a secret; the
// password is verified like any other account), and the admin endpoints below
// require a signed-in admin's ID token.
// ============================================================
const ADMIN_TEACHER_NAMES = ['rob']

/**
 * The accounts that run the platform and cannot be made to stop.
 *
 * Teacher ids, not names, and that distinction is the whole value of this
 * list. The comment below records why the name list was retired: a name is
 * not an identity, so the founder renaming their account used to lose them
 * the platform and a teacher who happened to be called Rob used to be handed
 * it. Both of those faults would come straight back in a guard keyed on
 * "rob", and the second one would come back as a privilege escalation rather
 * than an inconvenience.
 *
 * What it is for. Admin is otherwise a flag one admin can take off another,
 * and the platform has exactly one account that must survive every way that
 * could go wrong - a mis-click, a fallen-out-with colleague, a demotion
 * written straight into Firestore by hand. This account stays admin whatever
 * the flag says, so there is no state the database can be left in that locks
 * the school out of its own platform.
 *
 * It is deliberately not configurable. A permanent admin that can be edited
 * from the admin screen is not permanent, and a list in a document is a list
 * an admin can rewrite. Changing it is a deploy, which is the point.
 */
const PERMANENT_ADMIN_TEACHER_IDS = ['30834513']

/** Whether this account is one of those. */
function isPermanentAdmin(teacherId) {
  return PERMANENT_ADMIN_TEACHER_IDS.includes(String(teacherId || ''))
}

/**
 * Whether a teacher runs the platform, rather than teaches on it.
 *
 * It is a flag on the account now, not a name. A name is not an identity: the
 * founder renaming their account used to lose them the platform, and a teacher
 * who happened to be called Rob used to be handed it. The name list stays only
 * as the bootstrap for an account that predates the flag.
 */
function isAdminTeacher(user, teacherId) {
  // Read before the flag, not after it. A permanent admin whose flag has
  // somehow been set false is still an admin - otherwise the guard on
  // setTeacherAdmin would be the only thing standing between a stray write
  // and a locked-out school, and a guard on one endpoint is not a guarantee.
  if (isPermanentAdmin(teacherId != null ? teacherId : user?.id)) return true
  if (typeof user?.admin === 'boolean') return user.admin
  return ADMIN_TEACHER_NAMES.includes(String(user?.name || '').trim().toLowerCase())
}

/** The teaching groups, which live in the content document rather than core. */
async function getGroups() {
  const snap = await db.collection('appData').doc('content').get()
  return (snap.data() || {}).classGroups || []
}

/**
 * The groups a teacher holds, for their token.
 *
 * A class is the whole cohort; a group is the handful of students one teacher
 * actually takes, and that is what a code hands over. The group names its
 * teachers rather than the teacher naming their groups, so there is one place
 * to change and nothing to keep in step.
 */
function groupsForTeacher(groups, teacherId) {
  const id = String(teacherId)
  return (groups || [])
    .filter((g) => (g.teacherIds || []).map(String).includes(id))
    .map((g) => g.id)
}

/** Writes the groups back, which only this file and an admin may do. */
async function saveGroups(groups) {
  await db.collection('appData').doc('content').update({ classGroups: groups })
}

/**
 * Which groups each student is in, as the rules read it.
 *
 * One document per student, written here and by admins, never by the student.
 * It is what decides whether a teacher may open a child's work, so it lives
 * apart from the record that child's own browser rewrites all day.
 *
 * @param {Array} groups the teaching groups
 * @returns {Map<string, string[]>} student id -> group ids
 */
/** The whole shared content document: groups and courses come from it. */
async function getContent() {
  const snap = await db.collection('appData').doc('content').get()
  return snap.data() || {}
}

/**
 * Which groups a question belongs to.
 *
 * A question used to be stamped with every group its student was in. A child
 * who sits with two teachers therefore sent every question to both, and a
 * teacher opened their inbox on work set by somebody else's class. The group
 * is a property of the work, not of the child: the paper sits in a course, the
 * course belongs to a class, and the class has the groups that are taught from
 * it. The answer is those groups, narrowed to the ones this student is
 * actually in - normally exactly one.
 *
 * Where that cannot be worked out - a paper in no course, or a student in no
 * group of the class it belongs to - it falls back to the groups the student
 * is in. A question seen by a teacher who did not set it is a nuisance; a
 * question seen by nobody is the bug that hid five of one child's questions,
 * and the worse of the two.
 *
 * @param {string} studentId
 * @param {string} quizSetId the paper asked about
 * @param {object[]} groups every class group
 * @param {object[]} courses every course
 * @returns {string[]} group ids, sorted
 */
function groupsForQuestion(studentId, quizSetId, groups, courses) {
  const sid = String(studentId)
  const mine = (groups || [])
    .filter((g) => (g.studentIds || []).map(String).includes(sid))
    .map((g) => g.id)
  if (!quizSetId || !mine.length) return mine.sort()

  const course = (courses || []).find((c) =>
    (c.modules || []).some((m) => (m.quizSetIds || []).includes(quizSetId)))
  if (!course || !course.classId) return mine.sort()

  const ofThisClass = new Set((groups || [])
    .filter((g) => String(g.classId) === String(course.classId))
    .map((g) => g.id))
  const scoped = mine.filter((id) => ofThisClass.has(id))
  return (scoped.length ? scoped : mine).sort()
}

function rosterFromGroups(groups) {
  const out = new Map()
  for (const group of groups || []) {
    for (const studentId of group.studentIds || []) {
      const key = String(studentId)
      if (!out.has(key)) out.set(key, [])
      out.get(key).push(group.id)
    }
  }
  return out
}

/**
 * Writes the mapping for every student, and clears it for those in no class.
 * @returns {Promise<{written: number, cleared: number, unchanged: number}>}
 */
async function syncStudentGroups(groups, courses) {
  const wanted = rosterFromGroups(groups)
  const existing = await db.collection('studentGroups').get()
  const have = new Map(existing.docs.map((d) => [d.id, (d.get('groupIds') || []).map(String)]))
  const report = { written: 0, cleared: 0, unchanged: 0 }
  const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i])

  let batch = db.batch()
  let queued = 0
  const flush = async () => { if (queued) { await batch.commit(); batch = db.batch(); queued = 0 } }

  for (const [studentId, groupIds] of wanted) {
    const sorted = [...groupIds].sort()
    if (same(sorted, [...(have.get(studentId) || [])].sort())) { report.unchanged++; continue }
    batch.set(db.collection('studentGroups').doc(studentId), { groupIds: sorted, updatedAt: Date.now() })
    report.written++
    if (++queued >= 400) await flush()
  }
  for (const [studentId, groupIds] of have) {
    if (wanted.has(studentId) || groupIds.length === 0) continue
    batch.set(db.collection('studentGroups').doc(studentId), { groupIds: [], updatedAt: Date.now() })
    report.cleared++
    if (++queued >= 400) await flush()
  }
  await flush()

  // A question records the groups it was routed to when it was asked. Move the
  // student, or correct a roster, and that stamp is stale: the teacher who now
  // takes them cannot see the question, and the one who no longer does still
  // can. Open questions are re-stamped by the rule above; answered ones are
  // history and left alone.
  const open = await db.collection('askedQuestions').where('status', '==', 'open').get()
  let qBatch = db.batch()
  let qQueued = 0
  report.questionsRerouted = 0
  for (const d of open.docs) {
    const nowIn = groupsForQuestion(d.get('studentId'), d.get('quizSetId'), groups, courses)
    const had = (d.get('groupIds') || []).map(String).sort()
    if (nowIn.length === had.length && nowIn.every((x, i) => x === had[i])) continue
    qBatch.update(d.ref, { groupIds: nowIn })
    report.questionsRerouted++
    if (++qQueued >= 400) { await qBatch.commit(); qBatch = db.batch(); qQueued = 0 }
  }
  if (qQueued) await qBatch.commit()

  return report
}

/** Six characters, with the ones people misread left out. */
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
function newGroupCode() {
  let out = ''
  for (let i = 0; i < 6; i++) out += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)]
  return out
}

/** Resolves the caller from an `Authorization: Bearer <idToken>` header. */
async function requireAdmin(req) {
  const header = req.get('Authorization') || ''
  const idToken = header.startsWith('Bearer ') ? header.slice(7) : null
  if (!idToken) return null
  try {
    const decoded = await admin.auth().verifyIdToken(idToken)
    return decoded.role === 'teacher' && decoded.admin === true ? decoded : null
  } catch {
    return null
  }
}

/**
 * Admin actions:
 *   status              -> which teachers have a password set
 *   resetTeacher        -> clear a teacher's password (they set a new one at next sign-in)
 *   migrateCredentials  -> hash every plaintext password into credentials/ and
 *                          delete the plaintext copies from the shared core doc
 */
// ============================================================
// SIGN-UP
//
// Accounts used to be created from the browser before the user had signed in,
// which cannot work once security rules require a signed-in identity - and it
// meant the duplicate phone/email check needed every student's parent contact
// details in the browser. Creation now happens here in one step, together with
// the password, and the check runs server-side.
// ============================================================
function randomDigits(n) {
  let out = ''
  for (let i = 0; i < n; i++) out += crypto.randomInt(10)
  return out
}

const digitsOnly = (s) => String(s || '').replace(/[^\d]/g, '')

// ============================================================
// PARENT CONTACT VERIFICATION
//
// Sign-up emails a 6-digit code to the parent's email address (sent from the
// academy Gmail account over SMTP). A correct code returns a short-lived token
// that authSignup requires; the parent's mobile is then bound to the account
// alongside the verified email. Only hashes are stored, in
// contactVerifications/{sha256(email)} (no client access under the rules).
// While SMTP isn't configured, verification is switched off (status says so)
// rather than blocking every sign-up.
// ============================================================
const CODE_TTL_MS = 10 * 60 * 1000
const TOKEN_TTL_MS = 30 * 60 * 1000
const MAX_SENDS_PER_HOUR = 3
const MIN_RESEND_MS = 30 * 1000
const MAX_CODE_ATTEMPTS = 5
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex')
const normaliseEmail = (e) => {
  const v = String(e || '').trim().toLowerCase()
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? v : null
}
const verificationRef = (email) => db.collection('contactVerifications').doc(sha256(email))

/** The organisation's logo for email headers (falls back to the Avant logo). */
async function schoolLogo() {
  try {
    const orgs = (await getCore()).organisations || {}
    const url = Object.values(orgs).map((o) => o && o.logo).find((u) => typeof u === 'string' && u.startsWith('https://'))
    if (url) return url
  } catch { /* fall through to the default */ }
  return 'https://cleverspacev2.web.app/avant-logo.png'
}

function emailConfigured() {
  return !!(process.env.SMTP_USER && process.env.SMTP_PASS)
}

let _mailer = null
/** Sends one email from the academy account (Gmail SMTP by default). */
async function sendEmail(to, subject, text, html) {
  if (!_mailer) {
    const nodemailer = require('nodemailer')
    const port = Number(process.env.SMTP_PORT || 465)
    _mailer = nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'smtp.gmail.com',
      port,
      secure: port === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    })
  }
  return _mailer.sendMail({ from: `"${process.env.SMTP_FROM_NAME || 'Avant CleverSpace'}" <${process.env.SMTP_USER}>`, to, subject, text, html })
}

exports.phoneVerify = functions
  .region('australia-southeast1')
  .https.onRequest((req, res) => {
    cors(req, res, async () => {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' })
      try {
        const { action, email: rawEmail, code } = req.body || {}
        if (action === 'status') return sendJson(res, 200, { required: emailConfigured(), channel: 'email' })
        if (!emailConfigured()) return sendJson(res, 503, { error: 'Email codes are not set up yet.' })

        const email = normaliseEmail(rawEmail)
        if (!email) return sendJson(res, 400, { error: "Enter the parent's email address." })
        const ref = verificationRef(email)
        const now = Date.now()

        if (action === 'send') {
          const result = await db.runTransaction(async (tx) => {
            const cur = (await tx.get(ref)).data() || {}
            const sends = (cur.sends || []).filter((t) => now - t < 60 * 60 * 1000)
            if (sends.length && now - sends[sends.length - 1] < MIN_RESEND_MS) return { error: 'Please wait 30 seconds before asking for another code.', status: 429 }
            if (sends.length >= MAX_SENDS_PER_HOUR) return { error: 'Too many codes sent to this email. Try again in an hour.', status: 429 }
            const newCode = randomDigits(6)
            tx.set(ref, { codeHash: sha256(email + newCode), expiresAt: now + CODE_TTL_MS, attempts: 0, sends: [...sends, now], tokenHash: null, tokenExpires: 0 })
            return { code: newCode }
          })
          if (result.error) return sendJson(res, result.status, { error: result.error })
          await sendEmail(
            email,
            `Your CleverSpace code: ${result.code}`,
            `Your CleverSpace verification code is ${result.code}. It expires in 10 minutes.\n\nIf you didn't sign up a student at Avant, you can ignore this email.`,
            `<div style="font-family:Arial,sans-serif;max-width:420px;margin:auto;padding:24px;color:#1a1a2e">
              <img src="${await schoolLogo()}" alt="" width="132" style="display:block;max-width:132px;height:auto;margin:0 0 12px">
              <h2 style="margin:0 0 12px">Verify your email</h2>
              <p>Use this code to finish signing up your child on Avant CleverSpace:</p>
              <p style="font-size:32px;font-weight:700;letter-spacing:8px;background:#f3f4f6;border-radius:10px;padding:14px;text-align:center">${result.code}</p>
              <p style="color:#6b7280;font-size:13px">It expires in 10 minutes. Homework and test updates will be sent to this email. If you didn't sign up a student at Avant, you can ignore this email.</p>
            </div>`,
          )
          return sendJson(res, 200, { ok: true })
        }

        if (action === 'check') {
          const result = await db.runTransaction(async (tx) => {
            const cur = (await tx.get(ref)).data()
            if (!cur || !cur.codeHash || now > cur.expiresAt) return { error: 'That code has expired. Send a new one.', status: 400 }
            if ((cur.attempts || 0) >= MAX_CODE_ATTEMPTS) return { error: 'Too many wrong attempts. Send a new code.', status: 429 }
            if (sha256(email + String(code || '').trim()) !== cur.codeHash) {
              tx.update(ref, { attempts: (cur.attempts || 0) + 1 })
              return { error: 'That code is not right. Check the email and try again.', status: 400 }
            }
            const token = crypto.randomBytes(24).toString('hex')
            tx.update(ref, { codeHash: null, tokenHash: sha256(token), tokenExpires: now + TOKEN_TTL_MS })
            return { token }
          })
          if (result.error) return sendJson(res, result.status, { error: result.error })
          return sendJson(res, 200, { ok: true, token: result.token })
        }

        return sendJson(res, 400, { error: 'Unknown action' })
      } catch (e) {
        console.error('phoneVerify failed:', e)
        return sendJson(res, 500, { error: 'Could not send the code. Check the email address and try again.' })
      }
    })
  })

/** True if `token` proves `rawEmail` was verified recently; consumes it. */
async function consumeEmailToken(rawEmail, token) {
  const email = normaliseEmail(rawEmail)
  if (!email || !token) return false
  const ref = verificationRef(email)
  const cur = (await ref.get()).data()
  if (!cur || !cur.tokenHash || Date.now() > cur.tokenExpires || cur.tokenHash !== sha256(token)) return false
  await ref.delete()
  return true
}

/**
 * Signs a parent in with a code sent to whatever email they gave.
 *
 * There is no parent account to create and no password to keep: the address is
 * the identity and the code proves it is theirs. It need not be an address the
 * school holds - a parent may use their own, or their child's - because it is
 * not what grants access to anything. Linking a child does that, and is done
 * from the portal afterwards.
 *
 * A parent with no children linked yet still gets a session, so the portal has
 * somebody to ask.
 */
const pairingRef = (email) => db.collection('parentPairings').doc(sha256(normaliseEmail(email)))

/** At most this many parent accounts may hold one student. */
const MAX_PARENTS_PER_STUDENT = 2

/** The children of a parent, as the token and the portal need them. */
async function describeChildren(ids, core) {
  return ids
    .map((id) => ({ id, student: (core.students || {})[id] }))
    .filter(({ student }) => student && !student.archived)
    .map(({ id, student }) => ({
      id,
      name: student.name || '',
      firstName: student.firstName || '',
      lastName: student.lastName || '',
      yearGroup: student.yearGroup || '',
    }))
}

async function parentToken(email, childIds, core) {
  const uid = `parent_${sha256(email).slice(0, 32)}`
  const sessionId = await startSession(uid, 'parent')
  const token = await admin.auth().createCustomToken(uid, {
    role: 'parent',
    // The address is in the token because linking a child writes to the record
    // kept under it. Taking it from the request instead would let a signed-in
    // parent name somebody else's and write to theirs. Not called `email`,
    // which Firebase reserves.
    parentEmail: email,
    // The children travel in the token, so a rule can check a parent against a
    // child without reading a document to do it.
    children: childIds,
    orgId: childIds.map((id) => (core.students || {})[id]?.orgId).find(Boolean) || null,
    admin: false,
  })
  return { token, sessionId }
}

exports.authParent = functions
  .region('australia-southeast1')
  .https.onRequest((req, res) => {
    cors(req, res, async () => {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' })
      try {
        const email = normaliseEmail(req.body?.email)
        const token = String(req.body?.token || '')
        if (!email || !token) return sendJson(res, 400, { error: 'Missing details' })

        // One use, and only if the code was entered in the last few minutes.
        if (!(await consumeEmailToken(email, token))) {
          return sendJson(res, 401, { error: 'That code has expired. Send a new one.' })
        }

        const existing = (await pairingRef(email).get()).data() || {}
        const core = await getCore(true)
        const children = await describeChildren(
          Array.isArray(existing.children) ? existing.children : [], core)
        const session = await parentToken(email, children.map((c) => c.id), core)
        return sendJson(res, 200, { ok: true, ...session, email, children })
      } catch (e) {
        console.error('authParent failed:', e)
        return sendJson(res, 500, { error: 'Could not sign in. Try again.' })
      }
    })
  })

/**
 * Links a child to the parent asking, by the id on the student's profile.
 *
 * The id is the whole of it, so it is worth saying what stops it being handed
 * around: a student may be held by two parent accounts and no more. Two covers
 * a family, including one living apart; a third is refused, so an id that gets
 * out opens nothing once the people it belongs to have used it.
 *
 * The token carries the children, so a new one is issued and the browser signs
 * in again with it - there is no way to add a claim to a token already made.
 */
exports.parentLink = functions
  .region('australia-southeast1')
  .https.onRequest((req, res) => {
    cors(req, res, async () => {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' })
      const caller = await verifyCaller(req)
      if (!caller || caller.role !== 'parent') return sendJson(res, 403, { error: 'Parent sign-in required' })
      try {
        // From the token only. What the browser says it is does not come into it.
        const email = normaliseEmail(caller.parentEmail)
        if (!email) return sendJson(res, 401, { error: 'Sign in again to link a student.' })
        const studentId = String(req.body?.studentId || '').replace(/[^0-9]/g, '')
        if (!email || !studentId) return sendJson(res, 400, { error: 'Enter the student ID.' })

        const core = await getCore(true)
        const student = (core.students || {})[studentId]
        if (!student || student.archived) {
          return sendJson(res, 404, { error: 'No student has that ID. Check it on their profile and try again.' })
        }

        const ref = pairingRef(email)
        const mine = (await ref.get()).data() || {}
        const children = Array.isArray(mine.children) ? mine.children.slice() : []
        if (children.includes(studentId)) {
          const already = await describeChildren(children, core)
          return sendJson(res, 200, { ok: true, children: already, ...(await parentToken(email, children, core)) })
        }

        // How many parent accounts already hold this student.
        const holders = await db.collection('parentPairings')
          .where('children', 'array-contains', studentId).get()
        if (holders.size >= MAX_PARENTS_PER_STUDENT) {
          return sendJson(res, 409, {
            error: `${student.name || 'This student'} is already linked to ${MAX_PARENTS_PER_STUDENT} parent accounts. Ask their teacher if you need this changed.`,
          })
        }

        children.push(studentId)
        await ref.set({ email, children, updatedAt: Date.now(), pairedAt: mine.pairedAt || Date.now() }, { merge: true })
        const described = await describeChildren(children, core)
        return sendJson(res, 200, { ok: true, children: described, ...(await parentToken(email, children, core)) })
      } catch (e) {
        console.error('parentLink failed:', e)
        return sendJson(res, 500, { error: 'Could not link that student. Try again.' })
      }
    })
  })

/**
 * Who the signed-in parent's children are, now.
 *
 * The children ride in the token, so a portal left open all week is reading a
 * list that was true when it signed in. This re-reads the pairing and hands
 * back a fresh token: a child linked by a teacher appears, and one unlinked
 * disappears, without the parent signing in again.
 */
exports.parentRefresh = functions
  .region('australia-southeast1')
  .https.onRequest((req, res) => {
    cors(req, res, async () => {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' })
      const caller = await verifyCaller(req)
      if (!caller || caller.role !== 'parent') return sendJson(res, 403, { error: 'Parent sign-in required' })
      try {
        const email = normaliseEmail(caller.parentEmail)
        if (!email) return sendJson(res, 403, { error: 'Parent sign-in required' })
        const cur = (await pairingRef(email).get()).data() || {}
        const core = await getCore(true)
        const children = await describeChildren(
          Array.isArray(cur.children) ? cur.children : [], core)
        const session = await parentToken(email, children.map((c) => c.id), core)
        return sendJson(res, 200, { ok: true, ...session, email, children })
      } catch (e) {
        console.error('parentRefresh failed:', e)
        return sendJson(res, 500, { error: 'Could not read your children. Try again.' })
      }
    })
  })

/**
 * A teacher takes on a group by typing the code an admin gave them.
 *
 * The code is the whole of it, so it is worth saying what it opens: one group,
 * which is the handful of students an admin put in it - not the class around
 * it. A teacher who has a code for a group they do not take can see those
 * students, which is why an admin can see who holds each group, take one back,
 * and change the code.
 *
 * The groups ride in the token, so a new one is issued and the browser signs in
 * again with it; there is no adding a claim to a token already made.
 */
exports.teacherJoinClass = functions
  .region('australia-southeast1')
  .https.onRequest((req, res) => {
    cors(req, res, async () => {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' })
      const caller = await verifyCaller(req)
      if (!caller || caller.role !== 'teacher') return sendJson(res, 403, { error: 'Teacher sign-in required' })
      try {
        const code = String(req.body?.code || '').trim().toUpperCase()
        if (!code) return sendJson(res, 400, { error: 'Enter the group code.' })

        const contentRef = db.collection('appData').doc('content')
        const joined = await db.runTransaction(async (tx) => {
          const groups = ((await tx.get(contentRef)).data() || {}).classGroups || []
          const group = groups.find((g) => String(g.code || '').toUpperCase() === code)
          if (!group) return { error: 'No group has that code. Check it with your administrator.' }
          const holders = (group.teacherIds || []).map(String)
          if (holders.includes(String(caller.uid))) {
            return { groupId: group.id, name: group.name || '', already: true }
          }
          tx.update(contentRef, {
            classGroups: groups.map((g) => (g.id === group.id
              ? { ...g, teacherIds: [...holders, String(caller.uid)] }
              : g)),
          })
          return { groupId: group.id, name: group.name || '' }
        })
        if (joined.error) return sendJson(res, 404, { error: joined.error })

        const core = await getCore(true)
        const teacher = (core.teachers || {})[String(caller.uid)] || {}
        const groupIds = groupsForTeacher(await getGroups(), caller.uid)
        const sessionId = await startSession(String(caller.uid), 'teacher')
        const token = await admin.auth().createCustomToken(String(caller.uid), {
          role: 'teacher',
          orgId: teacher.orgId || null,
          admin: isAdminTeacher(teacher, caller.uid),
          groupIds,
        })
        console.info(`teacherJoinClass: ${caller.uid} took on ${joined.groupId}`)
        return sendJson(res, 200, {
          ok: true, token, sessionId, groupIds,
          groupId: joined.groupId, groupName: joined.name, already: !!joined.already,
        })
      } catch (e) {
        console.error('teacherJoinClass failed:', e)
        return sendJson(res, 500, { error: 'Could not join that class. Try again.' })
      }
    })
  })

/**
 * Which groups the signed-in teacher holds, now.
 *
 * Same reason the parent portal asks: the classes are in the token, so a
 * dashboard left open since Monday is reading Monday's list. A class taken
 * away disappears on the next load, and a token that is no longer valid signs
 * the teacher out rather than leaving somebody else's class on screen.
 */
exports.teacherRefresh = functions
  .region('australia-southeast1')
  .https.onRequest((req, res) => {
    cors(req, res, async () => {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' })
      const caller = await verifyCaller(req)
      if (!caller || caller.role !== 'teacher') return sendJson(res, 403, { error: 'Teacher sign-in required' })
      try {
        const core = await getCore(true)
        const teacher = (core.teachers || {})[String(caller.uid)]
        if (!teacher || teacher.approved === false) {
          return sendJson(res, 403, { error: 'This account is no longer active.' })
        }
        const isAdmin = isAdminTeacher(teacher, caller.uid)
        const groups = await getGroups()
        const groupIds = isAdmin ? [] : groupsForTeacher(groups, caller.uid)
        const sessionId = await startSession(String(caller.uid), 'teacher')
        const token = await admin.auth().createCustomToken(String(caller.uid), {
          role: 'teacher',
          orgId: teacher.orgId || null,
          admin: isAdmin,
          groupIds,
        })
        return sendJson(res, 200, {
          ok: true, token, sessionId, groupIds, isAdmin,
          groups: groupIds.map((id) => {
            const g = groups.find((x) => x.id === id) || {}
            return {
              id,
              name: g.name || '',
              classId: g.classId || null,
              className: (core.classes || {})[g.classId]?.name || '',
              students: (g.studentIds || []).length,
            }
          }),
        })
      } catch (e) {
        console.error('teacherRefresh failed:', e)
        return sendJson(res, 500, { error: 'Could not refresh. Try again.' })
      }
    })
  })

/**
 * Puts the group mapping back in step once a night.
 *
 * Admins keep it in step as they move students about; this is the safety net
 * for a write that failed, a browser closed mid-change, or a record edited
 * somewhere that did not know to update it. A teacher losing sight of a student
 * - or keeping sight of one who has left - should last hours at worst.
 */
exports.classRosterTick = functions
  .region('australia-southeast1')
  .pubsub.schedule('30 3 * * *')
  .timeZone('Australia/Sydney')
  .onRun(async () => {
    try {
      const content = await getContent()
      const report = await syncStudentGroups(content.classGroups || [], content.courses || [])
      if (report.written || report.cleared || report.questionsRerouted) {
        console.info(`classRosterTick: ${report.written} written, ${report.cleared} cleared, ${report.unchanged} unchanged, ${report.questionsRerouted} questions rerouted`)
      }
    } catch (e) {
      console.error('classRosterTick failed:', e)
    }
    return null
  })

/**
 * The questions waiting on the signed-in teacher.
 *
 * This is a list rather than a document, and a rule cannot decide a list: to
 * serve a query, Firestore has to satisfy itself from the query's own filters
 * that every document it could return is allowed, and "the classes on this
 * question overlap the classes in your token" is not something it can prove
 * that way. Reading one question still goes straight to Firestore, and so does
 * answering it - a rule can decide those, because there is a document in hand.
 */
exports.teacherQuestions = functions
  .region('australia-southeast1')
  .https.onRequest((req, res) => {
    cors(req, res, async () => {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' })
      const caller = await verifyCaller(req)
      if (!caller || caller.role !== 'teacher') return sendJson(res, 403, { error: 'Teacher sign-in required' })
      try {
        const groups = await getGroups()
        const found = new Map()

        if (caller.admin === true) {
          // Everything, not just what the groups route. A question from a
          // student in no group matches no group, so filtering by group would
          // hide the very ones nobody else can see.
          const snap = await db.collection('askedQuestions')
            .orderBy('askedAt', 'desc')
            .limit(300)
            .get()
          for (const d of snap.docs) found.set(d.id, { id: d.id, ...d.data() })
        } else {
          const groupIds = groupsForTeacher(groups, caller.uid)
          if (!groupIds.length) return sendJson(res, 200, { ok: true, questions: [] })
          // array-contains-any takes ten values, and a teacher may hold more.
          for (let i = 0; i < groupIds.length; i += 10) {
            const snap = await db.collection('askedQuestions')
              .where('groupIds', 'array-contains-any', groupIds.slice(i, i + 10))
              .orderBy('askedAt', 'desc')
              .limit(300)
              .get()
            for (const d of snap.docs) found.set(d.id, { id: d.id, ...d.data() })
          }
        }
        const questions = [...found.values()]
          .sort((a, b) => String(b.askedAt || '').localeCompare(String(a.askedAt || '')))
          .slice(0, 300)
        return sendJson(res, 200, { ok: true, questions })
      } catch (e) {
        console.error('teacherQuestions failed:', e)
        return sendJson(res, 500, { error: 'Could not read your questions. Try again.' })
      }
    })
  })

// ============================================================
// THE WRITING COACH
//
// A child writing a guided task gets a few turns of help: ideas to start
// with, then - every few sentences - what is working, what to look at again,
// what is still missing against the shape this kind of writing takes, and one
// thing to try next. Then, if they ask, cards to spark the next sentence.
//
// The cards are inspiration and nothing else. The child writes the sentence.
// That is the whole point: a piece assembled from an AI's sentences would be
// marked as though it were theirs, and every rubric average, exemplar and
// improvement score built on it would be a measurement of a model.
// ============================================================

const WRITING_BRIEFS = require('./writingBriefs.json')

/** The brief for a mode and form, as the client's genre file composes it. */
function briefFor(modeId, formId) {
  const mode = WRITING_BRIEFS.modes.find((m) => m.id === modeId) || WRITING_BRIEFS.modes[0]
  const form = WRITING_BRIEFS.forms.find((f) => f.id === formId)
    || WRITING_BRIEFS.forms.find((f) => f.id === 'plain')
  return { mode, form }
}

function craftMovesFor(modeId, year) {
  const band = year <= 5 ? 'lower' : 'upper'
  return (WRITING_BRIEFS.moves || []).filter((m) => m.modes.includes(modeId)
    && (m.band === 'all' || m.band === band))
}

/** The words, without the markup the editor wraps them in. */
function plainWriting(html) {
  return String(html || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/(p|div|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&[a-z]+;|&#\d+;/gi, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim()
}

/** How an eight to fourteen year old should be spoken to. */
function voiceFor(year) {
  if (year <= 4) return 'Year 3-4: very short sentences, everyday words, warm and encouraging. Never more than about 12 words in a sentence.'
  if (year <= 6) return 'Year 5-6: plain, friendly, specific. Name techniques in simple words.'
  return 'Year 7-8: direct and a little more grown up. You may name techniques properly, but stay warm.'
}

function coachPrompt({ action, brief, moves, task, draft, year, said, takenCards }) {
  const { mode, form } = brief
  const beats = mode.beats.map((b, i) => `${i + 1}. ${b.name} - ${b.lookFor}`).join('\n')
  const conventions = [...(form.furniture || []), ...(form.features || [])]
  const movesList = moves.map((m) => `- ${m.name}: ${m.child}`).join('\n')
  const alreadySaid = (said || []).length
    ? `\nYou have already told this child:\n${said.map((x) => `- ${[x.glow, x.grow, x.missing].filter(Boolean).join(' / ')}`).join('\n')}\nDo not repeat any of it. Move them on.`
    : ''
  const chosen = (takenCards || []).length
    ? `\nIdeas they have already taken: ${takenCards.join(' | ')}. Do not offer these again.`
    : ''

  const shared = `You are a writing coach for a primary school child in Australia.
Voice: ${voiceFor(year)}
You are never sarcastic, never discouraging, and you never write the child's sentences for them.

THE TASK THEY WERE SET: ${task || '(none given)'}
KIND OF WRITING: ${mode.name}${form.id === 'plain' ? '' : ` written as a ${form.name}`}
WHAT THIS KIND OF WRITING DOES: ${mode.job}
WHO READS IT: ${form.audience}
HOW IT SHOULD SOUND: ${form.register}
USUALLY WRITTEN IN: ${mode.person} person, ${mode.tense} tense
THE STAGES IT SHOULD PASS THROUGH:
${beats}
${conventions.length ? `THINGS THIS FORM MUST CARRY: ${conventions.join('; ')}` : ''}
COMMON MISTAKES IN THIS KIND OF WRITING: ${(mode.pitfalls || []).concat(form.pitfalls || []).join('; ')}
TECHNIQUES YOU MAY SUGGEST BY NAME:
${movesList}${alreadySaid}${chosen}`

  if (action === 'brainstorm') {
    return `${shared}

The child has not started yet. Offer FOUR different ways in - different angles, not four versions of one idea. Each is a spark for them to write in their own words, never a finished sentence to copy.

Reply as JSON only:
{"text":"one friendly line introducing the ideas","cards":[{"id":"a","move":"the technique name or empty","text":"the idea, 12 words or fewer, as a thing to write about - NOT a sentence to copy"}]}`
  }

  if (action === 'suggest') {
    return `${shared}

WHAT THEY HAVE WRITTEN SO FAR:
"""
${plainWriting(draft).slice(0, 6000)}
"""

Offer THREE sparks for what could come next. Each is a direction or a technique to try, in their own words - never a sentence to copy out.

Reply as JSON only:
{"text":"one short line","cards":[{"id":"a","move":"technique name or empty","text":"what they could do next, 12 words or fewer"}]}`
  }

  return `${shared}

WHAT THEY HAVE WRITTEN SO FAR:
"""
${plainWriting(draft).slice(0, 6000)}
"""

Give them one turn of coaching, in four parts:
- glow: what is genuinely working, naming the technique if you can. Be specific - quote three or four of their own words back.
- grow: ONE thing to look at again in what they have already written. One only.
- missing: which stage from the list above has not happened yet, said plainly. If every stage is there, say what would deepen it instead.
- next: one concrete thing to do in the next sentence or two.
- beatsMet: the ids of the stages you can see in their writing so far, from this list: ${mode.beats.map((b) => b.id).join(', ')}

Never rewrite their sentences. Never give them a sentence to copy. Keep each part to one sentence.

Reply as JSON only:
{"glow":"...","grow":"...","missing":"...","next":"...","beatsMet":["id"]}`
}

// Served through a Hosting rewrite at /api/coach, the way the Claude proxy is.
// A function called straight from the browser has to be invokable by anyone,
// and this project no longer grants that to new functions by default - the
// browser got a 401 from Google before the request ever reached this code.
// Behind Hosting there is nothing to grant, and the path is same-origin.
exports.writingCoach = functions
  .https.onRequest((req, res) => {
    cors(req, res, async () => {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' })
      const caller = await verifyCaller(req)
      if (!caller) return sendJson(res, 403, { error: 'Sign in required' })

      try {
        const action = ['brainstorm', 'evaluate', 'suggest'].includes(req.body?.action)
          ? req.body.action : 'evaluate'
        const year = Math.min(8, Math.max(3, Number(req.body?.year) || 5))
        const brief = briefFor(String(req.body?.modeId || ''), String(req.body?.formId || ''))
        const moves = craftMovesFor(brief.mode.id, year)

        const allowance = await withinAiAllowance(caller)
        if (!allowance.ok) {
          return sendJson(res, 429, { error: "That's all the writing help available today. It comes back tomorrow." })
        }

        const prompt = coachPrompt({
          action,
          brief,
          moves,
          task: String(req.body?.task || '').slice(0, 2000),
          draft: String(req.body?.draft || '').slice(0, 20000),
          year,
          said: Array.isArray(req.body?.said) ? req.body.said.slice(-3) : [],
          takenCards: Array.isArray(req.body?.takenCards) ? req.body.takenCards.slice(-6) : [],
        })

        const out = await callClaude({
          model: 'claude-haiku-4-5-20251001',
          max_tokens: 700,
          messages: [{ role: 'user', content: prompt }],
        })
        if (out.status !== 200) {
          console.warn('writingCoach: Claude replied', out.status, out.body.slice(0, 200))
          return sendJson(res, 502, { error: 'The coach is busy. Try again in a moment.' })
        }

        const reply = JSON.parse(out.body)
        const text = (reply.content || []).map((c) => c.text || '').join('')
        const parsed = parseCoachJson(text)
        if (!parsed) {
          console.warn('writingCoach: could not read the reply:', text.slice(0, 200))
          return sendJson(res, 502, { error: 'The coach got muddled. Try again in a moment.' })
        }

        const turn = {
          id: `${action}-${Date.now()}`,
          kind: action,
          at: new Date().toISOString(),
          ...(parsed.text ? { text: String(parsed.text).slice(0, 400) } : {}),
          ...(parsed.glow ? { glow: String(parsed.glow).slice(0, 400) } : {}),
          ...(parsed.grow ? { grow: String(parsed.grow).slice(0, 400) } : {}),
          ...(parsed.missing ? { missing: String(parsed.missing).slice(0, 400) } : {}),
          ...(parsed.next ? { next: String(parsed.next).slice(0, 400) } : {}),
          ...(Array.isArray(parsed.beatsMet)
            ? { beatsMet: parsed.beatsMet.filter((b) => brief.mode.beats.some((x) => x.id === b)) }
            : {}),
          ...(Array.isArray(parsed.cards)
            ? {
              cards: parsed.cards.slice(0, 4).map((c, i) => ({
                id: String(c.id || i),
                move: String(c.move || '').slice(0, 40),
                text: String(c.text || '').slice(0, 160),
              })).filter((c) => c.text),
            }
            : {}),
        }
        return sendJson(res, 200, { ok: true, turn })
      } catch (e) {
        console.error('writingCoach failed:', e)
        return sendJson(res, 500, { error: 'The coach is having a rest. Try again in a moment.' })
      }
    })
  })

/** A model asked for JSON sometimes wraps it in a sentence or a code fence. */
function parseCoachJson(text) {
  const attempt = (raw) => { try { return JSON.parse(raw) } catch { return null } }
  const direct = attempt(text)
  if (direct) return direct
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/)
  if (fenced) { const got = attempt(fenced[1]); if (got) return got }
  const braced = text.match(/\{[\s\S]*\}/)
  if (braced) { const got = attempt(braced[0]); if (got) return got }
  return null
}

exports.authSignup = functions
  .region('australia-southeast1')
  .https.onRequest((req, res) => {
    cors(req, res, async () => {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' })
      try {
        const { role, name, password, profile } = req.body || {}
        const cleanName = String(name || '').trim()
        if (!['student', 'teacher'].includes(role)) return sendJson(res, 400, { error: 'Invalid role' })
        // A teacher account reaches every student's work, so it is issued, not
        // requested: an admin creates it and hands over the password. Leaving
        // this open meant anyone could queue an approval against the school.
        if (role === 'teacher') {
          return sendJson(res, 403, { error: 'Teacher accounts are created by your administrator.' })
        }
        if (cleanName.length < 1 || cleanName.length > 40) return sendJson(res, 400, { error: 'Please enter a nickname.' })
        if (!password || String(password).length < 1) return sendJson(res, 400, { error: 'Enter a password.' })

        let emailVerified = false
        if (role === 'student') {
          const p = profile || {}
          if (!normaliseAuMobile(p.parentPhone)) return sendJson(res, 400, { error: "Enter the parent's mobile number (04XX XXX XXX)." })
          if (emailConfigured()) {
            emailVerified = await consumeEmailToken(p.parentEmail, p.verifyToken)
            if (!emailVerified) return sendJson(res, 400, { error: "Please verify the parent's email again." })
          }
        }

        const coreRef = db.collection('appData').doc('core')
        const existingContacts = role === 'student'
          ? (await db.collection('studentContacts').get()).docs.map((d) => d.data())
          : []
        const created = await db.runTransaction(async (tx) => {
          const core = (await tx.get(coreRef)).data() || {}
          const bucketName = role === 'teacher' ? 'teachers' : 'students'
          const bucket = core[bucketName] || {}
          const lower = cleanName.toLowerCase()
          if (Object.values(bucket).some((u) => String(u.name || '').toLowerCase() === lower)) {
            return { error: 'That nickname is already taken.', status: 409 }
          }

          let id
          do { id = randomDigits(8) } while (bucket[id])
          const orgs = core.organisations || {}
          const updates = []

          if (role === 'student') {
            const p = profile || {}
            const phone = digitsOnly(p.parentPhone)
            const email = String(p.parentEmail || '').trim().toLowerCase()
            for (const s of [...existingContacts, ...Object.values(core.students || {})]) {
              if (phone && digitsOnly(s.parentPhone) === phone) {
                return { error: 'This phone number is already registered to another student.', status: 409 }
              }
              if (email && String(s.parentEmail || '').trim().toLowerCase() === email) {
                return { error: 'This email is already registered to another student.', status: 409 }
              }
            }
            // Mirrors getFirstOrg(): prefer an org that has a live teacher.
            const orgEntry = Object.entries(orgs).find(([, o]) => o.teacherId && (core.teachers || {})[o.teacherId]) || Object.entries(orgs)[0]
            updates.push(new admin.firestore.FieldPath('students', id), {
              name: cleanName,
              orgId: orgEntry ? orgEntry[0] : null,
              coinsSpent: 0,
              tokens: 0,
              approved: false,
              firstName: String(p.firstName || '').trim(),
              lastName: String(p.lastName || '').trim(),
              yearGroup: p.yearGroup || '',
              schoolName: String(p.schoolName || '').trim(),
            })
          } else {
            let orgId = Object.keys(orgs)[0]
            if (!orgId) {
              do { orgId = randomDigits(6) } while (orgs[orgId])
              updates.push(new admin.firestore.FieldPath('organisations', orgId), { name: 'My Organisation', teacherId: id })
            }
            updates.push(new admin.firestore.FieldPath('teachers', id), { name: cleanName, orgId, approved: false, admin: false })
          }

          tx.update(coreRef, ...updates)
          return { id }
        })

        if (created.error) return sendJson(res, created.status, { error: created.error })
        _core = null // the cached core no longer contains the new account

        await credentialRef(role, created.id).set({ password: hashPassword(password), updatedAt: Date.now() })
        if (role === 'student') {
          const p = profile || {}
          await contactRef(created.id).set({
            parentPhone: String(p.parentPhone || '').trim(),
            parentEmail: String(p.parentEmail || '').trim(),
            // The mobile is bound to the account alongside the verified email; it
            // is not itself proven reachable until a text is delivered to it.
            emailVerified,
            ...(emailVerified ? { emailVerifiedAt: Date.now() } : {}),
            phoneVerified: false,
            updatedAt: Date.now(),
          })
        }

        if (role === 'teacher') {
          return sendJson(res, 200, { ok: true, pendingApproval: true })
        }
        const sessionId = await startSession(created.id, 'student')
        const token = await admin.auth().createCustomToken(String(created.id), { role: 'student', orgId: null, admin: false })
        return sendJson(res, 200, { ok: true, token, sessionId, isAdmin: false, user: { id: created.id, name: cleanName, approved: false } })
      } catch (e) {
        console.error('authSignup failed:', e)
        return sendJson(res, 500, { error: 'Sign-up failed' })
      }
    })
  })

exports.authAdmin = functions
  .region('australia-southeast1')
  .runWith({ timeoutSeconds: 120 })
  .https.onRequest((req, res) => {
    cors(req, res, async () => {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' })
      const caller = await requireAdmin(req)
      if (!caller) return sendJson(res, 403, { error: 'Admin only' })
      try {
        const { action, teacherId } = req.body || {}
        const coreRef = db.collection('appData').doc('core')

        if (action === 'status') {
          const core = (await coreRef.get()).data() || {}
          const teachers = core.teachers || {}
          const out = {}
          await Promise.all(Object.keys(teachers).map(async (id) => {
            const { stored } = await readCredential('teacher', { id, ...teachers[id] })
            out[id] = !!stored
          }))
          return sendJson(res, 200, { ok: true, hasPassword: out })
        }

        if (action === 'approveTeacher') {
          if (!teacherId) return sendJson(res, 400, { error: 'teacherId required' })
          await coreRef.update(new admin.firestore.FieldPath('teachers', String(teacherId), 'approved'), true)
          _core = null
          return sendJson(res, 200, { ok: true })
        }

        if (action === 'resetTeacher') {
          if (!teacherId) return sendJson(res, 400, { error: 'teacherId required' })
          // Guarded for the same reason as the demotion, and it is the worse
          // of the two: this deletes the credential rather than the flag, so
          // the account cannot be signed into at all - and an account with no
          // credential is claimed by the next person to type that name, which
          // is the fault setTeacherPassword was written to stop. Use
          // setTeacherPassword on this account instead; it replaces the
          // password without leaving a gap.
          if (isPermanentAdmin(teacherId)) {
            return sendJson(res, 400, {
              error: 'That account runs the platform. Set a new password for it instead of resetting it.',
            })
          }
          await credentialRef('teacher', teacherId).delete()
          await coreRef.update(new admin.firestore.FieldPath('teachers', String(teacherId), 'password'), admin.firestore.FieldValue.delete())
            .catch(() => { /* no legacy field */ })
          return sendJson(res, 200, { ok: true })
        }

        if (action === 'resetPlatform') {
          if (req.body?.confirm !== RESET_PHRASE) return sendJson(res, 400, { error: `Send confirm: "${RESET_PHRASE}"` })
          const report = await resetPlatform(caller.uid)
          return sendJson(res, 200, { ok: true, report })
        }

        if (action === 'backfillQuizStats') {
          // Writes quizStats for every existing homework and checkpoint attempt,
          // for attempts made before checkpoint stats were recorded.
          const snap = await db.collection('studentData').get()
          let written = 0
          let batch = db.batch()
          let inBatch = 0
          for (const d of snap.docs) {
            const data = d.data() || {}
            const all = [
              ...(Array.isArray(data.homeworkAttempts) ? data.homeworkAttempts : []),
              ...(Array.isArray(data.quizAttempts) ? data.quizAttempts : []).map((a) => ({ ...a, quizSetId: a.quizId })),
            ]
            for (const a of all) {
              if (!a || !a.quizSetId) continue
              const total = Number(a.total) || 0
              const score = Number(a.score) || 0
              batch.set(db.collection('quizStats').doc(a.quizSetId).collection('attempts').doc(d.id), {
                studentId: d.id, score, total, pct: total > 0 ? (score / total) * 100 : 0,
                seconds: Math.round((a.questionTimes || []).reduce((n, t) => n + (Number(t) || 0), 0)),
                questionTimes: (a.questionTimes || []).map((t) => Math.round(Number(t) || 0)),
                questionCorrect: (a.questionCorrect || []).map((v) => (v === 1 || v === 0 ? v : null)),
                date: a.date || null, term: a.term || null, orgId: a.orgId || null,
              })
              written++
              if (++inBatch === 400) { await batch.commit(); batch = db.batch(); inBatch = 0 }
            }
          }
          if (inBatch) await batch.commit()
          return sendJson(res, 200, { ok: true, written })
        }

        if (action === 'backfillArchive') {
          // Rebuilds the archive copies that never landed.
          //
          // A hand-in writes two places: the student's own record, and the
          // archive. The archive write used to be started and forgotten, so a
          // tab closed in the same breath as submitting left the paper with no
          // archived copy - four of one student's were missing, including a
          // 44/46. The rules make the archive immutable and let only the
          // student create their own copy, which is as it should be, so this
          // side is the only one that can put a lost one back.
          //
          // An existing copy is never touched. Answers are copied across
          // verbatim: both collections store them in the same wrapped form, so
          // nothing needs unwrapping and nothing can be mangled on the way.
          const dry = req.body?.dry !== false
          const [people, filed, app, quizMeta] = await Promise.all([
            db.collection('studentData').get(),
            db.collection('submissions').select().get(),
            getAppData(),
            getQuizMeta(),
          ])
          const have = new Set(filed.docs.map((d) => d.id))
          const found = []
          let batch = db.batch()
          let inBatch = 0
          for (const d of people.docs) {
            const studentId = d.id
            const data = d.data() || {}
            const student = (app.students || {})[studentId]
            for (const [key, kind] of [['homeworkAttempts', 'homework'], ['homeworkRedos', 'redo']]) {
              for (const a of (Array.isArray(data[key]) ? data[key] : [])) {
                if (!a || !a.id || have.has(a.id)) continue
                const record = {
                  id: a.id,
                  kind,
                  studentId: String(studentId),
                  studentName: student?.name || '',
                  quizSetId: a.quizSetId || '',
                  quizTitle: quizMeta.get(a.quizSetId)?.title || '',
                  answers: a.answers || [],
                  questionTimes: a.questionTimes || [],
                  score: Number(a.score) || 0,
                  total: Number(a.total) || 0,
                  date: a.date || '',
                  term: a.term || null,
                  orgId: a.orgId || null,
                  screenLeaves: Number(a.screenLeaves) || 0,
                  lockedOut: !!a.lockedOut,
                  archivedAt: a.date || '',
                  // Said on the record, because this copy was rebuilt rather
                  // than filed at the time: the answer key the paper was
                  // marked against is not recoverable from the student's own
                  // record, so it is not here either.
                  backfilled: true,
                  backfillNote: 'Rebuilt from the student record; the original archive write was lost.',
                }
                found.push({
                  id: a.id, studentName: record.studentName, quizSetId: record.quizSetId,
                  score: record.score, total: record.total, date: record.date, kind,
                })
                if (!dry) {
                  batch.set(db.collection('submissions').doc(a.id), record)
                  if (++inBatch === 300) { await batch.commit(); batch = db.batch(); inBatch = 0 }
                }
              }
            }
          }
          if (!dry && inBatch) await batch.commit()
          return sendJson(res, 200, { ok: true, dry, alreadyFiled: have.size, count: found.length, papers: found })
        }

        if (action === 'restoreFromArchive') {
          // Puts a student's archived papers back into their own record.
          //
          // The mirror of backfillArchive above. That one rebuilds the archive
          // from the student document; this one rebuilds the student document
          // from the archive, which is the direction that matters on the day a
          // record is lost. On 22 Nov a Year 4 student's document was
          // overwritten with every work array empty while 30 of her papers sat
          // in the archive, and there was no way to put them back.
          //
          // Two safeguards, because this writes to a live child's record:
          //
          //   - what to add is decided by restorePlan, which is pure and
          //     tested, so the duplicate and wrong-field cases are covered
          //     without touching the database;
          //   - the document as it stands is copied to studentBackups BEFORE
          //     anything is written, so this is itself undoable.
          //
          // Dry by default, like every other action here that writes.
          const { restorePlan } = require('./archiveRestore')
          const studentId = String(req.body?.studentId || '').trim()
          const dry = req.body?.dry !== false
          if (!studentId) return sendJson(res, 400, { error: 'Which student? Pass studentId.' })

          const ref = db.collection('studentData').doc(studentId)
          const [snap, filed] = await Promise.all([
            ref.get(),
            db.collection('submissions').where('studentId', '==', studentId).get(),
          ])
          const current = snap.exists ? (snap.data() || {}) : {}
          const submissions = filed.docs.map((d) => d.data() || {})
          const plan = restorePlan(current, submissions)

          const report = {
            ok: true,
            dry,
            studentId,
            documentExists: snap.exists,
            archived: submissions.length,
            willRestore: plan.restored.length,
            into: Object.fromEntries(Object.entries(plan.adds).map(([f, a]) => [f, a.length])),
            papers: plan.restored,
            skipped: plan.skipped,
            unknown: plan.unknown,
          }
          if (dry || !plan.restored.length) return sendJson(res, 200, { ...report, backup: null })

          // The backup first, and awaited on its own: a restore that could not
          // record what it was about to change must not go ahead.
          const backupId = `${studentId}-${new Date().toISOString().replace(/[:.]/g, '-')}`
          await db.collection('studentBackups').doc(backupId).set({
            studentId,
            takenAt: admin.firestore.FieldValue.serverTimestamp(),
            reason: 'before restoreFromArchive',
            by: caller.uid || caller.name || 'admin',
            documentExisted: snap.exists,
            document: current,
          })

          // The arrays are written whole rather than with arrayUnion, so the
          // result is exactly what restorePlan decided and nothing arrives
          // from a concurrent save in between.
          const fields = {}
          for (const [field, additions] of Object.entries(plan.adds)) {
            const was = Array.isArray(current[field]) ? current[field] : []
            fields[field] = [...was, ...additions]
          }
          await ref.set(fields, { merge: true })
          return sendJson(res, 200, { ...report, backup: backupId })
        }

        if (action === 'syncStudentGroups') {
          const content = await getContent()
          const report = await syncStudentGroups(content.classGroups || [], content.courses || [])
          return sendJson(res, 200, { ok: true, ...report })
        }

        if (action === 'groupHolders') {
          // Who can see each group, so "why is she looking at my students" has
          // an answer that is looked up rather than guessed at.
          const core = await getCore(true)
          const groups = await getGroups()
          return sendJson(res, 200, {
            ok: true,
            // Everyone who could be given a group, so the picker that hands
            // one over has a list to pick from.
            allTeachers: Object.entries(core.teachers || {})
              .filter(([, t]) => !t.archived)
              .map(([id, t]) => ({ id, name: t.name || '(unnamed)' }))
              .sort((a, b) => a.name.localeCompare(b.name)),
            groups: groups.map((g) => ({
              id: g.id,
              classId: g.classId || null,
              className: (core.classes || {})[g.classId]?.name || '',
              name: g.name || '',
              code: g.code || null,
              students: (g.studentIds || []).length,
              teachers: (g.teacherIds || []).map((tid) => ({
                id: tid, name: (core.teachers || {})[tid]?.name || '(deleted)',
              })),
            })),
          })
        }

        if (action === 'setGroupCode') {
          // Gives a group a code, or a new one. Changing it does not turn out
          // the teachers already holding it - `removeTeacherFromGroup` does
          // that - it only stops the old code letting anybody else in.
          const groupId = String(req.body?.groupId || '')
          if (!groupId) return sendJson(res, 400, { error: 'groupId required' })
          const groups = await getGroups()
          if (!groups.some((g) => g.id === groupId)) return sendJson(res, 404, { error: 'No such group.' })
          const taken = new Set(groups.map((g) => String(g.code || '').toUpperCase()).filter(Boolean))
          let code
          do { code = newGroupCode() } while (taken.has(code))
          await saveGroups(groups.map((g) => (g.id === groupId ? { ...g, code } : g)))
          return sendJson(res, 200, { ok: true, groupId, code })
        }

        if (action === 'backfillGroupCodes') {
          // Every group that has no code gets one, and every group gets the
          // list of teachers holding it, empty until somebody types the code.
          const groups = await getGroups()
          const taken = new Set(groups.map((g) => String(g.code || '').toUpperCase()).filter(Boolean))
          const report = []
          const next = groups.map((g) => {
            const out = { ...g }
            if (!out.code) {
              let code
              do { code = newGroupCode() } while (taken.has(code))
              taken.add(code)
              out.code = code
              report.push({ id: g.id, name: g.name || '', code })
            }
            if (!Array.isArray(out.teacherIds)) out.teacherIds = []
            return out
          })
          await saveGroups(next)
          return sendJson(res, 200, { ok: true, coded: report })
        }

        if (action === 'addTeacherToGroup') {
          // Hands a group over without the code. The code exists so a teacher
          // can take a class on themselves, which is right when an admin is
          // handing out codes at the start of term and wrong when one person
          // is setting the whole thing up: there was a way to take a group off
          // a teacher and no way to put one on.
          //
          // Their token names the groups they hold and is minted at sign-in,
          // so a teacher already signed in would not see the new group until
          // it expired. The session goes, the same as when a group is taken
          // away, and the next sign-in names it.
          const groupId = String(req.body?.groupId || '')
          if (!groupId || !teacherId) return sendJson(res, 400, { error: 'groupId and teacherId required' })
          const core = await getCore(true)
          if (!(core.teachers || {})[String(teacherId)]) {
            return sendJson(res, 404, { error: 'No such teacher.' })
          }
          const groups = await getGroups()
          const group = groups.find((g) => g.id === groupId)
          if (!group) return sendJson(res, 404, { error: 'No such group.' })
          const holders = (group.teacherIds || []).map(String)
          if (holders.includes(String(teacherId))) {
            return sendJson(res, 200, { ok: true, already: true, holders: holders.length })
          }
          const next = [...holders, String(teacherId)]
          await saveGroups(groups.map((g) => (g.id === groupId ? { ...g, teacherIds: next } : g)))
          await db.collection('sessions').doc(String(teacherId)).delete().catch(() => {})
          await admin.auth().revokeRefreshTokens(String(teacherId)).catch(() => {})
          console.info(`addTeacherToGroup: ${teacherId} given ${groupId}`)
          return sendJson(res, 200, { ok: true, holders: next.length })
        }

        if (action === 'removeTeacherFromGroup') {
          // Takes a group back. Their token names it until it expires, so the
          // sign-in behind it goes: the dashboard asks what they hold on its
          // next load and is told this group is not theirs.
          const groupId = String(req.body?.groupId || '')
          if (!groupId || !teacherId) return sendJson(res, 400, { error: 'groupId and teacherId required' })
          const groups = await getGroups()
          const group = groups.find((g) => g.id === groupId)
          if (!group) return sendJson(res, 404, { error: 'No such group.' })
          const left = (group.teacherIds || []).map(String).filter((id) => id !== String(teacherId))
          await saveGroups(groups.map((g) => (g.id === groupId ? { ...g, teacherIds: left } : g)))
          await db.collection('sessions').doc(String(teacherId)).delete().catch(() => {})
          await admin.auth().revokeRefreshTokens(String(teacherId)).catch(() => {})
          return sendJson(res, 200, { ok: true, remaining: left.length })
        }

        if (action === 'dropStudentClasses') {
          // The mapping the rules read is studentGroups now. These were written
          // this morning and nothing reads them; a client cannot delete them,
          // because the rules no longer name the collection at all.
          const stale = await db.collection('studentClasses').get()
          let batch = db.batch()
          let queued = 0
          for (const d of stale.docs) {
            batch.delete(d.ref)
            if (++queued >= 400) { await batch.commit(); batch = db.batch(); queued = 0 }
          }
          if (queued) await batch.commit()
          return sendJson(res, 200, { ok: true, deleted: stale.size })
        }

        if (action === 'dropClassCodes') {
          // The code lived on the class for an afternoon. A class is the whole
          // cohort; what a teacher takes is a group inside it.
          const core = await getCore(true)
          const updates = []
          for (const [id, cls] of Object.entries(core.classes || {})) {
            if (cls.code !== undefined) {
              updates.push(new admin.firestore.FieldPath('classes', id, 'code'),
                admin.firestore.FieldValue.delete())
            }
            if (cls.teacherIds !== undefined) {
              updates.push(new admin.firestore.FieldPath('classes', id, 'teacherIds'),
                admin.firestore.FieldValue.delete())
            }
          }
          if (updates.length) await coreRef.update(...updates)
          _core = null
          return sendJson(res, 200, { ok: true, cleared: updates.length / 2 })
        }

        if (action === 'createTeacher') {
          // The whole account, made in one go: a name, a password to hand over,
          // and no approval queue. The password is set here rather than left
          // empty because an account with no credential is claimed by whoever
          // signs in with that name first.
          const teacherName = String(req.body?.teacherName || '').trim()
          const password = String(req.body?.password || '')
          if (!teacherName) return sendJson(res, 400, { error: 'Enter a name for the teacher.' })
          if (password.length < 6) return sendJson(res, 400, { error: 'The password needs at least 6 characters.' })

          const made = await db.runTransaction(async (tx) => {
            const core = (await tx.get(coreRef)).data() || {}
            const teachers = core.teachers || {}
            const lower = teacherName.toLowerCase()
            if (Object.values(teachers).some((t) => String(t.name || '').toLowerCase() === lower)) {
              return { error: 'A teacher with that name already exists.' }
            }
            if (Object.values(core.students || {}).some((u) => String(u.name || '').toLowerCase() === lower)) {
              return { error: 'A student already signs in with that name.' }
            }
            let id
            do { id = randomDigits(8) } while (teachers[id])
            const orgs = core.organisations || {}
            const orgId = Object.entries(orgs)
              .find(([, org]) => org.teacherId && teachers[org.teacherId])?.[0]
              || Object.keys(orgs)[0] || null
            tx.update(coreRef, new admin.firestore.FieldPath('teachers', id), {
              name: teacherName,
              orgId,
              approved: true,
              admin: false,
              createdAt: Date.now(),
              createdBy: caller.uid,
            })
            return { id, orgId }
          })
          if (made.error) return sendJson(res, 409, { error: made.error })
          _core = null
          await credentialRef('teacher', made.id).set({ password: hashPassword(password), updatedAt: Date.now() })
          console.info(`createTeacher: ${caller.uid} created ${made.id} (${teacherName})`)
          return sendJson(res, 200, { ok: true, teacher: { id: made.id, name: teacherName, orgId: made.orgId } })
        }

        if (action === 'setTeacherPassword') {
          // Replaces the password outright. The old reset deleted the record
          // instead, which left the account to be claimed by the next person
          // to type that name.
          const password = String(req.body?.password || '')
          if (!teacherId) return sendJson(res, 400, { error: 'teacherId required' })
          if (password.length < 6) return sendJson(res, 400, { error: 'The password needs at least 6 characters.' })
          await credentialRef('teacher', teacherId).set({ password: hashPassword(password), updatedAt: Date.now() })
          await db.collection('sessions').doc(String(teacherId)).delete().catch(() => {})
          await admin.auth().revokeRefreshTokens(String(teacherId)).catch(() => {})
          return sendJson(res, 200, { ok: true })
        }

        if (action === 'setTeacherAdmin') {
          // Promotes or demotes. Demoting takes effect on their next sign-in
          // unless the sign-in behind the open session goes with it.
          const makeAdmin = req.body?.admin === true
          if (!teacherId) return sendJson(res, 400, { error: 'teacherId required' })
          if (!makeAdmin && String(teacherId) === String(caller.uid)) {
            return sendJson(res, 400, { error: 'You cannot take admin away from yourself.' })
          }
          // The school's own account. Refused here as well as ignored in
          // isAdminTeacher, so the answer says what happened rather than
          // reporting success and quietly changing nothing.
          if (!makeAdmin && isPermanentAdmin(teacherId)) {
            return sendJson(res, 400, { error: 'That account runs the platform and cannot be demoted.' })
          }
          await coreRef.update(new admin.firestore.FieldPath('teachers', String(teacherId), 'admin'), makeAdmin)
          _core = null
          await db.collection('sessions').doc(String(teacherId)).delete().catch(() => {})
          await admin.auth().revokeRefreshTokens(String(teacherId)).catch(() => {})
          console.info(`setTeacherAdmin: ${caller.uid} set ${teacherId} admin=${makeAdmin}`)
          return sendJson(res, 200, { ok: true })
        }

        if (action === 'backfillTeacherAdmin') {
          // One-off: writes the flag every account is judged by from here on,
          // so nobody's standing rests on their name any more.
          const core = await getCore(true)
          const teachers = core.teachers || {}
          const updates = []
          const report = []
          for (const [id, t] of Object.entries(teachers)) {
            if (typeof t.admin === 'boolean') continue
            const flag = ADMIN_TEACHER_NAMES.includes(String(t.name || '').trim().toLowerCase())
            updates.push(new admin.firestore.FieldPath('teachers', id, 'admin'), flag)
            report.push({ id, name: t.name || '', admin: flag })
          }
          if (updates.length) await coreRef.update(...updates)
          _core = null
          return sendJson(res, 200, { ok: true, updated: report })
        }

        if (action === 'aiUsageToday') {
          // What has been spent on AI today, and by whom. The counter is
          // closed to every client - a counter a student can reach is not a
          // counter - so this is the only window onto it.
          const day = String(req.body?.day || new Date().toISOString().slice(0, 10))
          const snap = await db.collection('aiUsage').get()
          const core = await getCore(true)
          const nameOf = (uid) => (core.students || {})[uid]?.name
            || (core.teachers || {})[uid]?.name
            || (String(uid).startsWith('parent_') ? 'a parent' : uid)
          const rows = snap.docs
            .filter((d) => d.get('day') === day)
            .map((d) => ({
              uid: d.id.replace(`_${day}`, ''),
              who: nameOf(d.id.replace(`_${day}`, '')),
              role: d.get('role') || '',
              calls: d.get('calls') || 0,
            }))
            .sort((a, b) => b.calls - a.calls)
          return sendJson(res, 200, {
            ok: true, day, limits: DAILY_CALLS,
            total: rows.reduce((n, r) => n + r.calls, 0), rows,
          })
        }

        if (action === 'parentsOf') {
          // Who can see this student's work, so a teacher can answer "why can
          // my ex-husband see this" without guessing.
          const studentId = String(req.body?.studentId || '')
          if (!studentId) return sendJson(res, 400, { error: 'studentId required' })
          const holders = await db.collection('parentPairings')
            .where('children', 'array-contains', studentId).get()
          return sendJson(res, 200, {
            ok: true,
            parents: holders.docs.map((d) => ({ email: d.get('email') || '', since: d.get('pairedAt') || null })),
          })
        }

        if (action === 'linkParent') {
          // A teacher setting a parent up, for the ones who will not manage it
          // themselves. Same cap as a parent linking themselves - two accounts
          // to a student - so this is a convenience, not a way round it.
          const studentId = String(req.body?.studentId || '')
          const parentEmail = normaliseEmail(req.body?.parentEmail)
          if (!studentId || !parentEmail) return sendJson(res, 400, { error: 'studentId and parentEmail required' })
          const core = await getCore(true)
          const student = (core.students || {})[studentId]
          if (!student || student.archived) return sendJson(res, 404, { error: 'No student has that ID.' })
          const holders = await db.collection('parentPairings')
            .where('children', 'array-contains', studentId).get()
          const alreadyMine = holders.docs.some((d) => normaliseEmail(d.get('email')) === parentEmail)
          if (!alreadyMine && holders.size >= MAX_PARENTS_PER_STUDENT) {
            return sendJson(res, 409, { error: `Already linked to ${MAX_PARENTS_PER_STUDENT} parent accounts.` })
          }
          const ref = pairingRef(parentEmail)
          const cur = (await ref.get()).data() || {}
          const children = Array.isArray(cur.children) ? cur.children.slice() : []
          if (!children.includes(studentId)) children.push(studentId)
          await ref.set({ email: parentEmail, children, updatedAt: Date.now(), pairedAt: cur.pairedAt || Date.now() }, { merge: true })
          return sendJson(res, 200, { ok: true, children })
        }

        if (action === 'unlinkParent') {
          // Takes a student away from one parent account. The cap is two, so
          // without this a wrong link could never be undone by anybody.
          const studentId = String(req.body?.studentId || '')
          const parentEmail = normaliseEmail(req.body?.parentEmail)
          if (!studentId || !parentEmail) return sendJson(res, 400, { error: 'studentId and parentEmail required' })
          const ref = pairingRef(parentEmail)
          const cur = (await ref.get()).data()
          if (!cur) return sendJson(res, 404, { error: 'No parent account for that address.' })
          const left = (cur.children || []).filter((id) => id !== studentId)
          await ref.set({ children: left, updatedAt: Date.now() }, { merge: true })
          // A token already issued names the child until it expires, so the
          // sign-in behind it is revoked: the browser cannot renew, the portal
          // asks the server for its children and is told there are none, and
          // the hour an unexpired token has left is the whole of the window.
          const parentUid = `parent_${sha256(parentEmail).slice(0, 32)}`
          await db.collection('sessions').doc(parentUid).delete().catch(() => {})
          await admin.auth().revokeRefreshTokens(parentUid).catch((e) => {
            console.warn(`unlinkParent: could not revoke ${parentUid}:`, e?.message || e)
          })
          return sendJson(res, 200, { ok: true, remaining: left.length })
        }

        if (action === 'viewAsParent') {
          // A token for an existing parent account, so a teacher can see what
          // that parent sees when they ring up about it. Only for an address
          // that has already linked a child, and it grants strictly less than
          // the admin asking for it already has.
          const parentEmail = normaliseEmail(req.body?.parentEmail)
          if (!parentEmail) return sendJson(res, 400, { error: 'parentEmail required' })
          const cur = (await pairingRef(parentEmail).get()).data()
          if (!cur?.children?.length) return sendJson(res, 404, { error: 'That address has no children linked.' })
          const core = await getCore(true)
          const children = await describeChildren(cur.children, core)
          const session = await parentToken(parentEmail, children.map((c) => c.id), core)
          console.info(`viewAsParent: ${caller.uid} opened ${parentEmail}`)
          return sendJson(res, 200, { ok: true, ...session, email: parentEmail, children })
        }

        if (action === 'migrateContacts') {
          // Moves parent phone/email off the shared student records into the
          // teacher-only studentContacts store, and masks phone numbers in the
          // shared SMS log. A contact already in the private store is kept.
          const core = (await coreRef.get()).data() || {}
          const report = { moved: 0, keptExisting: 0, removedFromCore: 0, smsLogMasked: 0 }
          const updates = []
          for (const [id, s] of Object.entries(core.students || {})) {
            const hasPhone = s.parentPhone !== undefined
            const hasEmail = s.parentEmail !== undefined
            if (!hasPhone && !hasEmail) continue
            if (s.parentPhone || s.parentEmail) {
              const existing = (await contactRef(id).get()).data() || {}
              const merged = {
                parentPhone: existing.parentPhone || s.parentPhone || '',
                parentEmail: existing.parentEmail || s.parentEmail || '',
                updatedAt: Date.now(),
              }
              if (existing.parentPhone || existing.parentEmail) report.keptExisting++
              else report.moved++
              await contactRef(id).set(merged)
            }
            if (hasPhone) { updates.push(new admin.firestore.FieldPath('students', id, 'parentPhone'), admin.firestore.FieldValue.delete()); report.removedFromCore++ }
            if (hasEmail) { updates.push(new admin.firestore.FieldPath('students', id, 'parentEmail'), admin.firestore.FieldValue.delete()); report.removedFromCore++ }
          }
          if (Array.isArray(core.smsLog) && core.smsLog.some((l) => l && l.phone && !String(l.phone).startsWith('•'))) {
            const masked = core.smsLog.map((l) => {
              if (!l || !l.phone || String(l.phone).startsWith('•')) return l
              report.smsLogMasked++
              return { ...l, phone: maskPhone(l.phone) }
            })
            updates.push('smsLog', masked)
          }
          if (updates.length) await coreRef.update(...updates)
          _core = null
          return sendJson(res, 200, { ok: true, report })
        }

        if (action === 'migrateCredentials') {
          const core = (await coreRef.get()).data() || {}
          const report = { hashed: 0, alreadyHashed: 0, removedFromCore: 0 }
          const deletes = []
          for (const [role, bucketName] of [['teacher', 'teachers'], ['student', 'students']]) {
            for (const [id, u] of Object.entries(core[bucketName] || {})) {
              if (u.password === undefined) continue
              if (u.password) {
                const credSnap = await credentialRef(role, id).get()
                if (credSnap.exists && credSnap.data().password) {
                  report.alreadyHashed++
                } else {
                  // Hash the legacy value (or keep an existing hash) so the
                  // account keeps working once the plaintext copy is gone.
                  const pw = String(u.password)
                  await credentialRef(role, id).set({
                    password: pw.startsWith('scrypt$') ? pw : hashPassword(pw),
                    updatedAt: Date.now(),
                  })
                  report.hashed++
                }
              }
              deletes.push(new admin.firestore.FieldPath(bucketName, String(id), 'password'), admin.firestore.FieldValue.delete())
              report.removedFromCore++
            }
          }
          if (deletes.length) await coreRef.update(...deletes)
          return sendJson(res, 200, { ok: true, report })
        }

        return sendJson(res, 400, { error: 'Unknown action' })
      } catch (e) {
        console.error('authAdmin failed:', e)
        return sendJson(res, 500, { error: 'Admin action failed' })
      }
    })
  })

// ============================================================
// PARENT NOTIFICATIONS
//
// Every parent message goes through one queue: parentNotifications/{key}.
// The key names the event (lockout_<student>_<attempt>, test_..., deadline_
// <student>_<course>_<module>, weekly_<student>_<week>), so an event can only
// ever be queued - and sent - once, however often a trigger re-runs.
//
//   onStudentDataWrite  queues "auto-submitted" and "test finished" as they happen
//   parentNotifyTick    every 15 min: queues passed deadlines and the Friday
//                       weekly summary, then sends everything pending
//
// Sending respects quiet hours (8pm-7am Sydney) and each organisation's
// settings (core.notificationPrefs[orgId].parentAlerts). Until an organisation
// switches to live, messages are recorded as "preview" and not sent, so a
// teacher can check exactly what parents would receive. Email goes out when
// SMTP is configured; SMS additionally when Twilio is.
// ============================================================
const APP_URL = 'https://cleverspacev2.web.app'
const TZ = 'Australia/Sydney'
const DEADLINE_WINDOW_MS = 2 * 24 * 60 * 60 * 1000 // only deadlines that passed recently
const notifyRef = (key) => db.collection('parentNotifications').doc(key)

const DEFAULT_PARENT_ALERTS = { live: false, lockout: true, test: true, deadline: true, weekly: true }

function parentAlertPrefs(core, orgId) {
  return { ...DEFAULT_PARENT_ALERTS, ...((core.notificationPrefs || {})[orgId]?.parentAlerts || {}) }
}

function sydneyParts(ms) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-AU', { timeZone: TZ, weekday: 'short', hour: 'numeric', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date(ms)).map((p) => [p.type, p.value]))
  return { weekday: parts.weekday, hour: Number(parts.hour), date: `${parts.year}-${parts.month}-${parts.day}` }
}

const isQuietHours = (ms) => { const h = sydneyParts(ms).hour; return h >= 20 || h < 7 }
const firstName = (s) => String(s?.firstName || s?.name || 'Your child').trim().split(/\s+/)[0]
const pct = (score, total) => (total > 0 ? Math.round((score / total) * 100) : null)
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))

const DEFAULT_LOGO = `${APP_URL}/avant-logo.png`

/** The school's own logo when it has one, else the Avant logo. */
function logoFor(core, orgId) {
  const url = (core?.organisations || {})[orgId]?.logo
  // Only an https image can be shown in an email; data: URIs are stripped.
  return typeof url === 'string' && url.startsWith('https://') ? url : DEFAULT_LOGO
}

function emailHtml(title, lines, link, logo = DEFAULT_LOGO) {
  return `<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;padding:24px;color:#1a1a2e">
    <img src="${logo}" alt="" width="132" style="display:block;max-width:132px;height:auto;margin:0 0 12px">
    <h2 style="margin:0 0 14px;font-size:20px">${esc(title)}</h2>
    ${lines.map((l) => `<p style="margin:0 0 10px;font-size:15px;line-height:1.5">${l}</p>`).join('')}
    ${link ? `<p style="margin:18px 0"><a href="${link}" style="background:#2563eb;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:bold">View full report</a></p>
    <p style="color:#6b7280;font-size:12px">Log in with your child's CleverSpace account to see the report.</p>` : ''}
  </div>`
}

/** Queues a message unless this event was queued before. */
async function enqueueParentMessage(key, msg) {
  const ref = notifyRef(key)
  try {
    await ref.create({ ...msg, status: 'pending', createdAt: Date.now() })
    return true
  } catch (e) {
    if (e.code === 6 || /already exists/i.test(e.message)) return false // ALREADY_EXISTS
    throw e
  }
}

let _quizMeta = null
let _quizMetaAt = 0
/** quizSetId -> { title, trialTest } (titles only, not questions). */
async function getQuizMeta() {
  if (_quizMeta && Date.now() - _quizMetaAt < 10 * 60 * 1000) return _quizMeta
  const snap = await db.collection('quizSets').select('rawTitle', 'friendlyTitle', 'trialTest').get()
  _quizMeta = new Map(snap.docs.map((d) => [d.id, { title: d.get('friendlyTitle') || d.get('rawTitle') || 'Quiz', trialTest: !!d.get('trialTest') }]))
  _quizMetaAt = Date.now()
  return _quizMeta
}

async function percentileOf(quizId, studentId) {
  const rows = (await db.collection('quizStats').doc(quizId).collection('attempts').get()).docs.map((d) => d.data())
  const me = rows.find((r) => r.studentId === studentId)
  if (!me || rows.length < 5) return null
  const below = rows.filter((r) => r.pct < me.pct).length
  const equal = rows.filter((r) => r.pct === me.pct).length - 1
  return Math.round(((below + equal / 2) / (rows.length - 1)) * 100)
}

const ordinal = (n) => `${n}${['th', 'st', 'nd', 'rd'][(n % 100 > 10 && n % 100 < 14) || n % 10 > 3 ? 0 : n % 10]}`

/**
 * A course can be limited to named students inside its class; no list means
 * the whole class takes it. Mirrors courseIncludesStudent in src/data/store.js.
 */
function courseIncludesStudent(course, studentId) {
  if (!Array.isArray(course.studentIds)) return true
  return course.studentIds.includes(studentId)
}

function courseForQuiz(courses, classIds, quizSetId, studentId) {
  for (const c of courses) {
    if (!classIds.includes(c.classId)) continue
    if (studentId && !courseIncludesStudent(c, studentId)) continue
    if ((c.modules || []).some((m) => (m.quizSetIds || []).includes(quizSetId))) return c
  }
  return null
}

/** Called from onStudentDataWrite with the new and previous student document. */
async function queueAttemptAlerts(studentId, after, before) {
  if (!before) return
  const core = await getCore()
  const student = (core.students || {})[studentId]
  if (!student || student.archived) return
  const content = (await db.collection('appData').doc('content').get()).data() || {}
  const classIds = Object.entries(core.classes || {}).filter(([, c]) => (c.studentIds || []).includes(studentId)).map(([id]) => id)
  const name = firstName(student)
  const logo = logoFor(core, student.orgId)
  const seen = new Set([...(before?.homeworkAttempts || []), ...(before?.quizAttempts || [])].map((a) => a && a.id))
  const quizMeta = await getQuizMeta()

  // Only attempts that are genuinely new: not in the previous document and
  // submitted in the last day (a restored or migrated document re-adds old ones).
  const recent = (x) => x && !seen.has(x.id) && Date.now() - new Date(x.date).getTime() < 24 * 60 * 60 * 1000
  const fresh = [
    ...(after.homeworkAttempts || []).filter(recent).map((a) => ({ a, kind: 'homework', quizId: a.quizSetId })),
    ...(after.quizAttempts || []).filter(recent).map((a) => ({ a, kind: 'checkpoint', quizId: a.quizId })),
  ]
  for (const { a, kind, quizId } of fresh) {
    const checkpoint = kind === 'checkpoint' ? (content.quizzes || []).find((q) => q.id === quizId) : null
    const topic = checkpoint ? (content.topics || []).find((t) => t.id === checkpoint.topicId) : null
    const title = checkpoint ? `${topic?.name || 'Checkpoint'} · Quiz ${checkpoint.number}` : (quizMeta.get(quizId)?.title || 'Quiz')
    const course = kind === 'homework' ? courseForQuiz(content.courses || [], classIds, quizId, studentId) : null
    const link = course ? `${APP_URL}/?report=${encodeURIComponent(course.id)}` : `${APP_URL}/?report=all`
    const score = `${a.score}/${a.total}${pct(a.score, a.total) != null ? ` (${pct(a.score, a.total)}%)` : ''}`

    if (a.lockedOut) {
      await enqueueParentMessage(`lockout_${studentId}_${a.id}`, {
        studentId, orgId: student.orgId || null, kind: 'lockout',
        subject: `${name}'s quiz was auto-submitted`,
        text: `${name}'s quiz "${title}" was automatically submitted after leaving the quiz screen 3 times. Score: ${score}. Please remind ${name} to stay on the quiz tab until it's finished.`,
        sms: `Avant: ${name}'s quiz "${title}" was auto-submitted after leaving the quiz screen 3 times. Score ${score}. Please remind ${name} to stay on the quiz tab. ${link}`,
        html: emailHtml(`${name}'s quiz was auto-submitted`, [
          `<b>${esc(title)}</b> was automatically submitted because ${esc(name)} left the quiz screen 3 times.`,
          `Score: <b>${esc(score)}</b>`,
          `Please remind ${esc(name)} to stay on the quiz tab until the quiz is finished - switching tabs or apps counts as leaving.`,
        ], link, logo),
      })
    }

    const isTest = kind === 'checkpoint' || quizMeta.get(quizId)?.trialTest
    if (isTest) {
      const percentile = await percentileOf(quizId, studentId).catch(() => null)
      const rank = percentile != null ? `, ${ordinal(percentile)} percentile in the class` : ''
      await enqueueParentMessage(`test_${studentId}_${a.id}`, {
        studentId, orgId: student.orgId || null, kind: 'test',
        subject: `${name} scored ${score} on ${title}`,
        text: `${name} finished "${title}": ${score}${rank}.${a.lockedOut ? ' (Auto-submitted after leaving the quiz screen.)' : ''} View the full report: ${link}`,
        sms: `Avant: ${name} scored ${score} on ${title}${rank}. Report: ${link}`,
        html: emailHtml(`${name} finished ${title}`, [
          `Score: <b>${esc(score)}</b>${percentile != null ? ` - <b>${ordinal(percentile)} percentile</b> in the class` : ''}.`,
          a.lockedOut ? 'This test was auto-submitted after leaving the quiz screen 3 times.' : '',
        ].filter(Boolean), link, logo),
      })
    }
  }
}

/** Deadlines that passed recently and the Friday weekly summary. */
/**
 * A student's record, including whatever overflowed out of it.
 *
 * A record too big for one document keeps the rest in a parts subcollection.
 * The attempts stay in the parent - this function reads them - but the
 * revision deck does not, so a question flagged for a teacher by the busiest
 * students would be invisible here, which is exactly backwards.
 */
async function wholeRecord(doc) {
  const data = doc.data() || {}
  const manifest = data._overflow
  if (!manifest?.parts) return data
  try {
    const parts = await doc.ref.collection('parts').get()
    const byIndex = new Map(parts.docs.map((d) => [Number(d.id.replace('p', '')), d.get('chunk') || '']))
    let blob = ''
    for (let i = 0; i < manifest.parts; i++) blob += byIndex.get(i) || ''
    if (blob.length !== manifest.bytes) return data
    for (const [path, value] of Object.entries(JSON.parse(blob))) {
      const steps = path.split('.')
      let cur = data
      for (let i = 0; i < steps.length - 1; i++) {
        if (cur[steps[i]] == null) cur[steps[i]] = /^\d+$/.test(steps[i + 1]) ? [] : {}
        cur = cur[steps[i]]
      }
      cur[steps[steps.length - 1]] = value
    }
  } catch (e) {
    console.warn(`wholeRecord: could not assemble ${doc.id}:`, e)
  }
  return data
}

/**
 * What a parent is told at the end of the week.
 *
 * Every paper their child sat, what it was marked, how that sits against the
 * class, and then the things a parent can act on: a paper that ended because
 * the screen was left, a mark still waiting on a teacher, the paper worth going
 * back over first, and anything the child flagged for their teacher.
 *
 * @returns {Promise<{rows: object[], flags: string[], review: object|null, asked: string[]}>}
 */
async function weeklyDigest(studentId, record, content, quizMeta, sinceMs) {
  const sat = []
  for (const [key, kind] of [['homeworkAttempts', 'paper'], ['homeworkRedos', 'revision']]) {
    for (const a of (record[key] || [])) {
      if (!a?.quizSetId || !a.date) continue
      if (new Date(a.date).getTime() < sinceMs) continue
      sat.push({ ...a, kind })
    }
  }
  sat.sort((a, b) => String(a.date).localeCompare(String(b.date)))

  const rows = []
  for (const a of sat) {
    const total = Number(a.total) || 0
    const score = Number(a.score) || 0
    const stats = (await db.collection('quizStats').doc(a.quizSetId).collection('attempts').get())
      .docs.map((d) => d.data())
    const classAvg = stats.length
      ? Math.round(stats.reduce((n, r) => n + (Number(r.pct) || 0), 0) / stats.length)
      : null
    rows.push({
      title: quizMeta.get(a.quizSetId)?.title || 'Quiz',
      kind: a.kind,
      score,
      total,
      pct: total > 0 ? Math.round((score / total) * 100) : null,
      classAvg,
      percentile: await percentileOf(a.quizSetId, studentId),
      lockedOut: !!a.lockedOut,
      screenLeaves: Number(a.screenLeaves) || 0,
      awaiting: Number(a.writingPending) > 0
        || (a.answers || []).some((x) => x && typeof x === 'object' && x.needsMarking),
    })
  }

  // Things to do something about, said plainly.
  const flags = []
  for (const r of rows) {
    if (r.lockedOut) flags.push(`<b>${esc(r.title)}</b> was handed in automatically because the quiz screen was left three times.`)
    else if (r.screenLeaves >= 2) flags.push(`<b>${esc(r.title)}</b> — the quiz screen was left ${r.screenLeaves} times.`)
    if (r.awaiting) flags.push(`<b>${esc(r.title)}</b> has writing still to be marked by a teacher.`)
  }

  // The one to go back over first: the lowest they sat, by where it put them.
  const ranked = rows.filter((r) => r.pct != null)
  const review = ranked.length
    ? ranked.reduce((lowest, r) => (r.percentile ?? r.pct) < (lowest.percentile ?? lowest.pct) ? r : lowest)
    : null

  // Anything they flagged for their teacher this week.
  const asked = []
  for (const report of (content.questionReports || [])) {
    if (String(report.studentId) !== String(studentId)) continue
    if (report.date && new Date(report.date).getTime() < sinceMs) continue
    asked.push(quizMeta.get(report.quizSetId)?.title || 'a question')
  }
  for (const card of (record.dojoCards || [])) {
    if (!card?.askTeacher || card.archived) continue
    asked.push(card.quizTitle || 'a revision card')
  }

  return { rows, flags, review, asked: [...new Set(asked)] }
}

async function queueScheduledAlerts(now) {
  const core = await getCore(true)
  const content = (await db.collection('appData').doc('content').get()).data() || {}
  const courses = content.courses || []
  const quizMeta = await getQuizMeta()
  const syd = sydneyParts(now)
  const weeklyDue = syd.weekday === 'Fri' && syd.hour >= 17
  const studentDocs = await db.collection('studentData').get()

  for (const doc of studentDocs.docs) {
    const studentId = doc.id
    const student = (core.students || {})[studentId]
    if (!student || student.archived || student.approved === false) continue
    const data = await wholeRecord(doc)
    const attempts = data.homeworkAttempts || []
    const starts = data.homeworkStarts || []
    const classIds = Object.entries(core.classes || {}).filter(([, c]) => (c.studentIds || []).includes(studentId)).map(([id]) => id)
    const name = firstName(student)
    const logo = logoFor(core, student.orgId)
    const weekly = []
    const queued = []

    for (const course of courses.filter((c) => classIds.includes(c.classId) && courseIncludesStudent(c, studentId))) {
      const start = starts.find((h) => h.courseId === course.id)
      if (!start) continue
      const startMs = new Date(start.startedDate).getTime()
      const link = `${APP_URL}/?report=${encodeURIComponent(course.id)}`
      let courseDone = 0
      let courseAssigned = 0
      let courseScore = 0
      let courseTotal = 0
      let courseMissing = 0;
      (course.modules || []).forEach((mod, mi) => {
        const quizIds = mod.quizSetIds || []
        if (!quizIds.length) return
        const deadline = startMs + (mi + 1) * WEEK_MS
        const unlocked = now >= startMs + mi * WEEK_MS
        const rows = quizIds.map((id) => ({ id, title: quizMeta.get(id)?.title || 'Quiz', attempt: attempts.find((a) => a.quizSetId === id) }))
        const done = rows.filter((r) => r.attempt && new Date(r.attempt.date).getTime() <= deadline)
        const late = rows.filter((r) => r.attempt && new Date(r.attempt.date).getTime() > deadline)
        const missing = rows.filter((r) => !r.attempt)
        if (unlocked) {
          courseAssigned += rows.length
          courseDone += done.length + late.length
          courseMissing += now > deadline ? missing.length : 0
          for (const r of [...done, ...late]) { courseScore += r.attempt.score; courseTotal += r.attempt.total }
        }
        if (deadline > now || now - deadline > DEADLINE_WINDOW_MS) return
        const score = done.reduce((s, r) => s + r.attempt.score, 0)
        const total = done.reduce((s, r) => s + r.attempt.total, 0)
        const avg = pct(score, total)
        const locked = rows.filter((r) => r.attempt?.lockedOut)
        const week = mod.name || `Week ${mi + 1}`
        const summary = `${done.length} of ${rows.length} on time${avg != null ? `, average ${avg}%` : ''}`
        queued.push(enqueueParentMessage(`deadline_${studentId}_${course.id}_${mi}`, {
          studentId, orgId: student.orgId || null, kind: 'deadline',
          subject: `${name}: ${course.name} - ${week} results`,
          text: `${course.name} - ${week} has closed. ${name} completed ${summary}.${missing.length ? ` Missed: ${missing.map((r) => r.title).join(', ')}.` : ''}${late.length ? ` Submitted late: ${late.map((r) => r.title).join(', ')}.` : ''}${locked.length ? ` Auto-submitted: ${locked.map((r) => r.title).join(', ')}.` : ''} Report: ${link}`,
          sms: `Avant: ${name} - ${course.name} ${week} closed. ${summary}.${missing.length ? ` Missed ${missing.length}: please finish.` : ' All done!'} ${link}`,
          html: emailHtml(`${course.name} - ${week} results`, [
            `${esc(name)} completed <b>${esc(summary)}</b>.`,
            missing.length ? `<b style="color:#b91c1c">Missed:</b> ${missing.map((r) => esc(r.title)).join(', ')} - please make sure these are finished.` : '✓ Every quiz for this week was submitted.',
            late.length ? `<b>Submitted late:</b> ${late.map((r) => esc(r.title)).join(', ')}` : '',
            locked.length ? `<b>Auto-submitted for leaving the quiz screen:</b> ${locked.map((r) => esc(r.title)).join(', ')}` : '',
          ].filter(Boolean), link, logo),
        }).catch((e) => console.warn('queue deadline failed', e)))
      })
      if (courseAssigned) weekly.push({ course, done: courseDone, assigned: courseAssigned, avg: pct(courseScore, courseTotal), missing: courseMissing })
    }

    await Promise.all(queued)
    if (weeklyDue) {
      const since = now - 7 * 24 * 60 * 60 * 1000
      const digest = await weeklyDigest(studentId, data, content, quizMeta, since)
      // Nothing sat and nothing outstanding is not news; a parent who hears
      // from us every Friday regardless stops reading on the third Friday.
      if (digest.rows.length || weekly.some((w) => w.missing)) {
        const lines = []

        if (digest.rows.length) {
          lines.push('<b>What they sat this week</b>')
          for (const r of digest.rows) {
            const mark = r.total > 0 ? `${r.score}/${r.total} (${r.pct}%)` : 'awaiting marking'
            const against = r.classAvg != null ? ` · class average ${r.classAvg}%` : ''
            const place = r.percentile != null ? ` · ${ordinal(r.percentile)} percentile` : ''
            lines.push(`${esc(r.title)}${r.kind === 'revision' ? ' (revision)' : ''} — <b>${esc(mark)}</b>${against}${place}`)
          }
        } else {
          lines.push('<b>Nothing was sat this week.</b>')
        }

        for (const w of weekly.filter((x) => x.missing)) {
          lines.push(`<b style="color:#b91c1c">${esc(w.course.name)}: ${w.missing} not yet done.</b>`)
        }
        if (digest.flags.length) {
          lines.push('<b>Worth a word</b>')
          lines.push(...digest.flags)
        }
        if (digest.review) {
          lines.push(`<b>Worth going back over first:</b> ${esc(digest.review.title)}${digest.review.pct != null ? ` (${digest.review.pct}%)` : ''}.`)
        }
        if (digest.asked.length) {
          lines.push(`<b>Asked their teacher about:</b> ${digest.asked.map(esc).join(', ')}.`)
        }

        const plain = digest.rows.map((r) => `${r.title}: ${r.total > 0 ? `${r.score}/${r.total} (${r.pct}%)` : 'awaiting marking'}`)
        await enqueueParentMessage(`weekly_${studentId}_${syd.date}`, {
          studentId, orgId: student.orgId || null, kind: 'weekly',
          subject: `${name}'s week at Avant`,
          text: `This week for ${name}:\n${plain.join('\n')}\nFull report: ${APP_URL}/?report=all`,
          sms: `Avant weekly - ${name}: ${digest.rows.length} sat this week. ${APP_URL}/?report=all`,
          html: emailHtml(`${name}'s week at Avant`, lines, `${APP_URL}/?report=all`, logo),
        })
      }
    }
  }
}

/** Sends (or previews) pending messages. */
async function sendPendingParentMessages(now) {
  if (isQuietHours(now)) return { skipped: 'quiet-hours' }
  const core = await getCore(true)
  const pending = await db.collection('parentNotifications').where('status', '==', 'pending').limit(200).get()
  let sent = 0
  for (const doc of pending.docs) {
    const msg = doc.data()
    const student = (core.students || {})[msg.studentId]
    const prefs = parentAlertPrefs(core, msg.orgId || student?.orgId)
    if (!student || student.archived) { await doc.ref.update({ status: 'skipped', reason: 'student removed', sentAt: now }); continue }
    if (!prefs[msg.kind]) { await doc.ref.update({ status: 'skipped', reason: `${msg.kind} alerts are off`, sentAt: now }); continue }
    const contactSnap = await contactRef(msg.studentId).get()
    const contact = contactSnap.exists ? contactSnap.data() : {}
    const email = normaliseEmail(contact.parentEmail)
    const phone = normaliseAuMobile(contact.parentPhone)
    const channels = {}
    if (email && emailConfigured()) channels.email = { to: email }
    if (phone && smsConfigured()) channels.sms = { to: maskPhone(phone) }
    if (!Object.keys(channels).length) {
      await doc.ref.update({ status: 'unreachable', reason: !email && !phone ? 'no parent contact' : 'no email or SMS service set up', sentAt: now })
      continue
    }
    if (!prefs.live) {
      await doc.ref.update({ status: 'preview', channels, sentAt: now })
      continue
    }
    try {
      if (channels.email) { await sendEmail(email, msg.subject, msg.text, msg.html); channels.email.ok = true }
      if (channels.sms) { await sendTwilio(phone, msg.sms); channels.sms.ok = true }
      await doc.ref.update({ status: 'sent', channels, sentAt: now })
      sent++
    } catch (e) {
      console.error('parent message failed', doc.id, e)
      await doc.ref.update({ status: 'failed', channels, error: String(e.message || e).slice(0, 300), sentAt: now })
    }
  }
  return { sent, processed: pending.size }
}

exports.parentNotifyTick = functions
  .region('australia-southeast1')
  .runWith({ timeoutSeconds: 300, memory: '512MB' })
  .pubsub.schedule('every 15 minutes')
  .timeZone(TZ)
  .onRun(async () => {
    const now = Date.now()
    await queueScheduledAlerts(now)
    const result = await sendPendingParentMessages(now)
    console.log('parentNotifyTick', result)
    return null
  })

/** Teacher-triggered run of the same check, so previews don't wait 15 minutes. */
exports.parentNotifyRun = functions
  .region('australia-southeast1')
  .runWith({ timeoutSeconds: 300, memory: '512MB' })
  .https.onRequest((req, res) => {
    cors(req, res, async () => {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' })
      const caller = await verifyCaller(req)
      if (!caller || caller.role !== 'teacher' || caller.admin !== true) return sendJson(res, 403, { error: 'Teacher sign-in required' })
      try {
        const now = Date.now()
        await queueScheduledAlerts(now)
        const result = await sendPendingParentMessages(now)
        return sendJson(res, 200, { ok: true, ...result, email: emailConfigured(), sms: smsConfigured() })
      } catch (e) {
        console.error('parentNotifyRun failed', e)
        return sendJson(res, 500, { error: 'Check failed' })
      }
    })
  })

// ============================================================
// PLATFORM RESET
//
// Wipes the school back to a usable empty platform: every student and other
// teacher, their credentials and sign-in accounts, all classes, courses,
// quizzes, quiz sets and student work. Deliberately kept: the organisation,
// the calling admin's own account, the skill tag library, the shop catalogue
// and the newsfeed. Admin only, and the caller must send the exact phrase.
// ============================================================
const RESET_PHRASE = 'RESET PLATFORM'

const KEEP_CONTENT = ['tagLibrary', 'newsfeedPosts']
const WIPE_CONTENT = ['topics', 'quizzes', 'quizAttempts', 'courses', 'quizFolders', 'writingMarks', 'questionReports', 'explanationReports']
const WIPE_ACTIVITY = ['scores', 'testEvents', 'eventTemplates', 'homeworkAttempts', 'homeworkStarts', 'homeworkRedos', 'homeworkProgress', 'dailyTrivia', 'dailyPuzzles']
const WIPE_EXTRAS = ['battlegroundsData', 'dojoCards', 'dojoClones', 'dojoKills', 'dojoCustomReview', 'vocabBank', 'wordleSolvers', 'arenaGhosts']

/** Deletes every document in a collection (and the named subcollections). */
async function deleteCollection(path, subcollections = []) {
  const snap = await db.collection(path).get()
  let n = 0
  for (const doc of snap.docs) {
    for (const sub of subcollections) {
      const subSnap = await doc.ref.collection(sub).get()
      await Promise.all(subSnap.docs.map((d) => d.ref.delete()))
      n += subSnap.size
    }
    await doc.ref.delete()
    n++
  }
  return n
}

async function resetPlatform(keepTeacherId) {
  const report = {}

  // --- shared documents ---
  const coreRef = db.collection('appData').doc('core')
  const core = (await coreRef.get()).data() || {}
  const teachers = core.teachers || {}
  const keptTeacher = teachers[keepTeacherId]
  report.studentsRemoved = Object.keys(core.students || {}).length
  report.teachersRemoved = Object.keys(teachers).length - (keptTeacher ? 1 : 0)
  report.classesRemoved = Object.keys(core.classes || {}).length
  await coreRef.set({
    ...core,
    students: {},
    classes: {},
    teachers: keptTeacher ? { [keepTeacherId]: { ...keptTeacher, approved: true } } : {},
    smsLog: [],
    leaderboardSnapshots: [],
    _savedAt: Date.now(),
  })

  const contentRef = db.collection('appData').doc('content')
  const content = (await contentRef.get()).data() || {}
  report.coursesRemoved = (content.courses || []).length
  report.checkpointQuizzesRemoved = (content.quizzes || []).length
  const nextContent = { ...content }
  for (const key of WIPE_CONTENT) nextContent[key] = []
  for (const key of KEEP_CONTENT) nextContent[key] = content[key] || []
  await contentRef.set(nextContent)

  const activityRef = db.collection('appData').doc('activity')
  const activity = (await activityRef.get()).data() || {}
  const nextActivity = { ...activity }
  for (const key of WIPE_ACTIVITY) nextActivity[key] = Array.isArray(activity[key]) ? [] : {}
  await activityRef.set(nextActivity)

  const shopRef = db.collection('appData').doc('shop')
  const shop = (await shopRef.get()).data() || {}
  report.purchasesRemoved = (shop.purchases || []).length
  await shopRef.set({ ...shop, purchases: [] })

  const extrasRef = db.collection('appData').doc('extras')
  const extras = (await extrasRef.get()).data() || {}
  const nextExtras = { ...extras }
  for (const key of WIPE_EXTRAS) nextExtras[key] = Array.isArray(extras[key]) ? [] : {}
  await extrasRef.set(nextExtras)

  await db.collection('appData').doc('unassigned').set({ unassignedQuestions: [] })
  await db.collection('appData').doc('broadcasts').delete().catch(() => {})

  // --- collections ---
  report.quizSetsRemoved = await deleteCollection('quizSets')
  report.studentDocsRemoved = await deleteCollection('studentData')
  report.contactsRemoved = await deleteCollection('studentContacts')
  report.notificationsRemoved = await deleteCollection('parentNotifications')
  report.verificationsRemoved = await deleteCollection('contactVerifications')
  report.leaderboardEntriesRemoved = await deleteCollection('leaderboards', ['entries'])
  report.quizStatsRemoved = await deleteCollection('quizStats', ['attempts'])
  // Those parents are usually implicit (no document of their own), so their
  // entries survive a parent-first delete: sweep them by collection group.
  for (const group of ['entries', 'attempts']) {
    const snap = await db.collectionGroup(group).get()
    await Promise.all(snap.docs.map((d) => d.ref.delete()))
    report[`${group}Swept`] = snap.size
  }

  // --- credentials (the caller's own is kept) ---
  const creds = await db.collection('credentials').get()
  let credsRemoved = 0
  for (const doc of creds.docs) {
    if (doc.id === `teacher_${keepTeacherId}`) continue
    await doc.ref.delete()
    credsRemoved++
  }
  report.credentialsRemoved = credsRemoved

  // --- sign-in accounts ---
  let authRemoved = 0
  let pageToken
  do {
    const page = await admin.auth().listUsers(1000, pageToken)
    const ids = page.users.map((u) => u.uid).filter((uid) => uid !== keepTeacherId)
    if (ids.length) {
      const res = await admin.auth().deleteUsers(ids)
      authRemoved += res.successCount
    }
    pageToken = page.pageToken
  } while (pageToken)
  report.signInAccountsRemoved = authRemoved

  _core = null
  _appDataCache = null
  return report
}

// ============================================================
// TEACHER-MANAGED STUDENT ACCOUNTS
//
// A teacher adding a student from the dashboard creates exactly what sign-up
// creates - profile, parent contact and a password - so the account works
// immediately and reports and parent messages have what they need. The parent
// email is not verified (nobody clicked a code), which is recorded.
//
// Deleting needs the server too: password records and sign-in accounts are
// closed to every client, and a student's stats live in their own documents.
// Archiving is different and stays in the app: the account stops working but
// every result is kept, so class percentiles still include them.
// ============================================================
exports.teacherStudents = functions
  .region('australia-southeast1')
  .https.onRequest((req, res) => {
    cors(req, res, async () => {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' })
      const caller = await verifyCaller(req)
      // Making and unmaking student accounts is an admin's, the way it is in
      // the rules. This endpoint writes with the admin SDK, so a teacher guard
      // here was a way round the wall rather than a hole in it.
      if (!caller || caller.role !== 'teacher' || caller.admin !== true) {
        return sendJson(res, 403, { error: 'Admin sign-in required' })
      }
      const { action } = req.body || {}
      try {
        if (action === 'create') return await createStudentAccount(req, res)
        if (action === 'delete') return await deleteStudentAccount(req, res)
        return sendJson(res, 400, { error: 'Unknown action' })
      } catch (e) {
        console.error('teacherStudents failed:', e)
        return sendJson(res, 500, { error: 'Something went wrong. Try again.' })
      }
    })
  })

async function createStudentAccount(req, res) {
  const p = req.body?.profile || {}
  const name = String(p.name || '').trim()
  const firstName = String(p.firstName || '').trim()
  const lastName = String(p.lastName || '').trim()
  const yearGroup = String(p.yearGroup || '').trim()
  const schoolName = String(p.schoolName || '').trim()
  const parentEmail = normaliseEmail(p.parentEmail)
  const parentPhone = normaliseAuMobile(p.parentPhone)
  const password = String(p.password || '')

  if (!name || name.length > 40) return sendJson(res, 400, { error: 'Enter a nickname the student will sign in with.' })
  if (!firstName || !lastName) return sendJson(res, 400, { error: 'Enter the first and last name.' })
  if (!yearGroup) return sendJson(res, 400, { error: 'Choose a year group.' })
  if (!schoolName) return sendJson(res, 400, { error: 'Enter the school.' })
  if (!parentPhone) return sendJson(res, 400, { error: "Enter the parent's mobile number (04XX XXX XXX)." })
  if (!parentEmail) return sendJson(res, 400, { error: "Enter the parent's email address." })
  if (password.length < 4) return sendJson(res, 400, { error: 'Set a password of at least 4 characters.' })

  const contacts = (await db.collection('studentContacts').get()).docs.map((d) => ({ id: d.id, ...d.data() }))
  const coreRef = db.collection('appData').doc('core')
  const created = await db.runTransaction(async (tx) => {
    const core = (await tx.get(coreRef)).data() || {}
    const students = core.students || {}
    if (Object.values(students).some((s) => String(s.name || '').toLowerCase() === name.toLowerCase())) {
      return { error: 'That nickname is already taken.', status: 409 }
    }
    for (const c of contacts) {
      if (digitsOnly(c.parentPhone) === digitsOnly(parentPhone)) return { error: 'That phone number is already registered to another student.', status: 409 }
      if (normaliseEmail(c.parentEmail) === parentEmail) return { error: 'That email is already registered to another student.', status: 409 }
    }
    let id
    do { id = randomDigits(8) } while (students[id])
    const orgs = core.organisations || {}
    const orgId = req.body.orgId && orgs[req.body.orgId] ? req.body.orgId : Object.keys(orgs)[0] || null
    tx.update(coreRef, new admin.firestore.FieldPath('students', id), {
      name, orgId, coinsSpent: 0, tokens: 0,
      // Added by a teacher, so no approval step.
      approved: true, firstName, lastName, yearGroup, schoolName,
    })
    return { id, orgId }
  })
  if (created.error) return sendJson(res, created.status, { error: created.error })
  _core = null

  await credentialRef('student', created.id).set({ password: hashPassword(password), updatedAt: Date.now() })
  await contactRef(created.id).set({
    parentPhone, parentEmail,
    // Added by a teacher: nobody entered a code, so this is unverified.
    emailVerified: false, phoneVerified: false, addedByTeacher: true, updatedAt: Date.now(),
  })
  return sendJson(res, 200, { ok: true, id: created.id, name })
}

/**
 * Takes a student out of every figure drawn from their marks.
 *
 * By path, not by query. This was a collection-group query on studentId, which
 * needs an index that was never configured, so it failed every time - and the
 * failure was swallowed, so the account went, the marks stayed in every
 * average, rank and percentile, and the roll still promised the results had
 * stopped counting. Deleting a document that is not there costs nothing, so
 * these paths are simply visited.
 *
 * @returns {Promise<{leaderboards: number, quizStats: number, parts: number}>}
 */
async function purgeStudentFigures(studentId, classIds) {
  const removed = { leaderboards: 0, quizStats: 0, parts: 0 }

  for (const classId of classIds) {
    const ref = db.collection('leaderboards').doc(classId).collection('entries').doc(studentId)
    const snap = await ref.get()
    if (snap.exists) {
      await ref.delete()
      removed.leaderboards += 1
    }
  }

  // One entry per paper they sat, under that paper's figures.
  const papers = (await db.collection('quizSets').select().get()).docs.map((d) => d.id)
  const refs = papers.map((id) => db.collection('quizStats').doc(id).collection('attempts').doc(studentId))
  for (let i = 0; i < refs.length; i += 300) {
    const slice = refs.slice(i, i + 300)
    const snaps = await db.getAll(...slice)
    const present = snaps.filter((s) => s.exists)
    if (!present.length) continue
    const batch = db.batch()
    for (const s of present) batch.delete(s.ref)
    await batch.commit()
    removed.quizStats += present.length
  }

  // A record that outgrew one document keeps the rest in a subcollection, and
  // Firestore does not delete a subcollection with its parent.
  const parts = await db.collection('studentData').doc(studentId).collection('parts').get()
  if (!parts.empty) {
    const batch = db.batch()
    for (const d of parts.docs) batch.delete(d.ref)
    await batch.commit()
    removed.parts = parts.docs.length
  }

  return removed
}

async function deleteStudentAccount(req, res) {
  const studentId = String(req.body?.studentId || '')
  if (!studentId) return sendJson(res, 400, { error: 'Missing studentId' })
  const coreRef = db.collection('appData').doc('core')
  const core = (await coreRef.get()).data() || {}
  const student = (core.students || {})[studentId]
  const removed = { name: student?.name || studentId }

  const classes = { ...(core.classes || {}) }
  for (const cls of Object.values(classes)) {
    if (Array.isArray(cls.studentIds)) cls.studentIds = cls.studentIds.filter((id) => id !== studentId)
  }
  const students = { ...(core.students || {}) }
  delete students[studentId]
  await coreRef.set({ ...core, students, classes, _savedAt: Date.now() })
  _core = null

  await db.collection('studentData').doc(studentId).delete().catch(() => {})
  await contactRef(studentId).delete().catch(() => {})
  await credentialRef('student', studentId).delete().catch(() => {})
  await admin.auth().deleteUser(studentId).catch(() => {})

  // Their marks are part of every other student's average, rank and
  // percentile, so those go too. Not caught and ignored: if this fails the
  // teacher is told, because an account that is gone while its marks still
  // count is worse than a delete that reports a problem.
  Object.assign(removed, await purgeStudentFigures(studentId, Object.keys(classes)))
  return sendJson(res, 200, { ok: true, removed })
}

/* ---------------------------------------------------------------------------
 * Daily trivia: generated a little each night, kept forever
 *
 * The browser used to ask Claude for a question itself whenever the static
 * bank had none. That has two faults. Each browser got a *different* question,
 * so "how many of the school got today's one" meant nothing; and the question
 * was thrown away after being answered, so the bank never grew however many
 * times it was paid for.
 *
 * This job runs once a night instead. It tops the bank up by a few dozen
 * questions, discards the ones that do not survive the quality gate, and then
 * picks the day's question and writes it to one small document that every
 * browser reads. One question a night asked of everyone, and a bank that only
 * ever grows.
 *
 * It needs no key: these functions already reach Claude through workload
 * identity federation, which is why this can run unattended where a script on
 * somebody's laptop cannot.
 * ------------------------------------------------------------------------- */

const TRIVIA_BANK = 'triviaBank'
const DAILY_TRIVIA = 'dailyTrivia'

/** Stop generating here. One a day is five and a half years of questions. */
const TRIVIA_TARGET = 2000

/** Per night: four calls of twelve, which a nine-minute function finishes. */
const TRIVIA_BATCH = 12
const TRIVIA_CALLS = 4
const TRIVIA_MODEL = 'claude-sonnet-5-5'

// Naming the reasoning move matters more than naming the topic: "a science
// question" produces a fact lookup, and a fact lookup is not hard, only
// unknown.
const TRIVIA_ANGLES = [
  'a question where the intuitive answer is wrong for a reason that can be explained in one sentence',
  'a question that requires combining two facts the student probably knows separately',
  'a question about an everyday object whose workings are rarely thought about',
  'a question where all four options are true statements but only one answers the question asked',
  'a question requiring an order-of-magnitude estimate rather than a remembered figure',
  'a question about why something is the way it is, not what it is',
  'a question where the common misconception is one of the options',
  'a question that turns on the precise meaning of one word in the stem',
]
const TRIVIA_TOPICS = [
  'space and astronomy', 'the human body', 'animals and their behaviour',
  'chemistry in everyday life', 'physics you can see', 'world geography',
  'history before 1900', 'history after 1900', 'inventions and how they work',
  'food and cooking', 'language and word origins', 'weather and climate',
  'maths in the real world', 'music and sound', 'plants and growing things',
  'money and how things are priced', 'sport and how bodies move',
  'buildings and bridges', 'oceans and rivers', 'computers and networks',
  'myths, legends and where they came from', 'art and how it was made',
  'measurement and units', 'light, colour and seeing', 'rocks and the deep past',
  'transport and travel', 'law, rules and fairness', 'farming and where food comes from',
]

const NL = String.fromCharCode(10)
const pickOne = (a) => a[Math.floor(Math.random() * a.length)]

/** Two questions asking the same thing in different words share a stem. */
function triviaStem(question) {
  return String(question || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
}

/** The reply, from the first text block: the first block is Claude thinking. */
async function askTrivia(prompt, maxTokens, effort) {
  const { status, body } = await callClaude({
    model: TRIVIA_MODEL,
    max_tokens: maxTokens,
    output_config: { effort },
    messages: [{ role: 'user', content: prompt }],
  })
  if (status !== 200) throw new Error(`Claude ${status}: ${String(body).slice(0, 300)}`)
  const data = JSON.parse(body)
  const text = (data.content || []).find((b) => b.type === 'text')
  return (text && text.text) || ''
}

/** A JSON array out of a reply, without a regex that can run away on it. */
function firstJsonArray(text) {
  const open = String(text).indexOf('[')
  const close = String(text).lastIndexOf(']')
  if (open === -1 || close <= open) return []
  try {
    const parsed = JSON.parse(String(text).slice(open, close + 1))
    return Array.isArray(parsed) ? parsed : []
  } catch (e) {
    return []
  }
}

/** Cheap rejections, before anything is spent on judging quality. */
function triviaStructurallyOk(q, seenStems) {
  if (!q || typeof q.question !== 'string') return 'not an object'
  if (!Array.isArray(q.options) || q.options.length !== 4) return 'not four options'
  if (q.options.some((o) => typeof o !== 'string' || !o.trim())) return 'blank option'
  if (!Number.isInteger(q.correct) || q.correct < 0 || q.correct > 3) return 'bad correct index'
  if (typeof q.explanation !== 'string' || q.explanation.length < 15) return 'no explanation'
  if (q.question.length < 25) return 'stem too short'
  const lower = q.options.map((o) => o.trim().toLowerCase())
  if (new Set(lower).size !== 4) return 'duplicate options'
  if (lower.some((o) => o.includes('above') && (o.includes('all') || o.includes('none')))) return 'all/none of the above'
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 4; j++) {
      // An option contained in another is a giveaway pair.
      if (i !== j && lower[i].length > 3 && lower[j].includes(lower[i])) return 'one option contains another'
    }
  }
  const stem = triviaStem(q.question)
  if (!stem) return 'empty stem'
  if (seenStems.has(stem)) return 'already in the bank'
  seenStems.add(stem)
  return ''
}

/**
 * The gate that matters: can the answer be found without the question?
 *
 * Three silly distractors and one sensible one makes a question a child answers
 * correctly while learning nothing. So the four options go to Claude with the
 * stem withheld, shuffled so position says nothing. If it picks the right one,
 * the distractors were doing the work and the question is thrown away.
 */
async function triviaOptionsGiveItAway(q) {
  const order = q.options.map((_, i) => i).sort(() => Math.random() - 0.5)
  const shown = order.map((i) => q.options[i])
  const correctShown = order.indexOf(q.correct)
  const lines = shown.map((o, i) => `${i}: ${o}`).join(NL)
  const text = await askTrivia(
    'Here are four answer options from a multiple-choice question. The question itself has been withheld.'
    + NL + NL + lines + NL + NL
    + 'Which one is most likely the correct answer, judged only on how the options look - length, specificity, how plausible each is as a "right answer"? Reply with the single digit and nothing else.',
    512, 'low')
  const digit = Array.from(String(text)).find((c) => c >= '0' && c <= '9')
  return digit !== undefined && Number(digit) === correctShown
}

async function generateTriviaBatch(avoidByTopic) {
  const angle = pickOne(TRIVIA_ANGLES)
  const topic = pickOne(TRIVIA_TOPICS)
  const avoid = (avoidByTopic[topic] || []).slice(-24)
  // Showing what has already been written on the topic is what stops a run
  // months in from rediscovering its own first week and throwing it all away.
  const already = avoid.length
    ? NL + 'These questions are already in the bank. Do not write anything that asks the same thing, even in different words:'
      + NL + avoid.map((a) => `- ${a}`).join(NL) + NL
    : ''
  const text = await askTrivia(
    `Write ${TRIVIA_BATCH} multiple-choice trivia questions for a bright 11-to-12-year-old preparing for a selective school test.`
    + NL + NL + `Topic: ${topic}` + NL + `Each one should be ${angle}.` + NL + already
    + NL + 'They must be genuinely hard. A well-read 12-year-old should get roughly half of them right. Avoid anything answerable by recognising the longest or most technical-sounding option: make every distractor something a reasonable person might choose.'
    + NL + NL + 'Return ONLY a JSON array, no other text:'
    + NL + `[{"question":"...","options":["A","B","C","D"],"correct":0,"category":"${topic}","explanation":"one sentence on why the answer is right"}]`,
    12000, 'medium')
  return firstJsonArray(text)
}

/** Every stem in the bank, and the questions grouped by topic for the prompt. */
async function readTriviaIndex() {
  const snap = await db.collection(TRIVIA_BANK).select('stem', 'question', 'category').get()
  const stems = new Set()
  const byTopic = {}
  snap.forEach((docSnap) => {
    const d = docSnap.data() || {}
    if (d.stem) stems.add(d.stem)
    const topic = String(d.category || '').toLowerCase()
    if (d.question) (byTopic[topic] = byTopic[topic] || []).push(d.question)
  })
  return { stems, byTopic, count: snap.size }
}

/**
 * The 60 hand-written questions, written in once.
 *
 * Without them the bank starts empty and the first nights are free to write
 * the same questions again, there being nothing to compare against.
 */
async function seedTriviaBank() {
  const seed = require('./triviaSeed.json')
  const batch = db.batch()
  for (const q of seed) {
    batch.set(db.collection(TRIVIA_BANK).doc(String(q.id)), {
      id: String(q.id),
      stem: triviaStem(q.question),
      question: q.question,
      options: q.options,
      correct: q.correct,
      category: q.category || 'General',
      explanation: q.explanation || '',
      source: 'seed',
      createdAt: Date.now(),
      usedOn: null,
    })
  }
  await batch.commit()
  return seed.length
}

// One implementation of the rotation, shared with the reading quest and
// covered by scripts/test-quest-logic.mjs across all sixteen cases. Two copies
// of a rule about where the right answer sits is one copy too many.
const { rotateAnswerTo, parseQuestions } = require('./questLogic')

/** Adds a night's worth, and says what it kept and what it threw away. */
async function topUpTriviaBank() {
  let index = await readTriviaIndex()
  if (index.count === 0) {
    const seeded = await seedTriviaBank()
    console.info(`triviaTopUp: seeded the bank with ${seeded} hand-written questions`)
    index = await readTriviaIndex()
  }
  if (index.count >= TRIVIA_TARGET) return { kept: 0, held: index.count, full: true }

  const batches = await Promise.all(
    Array.from({ length: TRIVIA_CALLS }, () =>
      generateTriviaBatch(index.byTopic).catch((e) => {
        console.warn('triviaTopUp: a generation call failed:', e.message)
        return []
      })))

  const rejected = { structure: 0, giveaway: 0 }
  const sound = []
  for (const q of batches.flat()) {
    if (index.count + sound.length >= TRIVIA_TARGET) break
    const why = triviaStructurallyOk(q, index.stems)
    if (why) { rejected.structure++; continue }
    sound.push(q)
  }
  // A failed check is not a rejection: the gate is there to throw away easy
  // questions, not questions that happened to meet a network error.
  const verdicts = await Promise.all(sound.map((q) =>
    triviaOptionsGiveItAway(q).catch(() => false)))

  const batch = db.batch()
  let kept = 0
  sound.forEach((q, i) => {
    if (verdicts[i]) { rejected.giveaway++; return }
    // Ids are never reused: the per-question accuracy statistics are keyed by
    // them, so an id that came round again would inherit another question's
    // record.
    const id = `n${Date.now().toString(36)}${i.toString(36)}`
    // Models put the right answer in the same place far too often - the
    // hand-written bank's first draft had it second in 44 of 60, which is 73%
    // for a child who reads nothing and always presses the second button. So
    // every question is rotated to a position taken in turn.
    const rotated = rotateAnswerTo(q, (index.count + kept) % 4)
    batch.set(db.collection(TRIVIA_BANK).doc(id), {
      id,
      stem: triviaStem(q.question),
      question: String(q.question).trim(),
      options: rotated.options,
      correct: rotated.correct,
      category: String(q.category || 'General').trim(),
      explanation: String(q.explanation).trim(),
      source: 'nightly',
      createdAt: Date.now(),
      usedOn: null,
    })
    kept++
  })
  if (kept) await batch.commit()
  return { kept, held: index.count + kept, rejected }
}

/**
 * One day's question, written where every browser can read it.
 *
 * Marking the question used in the same transaction is what keeps the whole
 * school on the same question and stops it coming round again next month.
 */
async function pickTriviaForDay(dayKey) {
  const dayRef = db.collection(DAILY_TRIVIA).doc(dayKey)
  if ((await dayRef.get()).exists) return { already: true }

  const unused = await db.collection(TRIVIA_BANK).where('usedOn', '==', null).limit(300).get()
  if (unused.empty) {
    console.warn(`triviaTopUp: nothing unused left in the bank for ${dayKey}`)
    return { none: true }
  }
  const chosen = unused.docs[Math.floor(Math.random() * unused.size)]
  const q = chosen.data()
  await db.runTransaction(async (tx) => {
    if ((await tx.get(dayRef)).exists) return
    tx.set(dayRef, {
      questionId: q.id,
      question: q.question,
      options: q.options,
      correct: q.correct,
      category: q.category,
      explanation: q.explanation,
      day: dayKey,
      pickedAt: Date.now(),
    })
    tx.update(chosen.ref, { usedOn: dayKey })
  })
  return { questionId: q.id }
}

/** A day key in Sydney time, which is the day the school is living in. */
function sydneyDayKey(offsetDays = 0) {
  const when = new Date(Date.now() + offsetDays * 86400000)
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(when)
}

exports.triviaTopUp = functions
  .region('australia-southeast1')
  .runWith({ timeoutSeconds: 540, memory: '512MB' })
  .pubsub.schedule('0 2 * * *')
  .timeZone(TZ)
  .onRun(async () => {
    // The day's question first, the top-up after. If generation fails or runs
    // out of time, the school still has a question in the morning.
    try {
      console.log('triviaTopUp: today', await pickTriviaForDay(sydneyDayKey(0)))
      console.log('triviaTopUp: tomorrow', await pickTriviaForDay(sydneyDayKey(1)))
    } catch (e) {
      console.error('triviaTopUp: picking the day failed:', e)
    }
    try {
      console.log('triviaTopUp:', await topUpTriviaBank())
    } catch (e) {
      console.error('triviaTopUp: topping up failed:', e)
    }
    return null
  })

/**
 * A teacher-triggered run, so the first night does not have to be waited for.
 *
 * `invoker: 'public'` is stated rather than left to the default, and it has to
 * be. Every other HTTPS function here was created back when Google gave new
 * ones an allUsers invoker automatically; new ones no longer get it, so this
 * one answered a flat 401 from Google's edge, before any of our code ran, and
 * the admin button on the dashboard did nothing. Public here means reachable,
 * not unguarded: the first thing the handler does is verifyCaller, and it
 * refuses anyone who is not an admin.
 */
exports.triviaTopUpRun = functions
  .region('australia-southeast1')
  .runWith({ timeoutSeconds: 540, memory: '512MB', invoker: 'public' })
  .https.onRequest((req, res) => {
    cors(req, res, async () => {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' })
      const caller = await verifyCaller(req)
      if (!caller || caller.admin !== true) return res.status(403).json({ error: 'Admin sign-in required' })
      try {
        const today = await pickTriviaForDay(sydneyDayKey(0))
        const tomorrow = await pickTriviaForDay(sydneyDayKey(1))
        const topUp = await topUpTriviaBank()
        return res.json({ today, tomorrow, topUp })
      } catch (e) {
        console.error('triviaTopUpRun failed:', e)
        return res.status(500).json({ error: String(e.message || e) })
      }
    })
  })

// --- The daily reading quest -------------------------------------------------
//
// Three reading tasks a day at two levels, each with six comprehension
// questions. The work is in questJob.js; this is only where it is wired to a
// clock and to an admin button.

const questJob = require('./questJob').make({ db, callClaude })

exports.questNightly = functions
  .region('australia-southeast1')
  .runWith({ timeoutSeconds: 540, memory: '1GB' })
  // After the trivia top-up, so the two are not competing for the same
  // minute of Claude's attention or the same function instance.
  .pubsub.schedule('30 2 * * *')
  .timeZone(TZ)
  .onRun(async () => {
    const dayKey = questJob.sydneyDayKey(0)
    try {
      const report = await questJob.runNight(dayKey)
      console.info(`questNightly ${dayKey}: set ${report.set}, made ${report.made.length}, `
        + `reused ${report.reused.length}, missed ${report.missed.length}`)
      for (const m of report.missed) console.warn(`questNightly missed ${m.slot}: ${m.why.join('; ')}`)
      return null
    } catch (e) {
      console.error('questNightly failed:', e)
      return null
    }
  })

// The same work on demand, so the first run need not wait for half past two.
exports.questNightlyRun = functions
  .region('australia-southeast1')
  .runWith({ timeoutSeconds: 540, memory: '1GB' })
  .https.onRequest((req, res) => {
    cors(req, res, async () => {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' })
      const caller = await verifyCaller(req)
      if (!caller || caller.admin !== true) return res.status(403).json({ error: 'Admin sign-in required' })
      try {
        const dayKey = String((req.body && req.body.day) || '').match(/^\d{4}-\d{2}-\d{2}$/)
          ? req.body.day
          : questJob.sydneyDayKey(0)
        const report = await questJob.runNight(dayKey)
        return res.json(report)
      } catch (e) {
        console.error('questNightlyRun failed:', e)
        return res.status(500).json({ error: String(e.message || e) })
      }
    })
  })

// A teacher taking a paper down. The rules forbid writing dailyQuest from a
// browser at all, so this is the only route - which is deliberate: a student
// who could edit that document could edit themselves the answers.
exports.questPull = functions
  .region('australia-southeast1')
  .runWith({ timeoutSeconds: 60, memory: '256MB' })
  .https.onRequest((req, res) => {
    cors(req, res, async () => {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' })
      const caller = await verifyCaller(req)
      if (!caller || caller.admin !== true) return res.status(403).json({ error: 'Admin sign-in required' })
      const day = String((req.body && req.body.day) || '')
      const paperId = String((req.body && req.body.paperId) || '')
      // An empty day is allowed, and means a banked paper that was never set.
      if (!paperId || (day && !/^\d{4}-\d{2}-\d{2}$/.test(day))) {
        return res.status(400).json({ error: 'A paper id is needed, and a day if it is set for one' })
      }
      try {
        return res.json(await questJob.pullPaper(day, paperId))
      } catch (e) {
        console.error('questPull failed:', e)
        return res.status(500).json({ error: String(e.message || e) })
      }
    })
  })

// A banked paper placed on, or taken off, a particular day.
//
// Here for the same reason questPull is: the rules forbid writing dailyQuest
// from a browser at all, because a student who could edit that document could
// edit themselves the answers.
exports.questSchedule = functions
  .region('australia-southeast1')
  .runWith({ timeoutSeconds: 60, memory: '256MB' })
  .https.onRequest((req, res) => {
    cors(req, res, async () => {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' })
      const caller = await verifyCaller(req)
      if (!caller || caller.admin !== true) return res.status(403).json({ error: 'Admin sign-in required' })

      const day = String((req.body && req.body.day) || '')
      const paperId = String((req.body && req.body.paperId) || '')
      const off = (req.body && req.body.off) === true
      if (!paperId || !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
        return res.status(400).json({ error: 'A day and a paper id are needed' })
      }
      try {
        const out = off
          ? await questJob.unschedulePaper(day, paperId)
          : await questJob.schedulePaper(day, paperId)
        if (out.scheduled || out.unscheduled) {
          console.info(`questSchedule: ${off ? 'took' : 'put'} ${paperId} ${off ? 'off' : 'on'} ${day} `
            + `by ${caller.name || caller.uid || 'an admin'}`)
        }
        return res.json(out)
      } catch (e) {
        console.error('questSchedule failed:', e)
        return res.status(500).json({ error: String(e.message || e) })
      }
    })
  })

// A passage a teacher wrote or chose, turned into a paper and banked.
//
// Here rather than in the browser for two reasons. The rules forbid writing
// readingQuests from a browser at all, which is the same reason questPull
// exists. And the question plan, the rotation and the giveaway gate are in
// questJob.js with tests around them - a second copy of that in a React
// component would be the copy that drifts.
//
// The night spends what this banks: a teacher's paper is used ahead of
// anything the generator would write, so adding passages when there is time
// is all that is asked of anybody.
exports.questAddPassage = functions
  .region('australia-southeast1')
  .runWith({ timeoutSeconds: 300, memory: '512MB' })
  .https.onRequest((req, res) => {
    cors(req, res, async () => {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' })
      const caller = await verifyCaller(req)
      if (!caller || caller.admin !== true) return res.status(403).json({ error: 'Admin sign-in required' })

      const body = req.body || {}
      // Checked here as well as in paperFromPassage, because a passage of a
      // megabyte would otherwise be paid for before it was refused.
      const text = String(body.text || '')
      if (text.length > 80000) {
        return res.status(400).json({ error: 'That passage is far longer than a reading task; 80,000 characters is the limit.' })
      }

      try {
        // Two paths, chosen by whether the teacher brought questions. The
        // parse happens here rather than in the browser so the format has one
        // implementation: a copy of it in the client would be a second thing
        // to keep in step, and the thing that drifted would be the meaning of
        // the star that marks the right answer.
        const wrote = String(body.questionsText || '').trim()
        let out
        if (wrote) {
          const { questions, faults } = parseQuestions(wrote)
          if (faults.length) {
            // Reported before the paper is built, because a passage is fine
            // and the fault is in the textarea - saying "no inference
            // question" on top of "question 4 has no star" would bury the
            // fault that is actually fixable.
            return res.json({ banked: false, why: faults, advisory: [] })
          }
          out = questJob.paperFromImport({
            genre: body.genre,
            band: body.band,
            title: body.title,
            text,
            attribution: body.attribution,
            licence: body.licence,
            sourceUrl: body.sourceUrl,
            writtenBy: caller.name || null,
            questions,
          })
        } else {
          out = await questJob.paperFromPassage({
            genre: body.genre,
            band: body.band,
            title: body.title,
            text,
            attribution: body.attribution,
            licence: body.licence,
            sourceUrl: body.sourceUrl,
            writtenBy: caller.name || null,
          })
        }
        if (!out.paper) {
          return res.json({ banked: false, why: out.why, advisory: out.advisory })
        }
        const banked = await questJob.bankPaper(out.paper)
        console.info(`questAddPassage: banked ${banked.id} (${out.paper.genre}/${out.paper.band}) `
          + `"${out.paper.title}" by ${caller.name || 'a teacher'}, `
          + `questions by ${out.paper.questionsBy}`)
        return res.json({
          banked: true,
          id: banked.id,
          quizSetId: banked.quizSetId,
          title: out.paper.title,
          questions: out.paper.questions.length,
          questionsBy: out.paper.questionsBy,
          readability: out.paper.readability,
          minutes: out.paper.minutes,
          why: out.why,
          advisory: out.advisory,
        })
      } catch (e) {
        console.error('questAddPassage failed:', e)
        return res.status(500).json({ error: String(e.message || e) })
      }
    })
  })
