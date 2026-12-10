/**
 * A whole night of the reading quest, driven against fakes.
 *
 *   node scripts/test-quest-job.mjs
 *
 * Firestore, Claude and Project Gutenberg are all replaced with stubs, so this
 * exercises the parts no pure-function test can reach: the six slots, the
 * banking, the dedup, the fallback to the bank when a slot fails, and what
 * happens when a check vetoes a passage or a question. It costs nothing and
 * touches nothing.
 *
 * Four of the six are generated, not six. News is supplied by teachers, so a
 * night whose bank holds no news paper fills the essay and fiction slots and
 * reports the news ones as missed, with the reason. That is the ordinary case
 * here because the stub bank starts empty; the nights further down that stock
 * a news paper first are the ones that show a full day.
 *
 * What it cannot tell you is whether the questions are any good. That needs a
 * real model and a teacher reading a week of them.
 *
 * Nor can it tell you whether a query will run. The fake store filters and
 * sorts in memory and asks nothing of indexes, so the bank fallback passed
 * here while the real query - two equality filters and an order-by - would
 * have failed with FAILED_PRECONDITION on the first night it was needed. The
 * composite index is declared in firestore.indexes.json; nothing in this file
 * would notice if it were removed.
 */
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const questJob = require('../functions/questJob.js')
const QL = require('../functions/questLogic.js')

let pass = 0
const fails = []
const ok = (name, cond, detail) => {
  if (cond) { pass++; console.log(`pass  ${name}`) } else {
    fails.push(name); console.log(`FAIL  ${name}${detail ? `\n        ${detail}` : ''}`)
  }
}
const eq = (name, got, want) => {
  const same = JSON.stringify(got) === JSON.stringify(want)
  ok(name, same, same ? '' : `got ${JSON.stringify(got)}\n        want ${JSON.stringify(want)}`)
}

// --- a book the stub Gutenberg serves ------------------------------------

// Calibrated rather than guessed: the blend measures grade 7 and fits the
// lower band, the denser lines measure grade 11 and fit the upper one. A
// fixture that fits neither makes every assertion below vacuous.
const EASY = [
  'The lamp at the top of the tower turned slowly all through the night.',
  'Tom carried the oil up the stairs in a can that had a long spout.',
  'He counted ninety-two steps each time he climbed up to the bright lamp.',
  'The light went far out to sea so that the ships could find the way.',
]
const DENSE = [
  'At the summit the freezing air gathered moisture across the enormous curving glass panels.',
  'The beam travelled many kilometres across the water, warning distant vessels about the dangerous rocks.',
  'During one December storm the powerful westerly wind rattled the shutters of their stone cottage.',
  'By morning the dangerous weather had retreated and every anchored vessel remained completely undamaged.',
]
const BLEND = EASY.flatMap((e, i) => [e, DENSE[i]])

const chapterOf = (n, lines, paragraphs) => [
  `CHAPTER ${n}. The Light`, '',
  ...Array.from({ length: paragraphs }, () => `${lines.join(' ')}\n`),
].join('\n')

const FAKE_BOOK = [
  '*** START OF THE PROJECT GUTENBERG EBOOK THE LIGHT ***',
  '',
  // Lower-band chapters, then upper-band ones, so one book serves both.
  chapterOf(1, BLEND, 8),
  chapterOf(2, BLEND, 8),
  chapterOf(3, DENSE, 16),
  chapterOf(4, DENSE, 16),
  chapterOf(5, BLEND, 8),
  chapterOf(6, DENSE, 16),
  '',
  '*** END OF THE PROJECT GUTENBERG EBOOK THE LIGHT ***',
].join('\n')

// --- a fake Firestore ----------------------------------------------------

function fakeDb() {
  const store = new Map()   // 'collection/id' -> document
  const calls = { sets: 0, selects: 0, queries: 0 }

  const docsIn = (name) => [...store.entries()]
    .filter(([k]) => k.startsWith(`${name}/`))
    .map(([, v]) => v)

  const snapOf = (rows) => ({
    size: rows.length,
    docs: rows.map((r) => ({ data: () => r, id: r.id })),
    forEach: (fn) => rows.forEach((r) => fn({ data: () => r, id: r.id })),
  })

  const query = (name, filters, order, limit) => ({
    where: (field, op, value) => query(name, [...filters, { field, value }], order, limit),
    orderBy: (field, dir) => query(name, filters, { field, dir }, limit),
    limit: (n) => query(name, filters, order, n),
    select: () => { calls.selects++; return query(name, filters, order, limit) },
    get: async () => {
      calls.queries++
      let rows = docsIn(name).filter((r) => filters.every((f) => r[f.field] === f.value))
      if (order) {
        rows = [...rows].sort((a, b) => String(a[order.field] || '').localeCompare(String(b[order.field] || '')))
        if (order.dir === 'desc') rows.reverse()
      }
      if (limit) rows = rows.slice(0, limit)
      return snapOf(rows)
    },
  })

  return {
    calls,
    store,
    collection: (name) => ({
      ...query(name, [], null, null),
      doc: (id) => ({
        set: async (value, options) => {
          calls.sets++
          const key = `${name}/${id}`
          const prev = store.get(key)
          store.set(key, options && options.merge ? { ...(prev || {}), ...value } : value)
        },
        get: async () => {
          const v = store.get(`${name}/${id}`)
          return { exists: !!v, data: () => v }
        },
      }),
    }),
  }
}

// --- a fake Claude -------------------------------------------------------

/**
 * Replies keyed off what the prompt is asking for.
 *
 * `behaviour` lets a test make one thing go wrong at a time: an unsuitable
 * passage, a question answerable without reading, malformed JSON.
 */
function fakeClaude(behaviour) {
  const b = behaviour || {}
  const log = []
  const reply = (text) => ({
    status: 200,
    body: JSON.stringify({ content: [{ type: 'thinking', thinking: '...' }, { type: 'text', text }] }),
  })

  /** Questions of exactly the types named, in that order. */
  const ofTypes = (types) => JSON.stringify(
    types.map((t, i) => ({
      type: t,
      question: `A ${t} question, number ${i + 1}: what does the passage say about the lamp?`,
      options: [`One ${t} ${i}`, `Two ${t} ${i}`, `Three ${t} ${i}`, `Four ${t} ${i}`],
      correct: i % 4,
      explanation: `The paragraph about the stairs settles this ${t} question, number ${i + 1}.`,
    })),
  )

  const questions = (count) => JSON.stringify(
    Array.from({ length: count }, (_, i) => ({
      type: QL.QUESTION_PLAN[i % QL.QUESTION_PLAN.length],
      question: `Question ${i + 1}: what does the passage say about the keeper and his lamp?`,
      options: [`First option ${i}`, `Second option ${i}`, `Third option ${i}`, `Fourth option ${i}`],
      correct: i === 2 ? 0 : ((i % 3) + 1),
      explanation: `The passage settles this in the paragraph about the stairs and the lamp, number ${i + 1}.`,
    })),
  )

  return {
    log,
    call: async (body) => {
      const prompt = String(body.messages[0].content)
      log.push({
        prompt: prompt.slice(0, 60),
        model: body.model,
        tools: (body.tools || []).map((t) => t.type),
      })

      // The one call the job makes before anything else, to find out whether
      // the model is reachable at all.
      if (/Reply with one word: ready/.test(prompt)) {
        if (b.unreachable) return { status: 404, body: '{"error":{"message":"model not found"}}' }
        return reply('ready')
      }
      if (/Is it suitable/.test(prompt)) {
        if (b.unsuitable) return reply('{"suitable": false, "why": "a character is injured in detail"}')
        return reply('{"suitable": true}')
      }
      if (/Guess the answer from general knowledge/.test(prompt)) {
        // The job treats a correct guess as a giveaway. Answering "A" marks
        // the one question whose answer sits at index 0; a reply with no
        // letter in it is what the job reads as "could not tell", which is
        // the branch that keeps the question. An earlier version of this stub
        // answered "D" and silently removed the only inference question,
        // failing every paper.
        return reply(b.giveaway ? 'A' : 'none of them')
      }
      if (/multiple-choice questions/.test(prompt)) {
        if (b.badQuestionJson) return reply('I could not write those questions.')
        // A top-up round names its types and says why it is being asked.
        const topUp = /could be answered without reading/.test(prompt)
        if (topUp) {
          b.topUps = (b.topUps || 0) + 1
          if (b.topUpFails) return reply('I could not write those either.')
          const types = QL.REQUIRED_TYPES.filter((t) => new RegExp(`two ${t} questions`).test(prompt))
          b.toppedUpTypes = types
          // However many the round actually asked for, not two per type.
          // A paper three questions short of six and missing only one type
          // asks for six, and a stub that always answered with two left it
          // one short - which is the real job's failure, not the stub's.
          const asked = Number((/Write (\d+) multiple-choice/.exec(prompt) || [])[1]) || types.length * 2
          const spread = Array.from({ length: asked }, (_, i) => types[i % types.length])
          return reply(ofTypes(spread))
        }
        // An exact set of types for the first round, to build the awkward
        // case: six good questions that between them still miss a type the
        // paper check demands.
        if (b.firstRoundTypes) return reply(ofTypes(b.firstRoundTypes))
        if (b.withhold) {
          // Everything except the withheld type, which is what the giveaway
          // gate taking the only inference question looks like from here.
          return reply(ofTypes(QL.QUESTION_PLAN.filter((t) => t !== b.withhold)))
        }
        return reply(questions(b.fewQuestions ? 3 : 8))
      }
      if (/Write a short news report/.test(prompt)) {
        if (b.badNewsJson) return reply('Here is a report, but not as JSON.')
        if (b.newsNoSources) {
          return reply(JSON.stringify({ headline: 'A reef recovers', paragraphs: [BLEND.join(' ')], sources: [] }))
        }
        // Written to the band the brief asks for: the blend measures grade 7
        // and suits the lower band at five paragraphs, the denser lines
        // measure grade 11 and suit the upper one at twelve.
        const upper = /Year 9/.test(prompt)
        return reply(JSON.stringify({
          headline: 'Coral cover rises on the northern reef',
          paragraphs: upper
            ? Array.from({ length: 12 }, () => DENSE.join(' '))
            : Array.from({ length: 5 }, () => BLEND.join(' ')),
          sources: ['https://example.org/a', 'https://example.org/b', 'https://example.org/c'],
        }))
      }
      throw new Error(`fakeClaude got an unexpected prompt: ${prompt.slice(0, 80)}`)
    },
  }
}

// Gutenberg, stubbed. Every book id serves the same calibrated text.
let fetches = 0
globalThis.fetch = async (url) => {
  fetches++
  if (!String(url).includes('gutenberg.org')) throw new Error(`unexpected fetch: ${url}`)
  return { ok: true, status: 200, text: async () => FAKE_BOOK }
}

const run = async (behaviour) => {
  const db = fakeDb()
  const claude = fakeClaude(behaviour)
  const job = questJob.make({ db, callClaude: claude.call })
  const report = await job.runNight('2026-11-03')
  return { db, claude, job, report }
}

// --- a night that goes well ---------------------------------------------

{
  fetches = 0
  const { db, report, claude } = await run()

  eq('the four generated slots are set', report.set, 4)
  eq('all four were generated rather than reused', report.made.length, 4)
  eq('the news slots are the only ones missed',
    report.missed.map((m) => m.slot).sort(), ['news/y6', 'news/y9'])
  ok('and they say a teacher supplies them',
    report.missed.every((m) => m.why.join(' ').includes('supplied by teachers')),
    JSON.stringify(report.missed))

  const bank = [...db.store.keys()].filter((k) => k.startsWith('readingQuests/'))
  eq('four papers are banked', bank.length, 4)

  const daily = db.store.get('dailyQuest/2026-11-03')
  ok('the day is written', !!daily)
  eq('the day holds four papers', daily.papers.length, 4)
  eq('the day is labelled', daily.day, '2026-11-03')

  const slots = daily.papers.map((p) => `${p.genre}/${p.band}`).sort()
  eq('one paper per generated genre and band', slots,
    ['essay/y6', 'essay/y9', 'fiction/y6', 'fiction/y9'])

  // The day's document is an index now: a card's worth of each paper, and the
  // id of the quiz set that holds the passage and the questions. Everything
  // below that needs the paper itself reads the banked copy, and everything
  // that needs what a student will sit reads the set.
  const banked = (entry) => db.store.get(`readingQuests/${entry.id}`)
  const setFor = (entry) => db.store.get(`quizSets/${entry.quizSetId}`)

  ok('no paper carries its questions in the day index',
    daily.papers.every((p) => p.questions === undefined && p.text === undefined))
  ok('every card names its quiz set', daily.papers.every((p) => p.quizSetId === `quest-${p.id}`))
  eq('every card says how many questions', daily.papers.map((p) => p.questionCount), [6, 6, 6, 6])

  // Every paper must survive the same check the job applies before banking.
  const faults = daily.papers.flatMap((p) => QL.paperStructurallyOk(banked(p)).map((f) => `${p.genre}/${p.band}: ${f}`))
  eq('every paper passes the structural check', faults, [])

  eq('every paper has six questions', daily.papers.map((p) => banked(p).questions.length), [6, 6, 6, 6])

  // The answer is rotated to a position taken in turn as each is written, so a
  // child pressing the same button every time scores a quarter.
  const positions = daily.papers.flatMap((p) => banked(p).questions.map((q) => q.correct)).sort()
  eq('answers are spread across the four positions', [...new Set(positions)], [0, 1, 2, 3])

  // --- the quiz set is the paper a student actually sits ------------------
  eq('one quiz set per paper',
    [...db.store.keys()].filter((k) => k.startsWith('quizSets/')).length, 4)
  ok('every set is marked as a quest paper', daily.papers.every((p) => setFor(p).questPaper === true))
  ok('every set is untimed and resumable', daily.papers.every((p) => setFor(p).homeworkMode === true))
  ok('every set is dated', daily.papers.every((p) => setFor(p).questDay === '2026-11-03'))
  eq('every set has six questions', daily.papers.map((p) => setFor(p).questions.length), [6, 6, 6, 6])
  ok('every question is multiple choice',
    daily.papers.every((p) => setFor(p).questions.every((q) => q.type === 'multiple-choice')))
  ok('every question carries the passage',
    daily.papers.every((p) => setFor(p).questions.every((q) => q.text.includes(banked(p).text.slice(0, 60)))))
  ok('the passage credits its source',
    daily.papers.every((p) => setFor(p).questions[0].text.includes(banked(p).attribution)))
  // The generator says `question`/`correct`; a quiz set says `prompt`/
  // `correctIndex`, and the whole point of the mapping is that nothing
  // downstream has to know about the first pair.
  ok('the question travels as the prompt',
    daily.papers.every((p) => setFor(p).questions.every((q, i) => q.prompt === banked(p).questions[i].question)))
  ok('the answer travels as the index',
    daily.papers.every((p) => setFor(p).questions.every((q, i) => q.correctIndex === banked(p).questions[i].correct)))
  ok('every question has a stable id',
    daily.papers.every((p) => setFor(p).questions.every((q, i) => q.id === `${p.id}-q${i + 1}`)))
  ok('the explanations come across',
    daily.papers.every((p) => setFor(p).questions.every((q) => q.explanation.length > 0)))

  const news = daily.papers.filter((p) => p.genre === 'news')
  ok('the news pieces are our own text', news.every((p) => p.licence === 'original'))
  ok('the news pieces cite their sources', news.every((p) => p.sources && p.sources.length >= 3))
  const books = daily.papers.filter((p) => p.genre !== 'news')
  ok('book extracts are marked public domain', books.every((p) => p.licence === 'public-domain'))
  ok('book extracts link to the work', books.every((p) => /gutenberg.org\/ebooks\//.test(p.sourceUrl)))
  ok('book extracts name the author', books.every((p) => /\.\s*Public domain\.$/.test(p.attribution)),
    books.map((p) => p.attribution).join(' | '))

  ok('every passage is at its own band',
    daily.papers.every((p) => !QL.passageFitsBand(banked(p).text, p.band)),
    daily.papers.map((p) => `${p.band}:${QL.passageFitsBand(banked(p).text, p.band)}`).join(' | '))

  // Web search was only ever for the news slot, and the night no longer
  // writes news. So a night should now search the web not at all - a search
  // here would be a bill for a genre nobody is generating.
  const searching = claude.log.filter((c) => c.tools.length)
  eq('a night searches the web not at all', searching.length, 0)

  ok('books were fetched, not imagined', fetches >= 4, `${fetches} fetches`)
}

// --- the same book is not mined twice ------------------------------------

{
  const { db, job } = await run()
  // A second night reads the index the first night wrote, so the chapters
  // already used must not come back.
  const index = await job.readIndex()
  ok('the second night sees the first night in the index', index.count === 4, `count ${index.count}`)

  // Only the bank, not the day document beside it in the same fake store.
  const bankRows = [...db.store.entries()]
    .filter(([k]) => k.startsWith('readingQuests/'))
    .map(([, v]) => v)
  const extracts = bankRows.filter((p) => p.genre !== 'news')
  ok('each banked extract records its chapter', extracts.every((p) => !!p.chapter),
    JSON.stringify(extracts.map((p) => p.chapter)))

  // Uniqueness is per work, not per chapter name: the stub serves the same
  // text for every catalogue number, so two different books legitimately
  // both offer a "CHAPTER 1". What must not repeat is the source key.
  const keys = bankRows.map((p) => p.sourceKey)
  ok('every banked paper has a source key', keys.every(Boolean), JSON.stringify(keys))
  eq('no two papers share a source key', new Set(keys).size, keys.length)
}

// --- a passage the suitability check vetoes ------------------------------

{
  const { report, db } = await run({ unsuitable: true })
  eq('an unsuitable night sets nothing', report.set, 0)
  eq('nothing unsuitable is banked', [...db.store.keys()].filter((k) => k.startsWith('readingQuests/')).length, 0)
  ok('no day document is written', !db.store.get('dailyQuest/2026-11-03'))
  ok('every slot says why it failed', report.missed.length === 6,
    JSON.stringify(report.missed.map((m) => m.slot)))
  ok('the generated slots blame the suitability check',
    report.missed.filter((m) => QL.isGenerated(m.slot.split('/')[0]))
      .every((m) => m.why.join(' ').includes('unsuitable')),
    JSON.stringify(report.missed.slice(0, 1)))
}

// --- questions that give themselves away --------------------------------

{
  const { report, claude, job } = await run({ giveaway: true })
  // The stub answers "A", so every question whose answer is at index 0 is
  // treated as answerable without the passage and dropped. Eight questions
  // with answers cycling through four positions leaves six, which is exactly
  // the margin the job generates for.
  eq('a night still completes when a question is dropped', report.set, 4)
  const dropped = report.made.flatMap((m) => m.dropped || [])
  ok('the dropped questions are reported', dropped.some((d) => /answerable without the passage/.test(d)),
    JSON.stringify(dropped.slice(0, 2)))
  // The reason has to carry the question, or it cannot be acted on: the whole
  // December diagnosis stalled on a log that said only "a detail question".
  ok('and each names the question it dropped',
    dropped.filter((d) => /answerable without the passage/.test(d))
      .every((d) => /- ".+"$/.test(d)),
    JSON.stringify(dropped.slice(0, 2)))

  // The gate asks a lighter model than the one that writes, because the one
  // that writes answers comprehension questions by elimination and rejected
  // everything. Asserted here because it is a one-word change to undo and a
  // silent one to get wrong.
  const guesses = claude.log.filter((c) => /^A reading comprehension question/.test(c.prompt))
  ok('the giveaway gate asks the lighter model', guesses.length > 0
    && guesses.every((c) => c.model === job.GIVEAWAY_MODEL),
    JSON.stringify([...new Set(guesses.map((c) => c.model))]))
  ok('and the writing is still done by the quest model',
    claude.log.filter((c) => !/^A reading comprehension question/.test(c.prompt))
      .every((c) => c.model !== job.GIVEAWAY_MODEL))
}

// --- the giveaway gate, on its own ---------------------------------------

// Four options means a model that has not read the passage is right one time
// in four by chance. A single trial therefore discarded a quarter of every
// sound question written, which is what starved the slots in production. The
// gate is tested here directly rather than through a night, because what
// matters is how many times it asks and what it concludes - not the paper.
{
  const gate = (answers) => {
    const asked = []
    const job = questJob.make({
      db: fakeDb(),
      callClaude: async (body) => {
        asked.push(String(body.messages[0].content).slice(0, 20))
        const text = answers[Math.min(asked.length - 1, answers.length - 1)]
        return { status: 200, body: JSON.stringify({ content: [{ type: 'text', text }] }) }
      },
    })
    return { job, asked }
  }
  const Q = { question: 'What did the keeper carry?', options: ['Oil', 'Rope', 'Bread', 'Coal'], correct: 0 }

  eq('three trials is the rule', questJob.make({ db: fakeDb(), callClaude: async () => {} }).GIVEAWAY_TRIALS, 3)

  {
    const { job, asked } = gate(['A', 'A', 'A'])
    ok('a question guessed right three times running is a giveaway',
      await job.answerableWithoutReading(Q))
    eq('and it took all three trials to say so', asked.length, 3)
  }
  {
    // The case the old gate got wrong: chance favoured the model once.
    const { job, asked } = gate(['A', 'C'])
    ok('a question guessed right once and then wrong is kept',
      !(await job.answerableWithoutReading(Q)))
    eq('and the trials stopped at the wrong guess', asked.length, 2)
  }
  {
    const { job, asked } = gate(['A', 'A', 'B'])
    ok('twice lucky is still not a giveaway', !(await job.answerableWithoutReading(Q)))
    eq('the third trial settled it', asked.length, 3)
  }
  {
    const { job, asked } = gate(['D'])
    ok('a question guessed wrong first time is kept', !(await job.answerableWithoutReading(Q)))
    eq('at the cost of one call, not three - which is why three trials are affordable',
      asked.length, 1)
  }
  {
    const { job, asked } = gate(['I could not say'])
    ok('a reply with no letter in it keeps the question',
      !(await job.answerableWithoutReading(Q)))
    eq('and asks no further', asked.length, 1)
  }
  {
    const job = questJob.make({
      db: fakeDb(),
      callClaude: async () => { throw new Error('credit balance is too low') },
    })
    ok('a gate that cannot run keeps the question rather than losing the night',
      !(await job.answerableWithoutReading(Q)))
  }
}

// --- a short first round is topped up rather than thrown away -----------

// A passage that has been downloaded, measured and passed as suitable is too
// expensive to discard because the first round of questions came back short.
{
  const { report } = await run({ fewQuestions: true })
  eq('three questions becomes a paper after a top-up', report.set, 4)
  const notes = report.made.flatMap((m) => m.dropped || []).join(' ')
  ok('the top-up is recorded', /topping up: 3 kept/.test(notes), notes.slice(0, 200))
}

// The failure this exists to prevent: the giveaway gate takes the only
// question of a required type, and a perfectly good passage dies for it.
{
  const { report } = await run({ withhold: 'inference' })
  eq('a missing required type is asked for again, not fatal', report.set, 4)
  const notes = report.made.flatMap((m) => m.dropped || []).join(' ')
  ok('the missing type is named', /missing inference/.test(notes), notes.slice(0, 200))
}

// A full paper that still misses a required type has to drop something to
// make room, and the thing it drops must be a type the paper does not require.
{
  const { report } = await run({
    firstRoundTypes: ['gist', 'gist', 'vocabulary', 'vocabulary', 'purpose', 'detail'],
  })
  eq('a full paper missing a required type is still set', report.set, 4)
  const notes = report.made.flatMap((m) => m.dropped || []).join(' ')
  ok('room was made for the inference question by dropping a spare one',
    /made room for a inference question by dropping a (gist|vocabulary|purpose) one/.test(notes),
    notes.slice(0, 300))
}

// The other side of the relaxed spec: a full paper missing only a type the
// paper does not require is set as it stands, with no second round at all.
// Under the old spec this paper was short of vocabulary and purpose, and a
// passage that had been downloaded, measured and checked died for it.
{
  // The stub counts its top-up rounds on the behaviour object it was handed,
  // so that is what has to be read afterwards - not the stub it returns.
  const behaviour = {
    firstRoundTypes: ['gist', 'detail', 'detail', 'detail', 'inference', 'inference'],
  }
  const { report } = await run(behaviour)
  eq('a paper with no vocabulary or purpose question is set', report.set, 4)
  eq('and nothing was topped up to get there', behaviour.topUps, undefined)
}

// --- too few questions, and the top-up cannot help ----------------------

{
  const { report } = await run({ fewQuestions: true, topUpFails: true })
  eq('three questions is not a paper when the top-up fails too', report.set, 0)
  const shortfall = report.missed.filter((m) => QL.isGenerated(m.slot.split('/')[0]))
  ok('the shortfall is named', shortfall.length > 0
    && shortfall.every((m) => m.why.join(' ').includes('questions, want 6')),
    JSON.stringify(report.missed.slice(0, 1)))
  ok('the top-up is recorded as tried',
    shortfall.every((m) => m.why.join(' ').includes('topping up')),
    JSON.stringify(shortfall.slice(0, 1)))
}

// --- the reply is JSON, dressed up ---------------------------------------

// "Reply with JSON only" is a request, not a guarantee. A model that fences
// its reply or writes a sentence first is being perfectly reasonable, and the
// old extractor read a bracket in the preamble as the start of the array and
// then reported that no questions came back.
{
  const job = questJob.make({ db: fakeDb(), callClaude: async () => {} })
  const fj = job.firstJson
  eq('a bare array', fj('[{"a":1}]', '[', ']'), [{ a: 1 }])
  eq('a fenced array', fj('```json\n[{"a":1}]\n```', '[', ']'), [{ a: 1 }])
  eq('a preamble that contains a bracket',
    fj('Here are the questions [as requested]:\n[{"a":1}]', '[', ']'), [{ a: 1 }])
  eq('a closing remark', fj('[{"a":1}]\nHope that helps [truly].', '[', ']'), [{ a: 1 }])
  eq('an object after a sentence', fj('Sure. {"suitable": true}', '{', '}'), { suitable: true })
  eq('no JSON at all', fj('I would rather not.', '[', ']'), null)
  // [1] parses, but a list of numbers is not a list of questions.
  eq('a sentence with brackets but no JSON', fj('See [1] and [2].', '[', ']'), null)
  eq('an empty array is no answer either', fj('[]', '[', ']'), null)
}

// --- the model cannot be reached at all ---------------------------------

// This is what the first real night looked like from the outside: six papers
// refused as unsuitable. An unreachable model must not be reported as six
// unsuitable passages, and must not cost sixty calls to discover.
{
  const db = fakeDb()
  const claude = fakeClaude({ unreachable: true })
  const job = questJob.make({ db, callClaude: claude.call })
  const report = await job.runNight('2026-11-03')

  eq('nothing is set', report.set, 0)
  ok('it is reported as an error, not as missed slots', /could not be reached/.test(report.error || ''),
    JSON.stringify(report))
  ok('the status comes through', /404/.test(report.error || ''), report.error)
  eq('no slot is blamed', report.missed, [])
  eq('it costs one call, not sixty', claude.log.length, 1)
  eq('nothing is written', [...db.store.keys()], [])
}

// --- a model that does not reply with JSON ------------------------------

{
  const { report } = await run({ badQuestionJson: true })
  eq('a reply that is not JSON sets nothing', report.set, 0)
  ok('it says no questions came back',
    report.missed.filter((m) => QL.isGenerated(m.slot.split('/')[0]))
      .every((m) => m.why.join(' ').includes('no questions came back')),
    JSON.stringify(report.missed.slice(0, 1)))
}

// --- news comes from the bank or not at all ------------------------------

// The change this suite exists to pin down. The generator used to write news
// and could not: a report has to be true, which means reading several live
// sources and agreeing the facts between them, and what came back was an
// index page and an honest refusal. So the night no longer asks. A news slot
// is filled by a paper a teacher banked, or it is missed and says so.
{
  const { report, db, claude } = await run()
  eq('no news paper is set when the bank holds none', report.set, 4)
  const daily = db.store.get('dailyQuest/2026-11-03')
  ok('and none is on the day', daily.papers.every((p) => p.genre !== 'news'))
  ok('nothing was banked for news either',
    [...db.store.values()].every((v) => v.genre !== 'news'))
  ok('and no news report was paid for',
    claude.log.every((c) => !/news|headline/i.test(c.prompt)),
    JSON.stringify(claude.log.filter((c) => /news|headline/i.test(c.prompt)).map((c) => c.prompt.slice(0, 60))))
}

// --- the bank covers a slot that fails ----------------------------------

{
  // A good night first, so the bank has something in it.
  const db = fakeDb()
  const good = questJob.make({ db, callClaude: fakeClaude().call })
  await good.runNight('2026-11-03')
  const banked = [...db.store.keys()].filter((k) => k.startsWith('readingQuests/')).length
  eq('the bank is stocked by the first night', banked, 4)

  // Then a night where nothing can be generated at all.
  const bad = questJob.make({ db, callClaude: fakeClaude({ badQuestionJson: true }).call })
  const report = await bad.runNight('2026-11-04')

  ok('a failed night falls back to the bank', report.set === 4, `set ${report.set}`)
  eq('every generated slot was reused rather than made', report.reused.length, 4)
  const daily = db.store.get('dailyQuest/2026-11-04')
  eq('the second day is set from the bank', daily.papers.length, 4)
  eq('no paper is set twice in one day', new Set(daily.papers.map((p) => p.id)).size, 4)
  const reset = [...db.store.values()].filter((p) => p.timesSet === 2).length
  eq('a reused paper records being set again', reset, 4)

  // A reused paper lands on the quiz set it already had, because the attempts
  // sat against it and the teacher's edits are both keyed to that id.
  eq('reuse writes no second set',
    [...db.store.keys()].filter((k) => k.startsWith('quizSets/')).length, 4)
  ok('a reused set is dated to the day it is set again',
    daily.papers.every((p) => db.store.get(`quizSets/${p.quizSetId}`).questDay === '2026-11-04'))
}

// --- a teacher's edit survives the paper being set again -----------------

{
  const db = fakeDb()
  const job = questJob.make({ db, callClaude: fakeClaude().call })
  await job.runNight('2026-11-03')

  const first = db.store.get('dailyQuest/2026-11-03').papers[0]
  const key = `quizSets/${first.quizSetId}`

  // A teacher finds a wrong answer and fixes it, the way they would fix any
  // other paper: in the quiz editor, on the quiz set.
  const edited = db.store.get(key)
  edited.questions[0].prompt = 'What did the teacher decide this should ask?'
  edited.questions[0].correctIndex = 3
  edited.friendlyTitle = 'Renamed by a teacher'
  db.store.set(key, edited)

  // Months later the bank fills a slot with that same paper.
  const bad = questJob.make({ db, callClaude: fakeClaude({ badQuestionJson: true }).call })
  await bad.runNight('2026-11-04')

  const after = db.store.get(key)
  eq("the teacher's question is still there", after.questions[0].prompt,
    'What did the teacher decide this should ask?')
  eq("the teacher's answer is still there", after.questions[0].correctIndex, 3)
  eq("the teacher's title is still there", after.friendlyTitle, 'Renamed by a teacher')
  eq('but the set knows which day it is set for', after.questDay, '2026-11-04')
}

// --- a teacher pulling a paper ------------------------------------------

{
  const db = fakeDb()
  const job = questJob.make({ db, callClaude: fakeClaude().call })
  await job.runNight('2026-11-03')
  // A second day, so the bank holds more than the six currently set and a
  // pulled slot has something to be refilled from.
  await job.runNight('2026-11-04')

  const before = db.store.get('dailyQuest/2026-11-04')
  const victim = before.papers.find((p) => p.genre === 'fiction')
  const out = await job.pullPaper('2026-11-04', victim.id)

  ok('the paper is pulled', out.pulled === true, JSON.stringify(out))
  eq('the slot is named', out.slot, `fiction/${victim.band}`)

  const after = db.store.get('dailyQuest/2026-11-04')
  ok('the pulled paper is gone from the day', after.papers.every((p) => p.id !== victim.id))
  eq('the day still holds four papers', after.papers.length, 4)
  ok('it was replaced rather than left short', !!out.replacedWith, JSON.stringify(out))

  // Marked, not deleted: the bank is the record of what was made.
  const banked = db.store.get(`readingQuests/${victim.id}`)
  ok('the paper is still in the bank', !!banked)
  ok('the bank records that it was pulled', banked.pulled === true && banked.pulledOn === '2026-11-04',
    JSON.stringify({ pulled: banked.pulled, on: banked.pulledOn }))

  // And it must not come back, as a replacement or on a later night.
  const again = await job.pullPaper('2026-11-04', victim.id)
  eq('pulling it twice does nothing', again.pulled, false)
  ok('the second attempt says why', /not set for that day/.test(again.why), again.why)

  const third = questJob.make({ db, callClaude: fakeClaude({ badQuestionJson: true }).call })
  const report = await third.runNight('2026-11-05')
  const day3 = db.store.get('dailyQuest/2026-11-05')
  ok('a pulled paper is never set again', (day3?.papers || []).every((p) => p.id !== victim.id),
    JSON.stringify(report.reused))

  eq('pulling from a day with no quest is refused', (await job.pullPaper('2026-01-01', 'rq-nope')).pulled, false)
  eq('pulling a paper that is not set is refused', (await job.pullPaper('2026-11-04', 'rq-nope')).pulled, false)
}

// --- the copyright rule is applied to the list, not trusted from it -----

{
  const { job } = await run()
  const works = job.candidateWorks('fiction', 'y9', { chaptersByWork: {}, keys: new Set() })
  ok('there are works to draw on', works.length > 10, `${works.length} works`)
  const clearBefore = new Date().getFullYear() - 70
  ok('every candidate author is out of copyright here',
    works.every((w) => w.died <= clearBefore),
    JSON.stringify(works.filter((w) => w.died > clearBefore).map((w) => `${w.title} (${w.died})`)))
  ok('essays are available too', job.candidateWorks('essay', 'y9', { chaptersByWork: {}, keys: new Set() }).length > 3)
}

// --- passages a teacher wrote or chose ------------------------------------

// The half of the quest a teacher is better at. Sourcing is where every
// production problem lives: twenty-seven distinct papers in a fortnight, no
// Year 9 news piece at all, and Whitman set for eleven-year-olds because a
// readability formula counts syllables. Question-writing is the half that
// works, so these go through the identical code and only the sourcing changes.

/** A passage that measures in the lower band, with its provenance in order. */
const TEACHER_PASSAGE = {
  genre: 'news',
  band: 'y6',
  title: 'The lamp on the point',
  // Five paragraphs of the blend measures about 575 words at grade 7, which
  // sits inside the lower band - so the band assertions below say something.
  text: Array.from({ length: 5 }, () => BLEND.join(' ')).join('\n\n'),
  attribution: 'Written for Avant Academy by Mr Lee.',
  licence: 'original',
  sourceUrl: '',
}

{
  const db = fakeDb()
  const claude = fakeClaude()
  const job = questJob.make({ db, callClaude: claude.call })

  const out = await job.paperFromPassage(TEACHER_PASSAGE)
  ok('a teacher passage becomes a paper', !!out.paper, JSON.stringify(out.why))
  eq('with six questions', out.paper?.questions.length, 6)
  eq('marked as a teacher\'s rather than the generator\'s', out.paper?.source, 'teacher')
  ok('the reading level is measured', typeof out.paper?.readability.fk === 'number')
  eq('and the reading time is minutes rather than NaN', out.paper?.minutes, 3)
  ok('and nothing is objected to', out.advisory.length === 0, JSON.stringify(out.advisory))
  ok('the questions went past the giveaway gate like any other',
    // The log keeps the first sixty characters of a prompt, which for the
    // gate is its opening line rather than the instruction further down.
    claude.log.some((c) => /A reading comprehension question, without the passage/.test(c.prompt)))
  ok('nothing was banked by building it alone',
    [...db.store.keys()].filter((k) => k.startsWith('readingQuests/')).length === 0)
}

// The case this is mostly for: an article or a textbook page copied for a
// class to study. Inside the app, for enrolled students, published nowhere.
// No URL is demanded, because a textbook page has not got one.
{
  const job = questJob.make({ db: fakeDb(), callClaude: fakeClaude().call })
  const out = await job.paperFromPassage({
    ...TEACHER_PASSAGE,
    licence: 'copyright-study',
    attribution: 'Jane Smith, The Herald, 2026.',
    sourceUrl: '',
  })
  ok('a passage copied for study becomes a paper', !!out.paper, JSON.stringify(out.why))
  eq('and is recorded as copied rather than as the school\'s own',
    out.paper?.licence, 'copyright-study')
  eq('the credit line travels with it', out.paper?.attribution, 'Jane Smith, The Herald, 2026.')
}

// Said before a model is paid. A missing credit line is one field; retyping a
// six-hundred-word passage because of it would not be.
{
  const cases = [
    ['no attribution', { attribution: '' }, /no attribution/],
    ['an unknown licence', { licence: 'whatever' }, /unknown licence/],
    ['a public-domain extract with no link', { licence: 'public-domain', sourceUrl: '' }, /no source link/],
    ['a copied passage with no credit line',
      { licence: 'copyright-study', sourceUrl: '', attribution: '' }, /no attribution/],
    ['no title', { title: '  ' }, /no title/],
    ['no passage', { text: '' }, /no passage/],
    ['an unknown band', { band: 'y12' }, /unknown band/],
  ]
  for (const [name, change, expect] of cases) {
    const claude = fakeClaude()
    const job = questJob.make({ db: fakeDb(), callClaude: claude.call })
    const out = await job.paperFromPassage({ ...TEACHER_PASSAGE, ...change })
    ok(`a passage with ${name} is refused`, !out.paper)
    ok(`and says so: ${name}`, out.why.some((w) => expect.test(w)), JSON.stringify(out.why))
    eq(`${name} costs nothing - no model was called`, claude.log.length, 0)
  }
}

// The Whitman case, which is the reason this screen exists. A passage whose
// measured level does not fit the band is banked anyway, with a note. A
// teacher who has read the passage is better evidence than a syllable count.
{
  const job = questJob.make({ db: fakeDb(), callClaude: fakeClaude().call })
  const out = await job.paperFromPassage({ ...TEACHER_PASSAGE, band: 'y9' })
  ok('a passage that misses its band is still banked', !!out.paper, JSON.stringify(out.why))
  ok('with the level reported rather than enforced',
    out.advisory.some((a) => /reading level/.test(a)), JSON.stringify(out.advisory))
}

// Likewise the suitability check: its opinion is returned, not obeyed. It is
// there to catch what a generator dragged in off the web, and overruling a
// teacher's deliberate choice on a model's say-so is the tail wagging the dog.
{
  const job = questJob.make({ db: fakeDb(), callClaude: fakeClaude({ unsuitable: true }).call })
  const out = await job.paperFromPassage(TEACHER_PASSAGE)
  ok('a suitability objection does not refuse a teacher\'s passage', !!out.paper)
  ok('but it is said out loud',
    out.advisory.some((a) => /suitability check objected/.test(a)), JSON.stringify(out.advisory))
}

{
  const job = questJob.make({ db: fakeDb(), callClaude: fakeClaude({ badQuestionJson: true }).call })
  const out = await job.paperFromPassage(TEACHER_PASSAGE)
  ok('a passage whose questions would not come back is not banked', !out.paper)
  ok('and the reason is kept', out.why.length > 0, JSON.stringify(out.why))
}

// --- a paper a teacher wrote whole ----------------------------------------

// The import path. paperFromPassage buys six questions; this takes the six a
// teacher wrote and calls nothing. That is the point of it, and the first
// assertion below is the one that would catch it quietly becoming expensive.

/** Six sound questions, in the plan order, as the parser returns them. */
function writtenQuestions() {
  const types = [...QL.QUESTION_PLAN]
  return types.map((type, i) => ({
    type,
    // Distinct stems: two questions asking the same thing is a fault the
    // paper check catches, and it would catch it here if these all matched.
    question: `A ${type} question about the lamp on the point, number ${i + 1}?`,
    options: ['The first option here', 'The second option here',
      'The third option here', 'The fourth option here'],
    // Every answer first, which is what a hand-written paper actually looks
    // like, and what the rotation below has to fix.
    correct: 0,
    explanation: `Because the passage says so, in the ${i + 1}th paragraph.`,
  }))
}

{
  const db = fakeDb()
  const claude = fakeClaude()
  const job = questJob.make({ db, callClaude: claude.call })

  const out = job.paperFromImport({ ...TEACHER_PASSAGE, questions: writtenQuestions() })
  ok('a teacher\'s own paper is accepted', !!out.paper, JSON.stringify(out.why))
  eq('and nothing at all was asked of the model', claude.log.length, 0)
  eq('with their six questions', out.paper?.questions.length, 6)
  eq('recorded as theirs rather than the model\'s', out.paper?.questionsBy, 'teacher')
  eq('still marked as a teacher\'s passage', out.paper?.source, 'teacher')
  // readingMinutes takes a word count, not the text. Handed the text it
  // returns NaN, which every teacher passage banked before this carried as
  // its reading time - and NaN is not a thing a screen can print. Asserted
  // on both teacher paths, because the shell they share is where it lived.
  eq('the reading time is a number of minutes, not NaN', out.paper?.minutes, 3)
  eq('and the word count agrees with the readability block',
    out.paper?.wordCount, out.paper?.readability.words)
  ok('the reading level is measured all the same',
    typeof out.paper?.readability.fk === 'number')

  // The rotation. Six questions written by hand put the answer first almost
  // every time, and a child who has noticed that has stopped reading.
  const spread = new Set((out.paper?.questions || []).map((q) => q.correct))
  ok('the answers are spread rather than left bunched at A', spread.size === 4,
    JSON.stringify([...spread]))

  // Rotating is only safe if it moves the option with the answer. This is
  // the assertion that catches a rotation that shuffled the text and left
  // the index behind, which would mark every right answer wrong.
  ok('and each rotated answer is still the option the teacher marked',
    (out.paper?.questions || []).every((q, i) =>
      q.options[q.correct] === 'The first option here' && q.type === QL.QUESTION_PLAN[i]))
}

{
  const db = fakeDb()
  const claude = fakeClaude()
  const job = questJob.make({ db, callClaude: claude.call })

  // The checks that do still run, because a student would feel each of them.
  const refusals = [
    ['five questions is not a paper', (qs) => qs.slice(0, 5), /5 questions, want 6/],
    ['a question with three options', (qs) => [
      { ...qs[0], options: qs[0].options.slice(0, 3) }, ...qs.slice(1),
    ], /not four options/],
    ['an answer pointing past the options', (qs) => [
      { ...qs[0], correct: 7 }, ...qs.slice(1),
    ], /bad correct index/],
    ['two options the same', (qs) => [
      { ...qs[0], options: ['Same one here', 'Same one here', 'Third one here', 'Fourth here'] },
      ...qs.slice(1),
    ], /duplicate options/],
    ['no explanation to show afterwards', (qs) => [
      { ...qs[0], explanation: '' }, ...qs.slice(1),
    ], /no explanation/],
    ['two questions asking the same thing', (qs) => [
      qs[0], { ...qs[1], question: qs[0].question }, ...qs.slice(2),
    ], /asked before/],
    ['six questions with no inference among them', (qs) =>
      qs.map((q) => ({ ...q, type: 'detail' })), /no inference question/],
  ]
  for (const [name, mangle, pattern] of refusals) {
    const made = job.paperFromImport({
      ...TEACHER_PASSAGE, questions: mangle(writtenQuestions()),
    })
    ok(`refused: ${name}`, !made.paper && made.why.some((w) => pattern.test(w)),
      JSON.stringify(made.why))
  }
  eq('and none of those refusals cost a model call', claude.log.length, 0)
}

{
  const db = fakeDb()
  const job = questJob.make({ db, callClaude: fakeClaude().call })

  // Provenance is not relaxed for an import. A passage still has to say
  // where it came from, which for copied material means a link.
  const nowhere = job.paperFromImport({
    ...TEACHER_PASSAGE, licence: 'cc-by', sourceUrl: '', questions: writtenQuestions(),
  })
  ok('a copied passage with no link is refused on import too',
    !nowhere.paper && nowhere.why.some((w) => /no source link/.test(w)),
    JSON.stringify(nowhere.why))

  // And the reading level is still a note rather than a refusal, for the
  // same reason as the other path: the teacher read it and the formula
  // counted its syllables.
  const wrong = job.paperFromImport({
    ...TEACHER_PASSAGE, band: 'y9', questions: writtenQuestions(),
  })
  ok('a passage short for its band is still banked', !!wrong.paper, JSON.stringify(wrong.why))
  ok('but the level is said out loud',
    wrong.advisory.some((a) => /reading level/.test(a)), JSON.stringify(wrong.advisory))
}

{
  const db = fakeDb()
  const job = questJob.make({ db, callClaude: fakeClaude().call })

  // An imported paper is an ordinary banked paper from here on. Nothing
  // downstream knows or cares which path wrote the questions, which is what
  // makes this worth one function rather than a second pipeline.
  const made = job.paperFromImport({ ...TEACHER_PASSAGE, questions: writtenQuestions() })
  const banked = await job.bankPaper(made.paper)
  ok('an imported paper banks like any other', !!banked.id && !!banked.quizSetId)
  const held = await db.collection(questJob.QUEST_BANK).doc(made.paper.id).get()
  eq('and waits in the queue unused', held.data().lastSetOn, job.UNSET_DAY)
  eq('with the field that says who wrote its questions', held.data().questionsBy, 'teacher')

  const mine = await job.freshTeacherPaper(TEACHER_PASSAGE.genre, TEACHER_PASSAGE.band, new Set())
  eq('and the night picks it up like any other teacher paper', mine?.id, made.paper.id)
}

// --- banking one ----------------------------------------------------------

{
  const db = fakeDb()
  const job = questJob.make({ db, callClaude: fakeClaude().call })
  const out = await job.paperFromPassage(TEACHER_PASSAGE)
  const banked = await job.bankPaper(out.paper)

  const doc = db.store.get(`readingQuests/${out.paper.id}`)
  ok('the paper is in the bank', !!doc)
  eq('it has never been set', doc.timesSet, 0)
  eq('and carries a day that sorts before every real one, so an ordered query finds it',
    doc.lastSetOn, job.UNSET_DAY)
  ok('which is earlier than any date the night would write', doc.lastSetOn < '2000-01-01')
  eq('it names its own quiz set rather than leaving a screen to rebuild the id',
    doc.quizSetId, banked.quizSetId)

  // Published before it is set for any day, because the quiz editor is how a
  // teacher reviews what came back - there is no second editor for this.
  const set = db.store.get(`quizSets/${banked.quizSetId}`)
  ok('the quiz set exists already', !!set)
  eq('with the six questions', set.questions.length, 6)
  eq('and no day yet', set.questDay, '')
}

// A news paper a teacher banked fills the slot it was written for, and the
// night generates only the four it still writes.
{
  const db = fakeDb()
  const claude = fakeClaude()
  const job = questJob.make({ db, callClaude: claude.call })
  const made = await job.paperFromPassage(TEACHER_PASSAGE)
  ok('the fixture news paper is sound', !!made.paper, JSON.stringify(made.why))
  await job.bankPaper(made.paper)

  const report = await job.runNight('2026-11-03')
  eq('the teacher\'s news paper fills its slot, and the rest are generated', report.set, 5)
  ok('the news slot is reported as the teacher\'s',
    report.made.some((m) => m.teacher && m.slot === 'news/y6'),
    JSON.stringify(report.made.map((m) => `${m.slot}${m.teacher ? ' (teacher)' : ''}`)))
  eq('the band with no teacher paper is still missed',
    report.missed.map((m) => m.slot), ['news/y9'])
}

// --- a night spends what the bank holds -----------------------------------

{
  const db = fakeDb()
  const job = questJob.make({ db, callClaude: fakeClaude().call })
  const made = await job.paperFromPassage(TEACHER_PASSAGE)
  await job.bankPaper(made.paper)

  const before = db.store.get(`readingQuests/${made.paper.id}`)
  const report = await job.runNight('2026-11-10')

  eq('the night sets the four it writes and the one it was given', report.set, 5)
  const mine = report.made.find((m) => m.teacher)
  ok('and one of them is the teacher\'s', !!mine, JSON.stringify(report.made.map((m) => m.slot)))
  eq('in the slot it was written for', mine?.slot, 'news/y6')
  eq('named as theirs', mine?.title, TEACHER_PASSAGE.title)

  const after = db.store.get(`readingQuests/${made.paper.id}`)
  eq('the paper is marked as set once', after.timesSet, 1)
  eq('on the day it was set', after.lastSetOn, '2026-11-10')
  // A full overwrite here would have reset these, and the sourceKey check in
  // the generated path would have rejected it for being in the bank - which
  // it is, deliberately.
  eq('its questions are untouched', after.questions.length, before.questions.length)
  eq('and when it was added is kept', after.createdAt, before.createdAt)
  eq('it is still marked as a teacher\'s', after.source, 'teacher')

  const daily = db.store.get('dailyQuest/2026-11-10')
  ok('it is on the day', daily.papers.some((p) => p.id === made.paper.id))
  eq('and only four were generated', report.made.filter((m) => !m.teacher).length, 4)
}

// Used once, never again by itself. The bank's ordinary reuse can still pick
// it up later, which is the point of banking rather than setting.
{
  const db = fakeDb()
  const job = questJob.make({ db, callClaude: fakeClaude().call })
  const made = await job.paperFromPassage(TEACHER_PASSAGE)
  await job.bankPaper(made.paper)
  await job.runNight('2026-11-10')
  const second = await job.runNight('2026-11-11')
  ok('a teacher paper already set is not taken again as fresh',
    !second.made.some((m) => m.teacher))
}

{
  const db = fakeDb()
  const job = questJob.make({ db, callClaude: fakeClaude().call })
  const made = await job.paperFromPassage(TEACHER_PASSAGE)
  await job.bankPaper(made.paper)
  await db.collection('readingQuests').doc(made.paper.id).set({ pulled: true }, { merge: true })
  const report = await job.runNight('2026-11-10')
  ok('a passage the teacher removed is never set', !report.made.some((m) => m.teacher))
}

// Two passages for the same slot: one tonight, one tomorrow. Claimed in turn
// rather than at once, because six slots running together would otherwise
// race to the same document.
{
  const db = fakeDb()
  const job = questJob.make({ db, callClaude: fakeClaude().call })
  for (const title of ['First passage', 'Second passage']) {
    const made = await job.paperFromPassage({ ...TEACHER_PASSAGE, title })
    await job.bankPaper(made.paper)
  }
  const first = await job.runNight('2026-11-10')
  eq('only one teacher paper fills one slot', first.made.filter((m) => m.teacher).length, 1)
  const second = await job.runNight('2026-11-11')
  eq('the other is set the next night', second.made.filter((m) => m.teacher).length, 1)
  ok('and it is the other one',
    first.made.find((m) => m.teacher).title !== second.made.find((m) => m.teacher).title)
}

{
  const db = fakeDb()
  const job = questJob.make({ db, callClaude: fakeClaude().call })
  const a = await job.paperFromPassage({ ...TEACHER_PASSAGE, title: 'For Year 6' })
  const b = await job.paperFromPassage({ ...TEACHER_PASSAGE, band: 'y9', title: 'For Year 9' })
  await job.bankPaper(a.paper)
  await job.bankPaper(b.paper)
  const report = await job.runNight('2026-11-10')
  eq('a passage is only ever used at the level it was written for',
    report.made.filter((m) => m.teacher).map((m) => m.slot).sort(), ['news/y6', 'news/y9'])
}

// --- removing one from the bank -------------------------------------------

{
  const db = fakeDb()
  const job = questJob.make({ db, callClaude: fakeClaude().call })
  const made = await job.paperFromPassage(TEACHER_PASSAGE)
  await job.bankPaper(made.paper)

  // No day: a passage sitting in the bank that was never set. There is no day
  // document to take it out of, so marking it is the whole job.
  const out = await job.pullPaper('', made.paper.id)
  ok('a banked passage can be taken out with no day', out.pulled, JSON.stringify(out))
  eq('and it is marked rather than deleted', db.store.get(`readingQuests/${made.paper.id}`).pulled, true)

  const gone = await job.pullPaper('', 'tq-nothing')
  ok('a paper that is not there is refused', !gone.pulled)
  ok('and says why', /no such paper/.test(gone.why), gone.why)
}

{
  const db = fakeDb()
  const job = questJob.make({ db, callClaude: fakeClaude().call })
  const made = await job.paperFromPassage(TEACHER_PASSAGE)
  await job.bankPaper(made.paper)
  await job.runNight('2026-11-10')
  const out = await job.pullPaper('', made.paper.id)
  ok('a passage already set is not removed this way', !out.pulled)
  ok('because pulling it from its day is what refills the slot',
    /pull it from that day/.test(out.why), out.why)
}

// --- scheduling a passage for a particular day ----------------------------

/** A banked teacher paper, ready to be placed. */
const withBanked = async (over = {}) => {
  const db = fakeDb()
  const job = questJob.make({ db, callClaude: fakeClaude().call })
  const made = await job.paperFromPassage({ ...TEACHER_PASSAGE, ...over })
  await job.bankPaper(made.paper)
  return { db, job, paper: made.paper }
}

{
  const { db, job, paper } = await withBanked()
  const out = await job.schedulePaper('2026-12-15', paper.id)
  ok('a banked passage can be set for a day', out.scheduled, JSON.stringify(out))
  eq('in its own slot', out.slot, 'news/y6')

  const daily = db.store.get('dailyQuest/2026-12-15')
  ok('the day holds it', daily.papers.some((p) => p.id === paper.id))
  ok('marked as placed rather than generated', daily.papers[0].scheduled === true)
  eq('and the card names its quiz set', daily.papers[0].quizSetId, `quest-${paper.id}`)
  eq('the set is dated to that day', db.store.get(`quizSets/quest-${paper.id}`).questDay, '2026-12-15')

  const banked = db.store.get(`readingQuests/${paper.id}`)
  eq('the bank records it as set once', banked.timesSet, 1)
  eq('on that day', banked.lastSetOn, '2026-12-15')
}

// The failure this is really guarding against. runNight writes the day
// document whole, so before it read the day first, a passage placed for next
// Tuesday would be wiped at 2.30am that morning - and silently, because the
// paper would still be sitting in the bank.
{
  const { db, job, paper } = await withBanked()
  await job.schedulePaper('2026-12-15', paper.id)
  const report = await job.runNight('2026-12-15')

  const daily = db.store.get('dailyQuest/2026-12-15')
  ok('a night does not wipe a passage set for that day',
    daily.papers.some((p) => p.id === paper.id), JSON.stringify(daily.papers.map((p) => p.id)))
  ok('and it is still marked as placed by hand',
    daily.papers.find((p) => p.id === paper.id).scheduled === true)
  eq('the night fills the other four slots around it', report.set, 5)
  eq('and generates four rather than five',
    report.made.filter((m) => !m.scheduled).length, 4)
  ok('the placed one is reported as the teacher\'s',
    report.made.some((m) => m.scheduled && m.slot === 'news/y6'))

  const banked = db.store.get(`readingQuests/${paper.id}`)
  eq('a night does not count it as set a second time', banked.timesSet, 1)
}

// Nor should the night pay to source a passage it is about to discard. Both
// news slots have to be placed for this to say anything - news is written
// twice a night, once per band.
{
  const db = fakeDb()
  const claude = fakeClaude()
  const job = questJob.make({ db, callClaude: claude.call })
  for (const band of ['y6', 'y9']) {
    const made = await job.paperFromPassage({ ...TEACHER_PASSAGE, band, title: `News for ${band}` })
    await job.bankPaper(made.paper)
    await job.schedulePaper('2026-12-15', made.paper.id)
  }
  const before = claude.log.length
  const report = await job.runNight('2026-12-15')
  const prompts = claude.log.slice(before).map((c) => c.prompt).join(' | ')
  ok('the night writes no news report when both news slots are placed',
    !/Write a short news report/.test(prompts), prompts.slice(0, 300))
  eq('and still sets six', report.set, 6)
  eq('two of them placed by hand', report.made.filter((m) => m.scheduled).length, 2)
}

{
  const { db, job, paper } = await withBanked()
  const second = await job.paperFromPassage({ ...TEACHER_PASSAGE, title: 'The other lamp' })
  await job.bankPaper(second.paper)

  await job.schedulePaper('2026-12-15', paper.id)
  const out = await job.schedulePaper('2026-12-15', second.paper.id)
  ok('placing a second passage in the same slot replaces the first', out.scheduled)
  eq('and says what it replaced', out.replaced, paper.title)

  const daily = db.store.get('dailyQuest/2026-12-15')
  eq('only one paper holds the slot', daily.papers.filter((p) => p.genre === 'news' && p.band === 'y6').length, 1)
  eq('and it is the new one', daily.papers[0].id, second.paper.id)
  // Replaced, not condemned.
  ok('the one it replaced is still in the bank, unpulled',
    db.store.get(`readingQuests/${paper.id}`).pulled !== true)
}

{
  const { job, paper } = await withBanked()
  await job.schedulePaper('2026-12-15', paper.id)
  const again = await job.schedulePaper('2026-12-15', paper.id)
  ok('setting the same passage on the same day twice is refused', !again.scheduled)
  ok('and says why', /already set for that day/.test(again.why), again.why)
}

{
  const { job } = await withBanked()
  const out = await job.schedulePaper('2026-12-15', 'tq-nothing')
  ok('a paper that is not in the bank cannot be set', !out.scheduled)
  ok('and says so', /no such paper/.test(out.why), out.why)
}

{
  const { db, job, paper } = await withBanked()
  await db.collection('readingQuests').doc(paper.id).set({ pulled: true }, { merge: true })
  const out = await job.schedulePaper('2026-12-15', paper.id)
  ok('a pulled paper cannot be set for a day', !out.scheduled)
  ok('and says why', /taken down/.test(out.why), out.why)
}

// --- taking one back off --------------------------------------------------
//
// Not the same act as pulling. Pull means never again; this undoes a
// placement, and getting a date wrong must not cost a passage.
{
  const { db, job, paper } = await withBanked()
  await job.schedulePaper('2026-12-15', paper.id)
  const out = await job.unschedulePaper('2026-12-15', paper.id)
  ok('a placed passage can be taken back off', out.unscheduled, JSON.stringify(out))

  const daily = db.store.get('dailyQuest/2026-12-15')
  ok('the day no longer holds it', !daily.papers.some((p) => p.id === paper.id))

  const banked = db.store.get(`readingQuests/${paper.id}`)
  ok('and it is NOT condemned', banked.pulled !== true)
  eq('its count of outings goes back down', banked.timesSet, 0)
  eq('and it returns to the front of the queue', banked.lastSetOn, job.UNSET_DAY)
}

{
  // Which is to say: it gets used again rather than quietly shelved.
  const { db, job, paper } = await withBanked()
  await job.schedulePaper('2026-12-15', paper.id)
  await job.unschedulePaper('2026-12-15', paper.id)
  const report = await job.runNight('2026-12-20')
  ok('an unscheduled passage is taken by a later night',
    report.made.some((m) => m.teacher && m.title === paper.title),
    JSON.stringify(report.made.map((m) => m.title)))
  eq('and the day it was taken off is empty of it',
    (db.store.get('dailyQuest/2026-12-15').papers || []).filter((p) => p.id === paper.id).length, 0)
}

{
  const { job, paper } = await withBanked()
  const out = await job.unschedulePaper('2026-12-15', paper.id)
  ok('taking a passage off a day it was never on is refused', !out.unscheduled)
  ok('and says why', /no quest is set for that day/.test(out.why), out.why)
}

{
  // A paper the night generated has nowhere to go back to, so it is Pull or
  // nothing - and saying that is better than pretending to unschedule it.
  const db = fakeDb()
  const job = questJob.make({ db, callClaude: fakeClaude().call })
  await job.runNight('2026-12-15')
  const generated = db.store.get('dailyQuest/2026-12-15').papers[0]
  const out = await job.unschedulePaper('2026-12-15', generated.id)
  ok('a paper the night set is not unscheduled', !out.unscheduled)
  ok('it points at Pull instead', /Pull/.test(out.why), out.why)
}

{
  // A day holding only placed papers is still a day, and must be written.
  const db = fakeDb()
  const job = questJob.make({ db, callClaude: fakeClaude({ unreachable: true }).call })
  const seed = questJob.make({ db, callClaude: fakeClaude().call })
  const made = await seed.paperFromPassage(TEACHER_PASSAGE)
  await seed.bankPaper(made.paper)
  await seed.schedulePaper('2026-12-16', made.paper.id)
  const report = await job.runNight('2026-12-16')
  // The model being unreachable is reported as an error rather than six
  // missed slots, and the placed paper is untouched by that.
  ok('a night that cannot reach the model leaves a placed paper standing',
    db.store.get('dailyQuest/2026-12-16').papers.some((p) => p.id === made.paper.id),
    JSON.stringify(report))
}

console.log(`\n${pass} pass, ${fails.length} fail`)
if (fails.length) {
  console.log(fails.map((f) => `  - ${f}`).join('\n'))
  process.exit(1)
}
