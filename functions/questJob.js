/**
 * The night's work for the daily reading quest.
 *
 * Six papers: news, essay and fiction, each at a Y6 and a Y9 level. Fiction
 * and essays are extracted from public-domain books; the news piece is written
 * here from sources the model reads at the time, because we may not reproduce
 * somebody's article.
 *
 * Built as a factory rather than a module of globals so that `db` and
 * `callClaude` arrive from index.js and the whole thing can be exercised with
 * fakes instead of a project.
 *
 *   const quest = require('./questJob').make({ db, callClaude })
 *   await quest.runNight(quest.sydneyDayKey(0))
 */

const QL = require('./questLogic')
const QT = require('./questText')
const SOURCES = require('./questSources.json')

const QQ = require('./questQuiz')

const QUEST_BANK = 'readingQuests'
const QUIZ_SETS = 'quizSets'
const DAILY_QUEST = 'dailyQuest'
const QUEST_MODEL = 'claude-sonnet-5-5'

/**
 * The model that stands in for a reader who has not read the passage.
 *
 * Deliberately not QUEST_MODEL. The giveaway gate asks "could this be
 * answered without reading?", and it answers that by having a model try.
 * Asked of Sonnet, with all four options in front of it, the answer is
 * almost always yes - not because the question tests general knowledge but
 * because the intended answer of a sound comprehension question is the most
 * reasonable-sounding of the four, and a strong model picks it by
 * elimination. In December that rejected thirty-two questions out of
 * thirty-two, including detail questions about a specific page of Jane Eyre
 * that nothing could know from general knowledge.
 *
 * So the gate asks the lightest model instead. What is wanted is the
 * judgement of something closer to a child who has not done the reading,
 * and a question a small model can still answer cold is a question that was
 * never about the passage.
 *
 * This is calibration by proxy and it will drift as models improve. The
 * guard against that is the stem in the drop reason below: when the gate
 * starts refusing good questions again, the log says which ones.
 */
const GIVEAWAY_MODEL = 'claude-haiku-5-5'

/** Australian copyright is life plus seventy, and this school is in Sydney. */
const CLEAR_BEFORE = () => new Date().getFullYear() - 70

/** Generate eight to keep six: the gates throw away a fifth of them. */
const QUESTIONS_WANTED = 6

/**
 * How much of one genre and band's bank is read when a slot falls back to it.
 *
 * Read whole rather than taken one at a time, because the choice is "least
 * set, then least recently set" and that cannot be made one document at a
 * time. Has to stay comfortably above the papers a single genre and band
 * will hold; at a few dozen in the whole bank it is not close.
 */
const BANK_POOL = 60
const QUESTIONS_ASKED = 8

/** How many different books to try before giving a slot up. */
const SOURCE_ATTEMPTS = 4

/**
 * How many giveaway checks run at once within one paper.
 *
 * Six slots are already running in parallel, so this is multiplied by six
 * before it reaches the API. Four is twenty-four in flight, which is quick
 * without being a burst worth throttling.
 */
const GIVEAWAY_AT_ONCE = 4

/**
 * What the news slot may not be about.
 *
 * A model told to find today's news will find a murder trial, because that is
 * what news is. This list is concrete rather than tasteful on purpose: "age
 * appropriate" means nothing to a generator, while "no deaths of named
 * individuals" is a rule it can follow.
 */
const NEWS_EXCLUSIONS = [
  'the death or injury of any named person',
  'violent crime, courts, policing or prisons',
  'war, armed conflict or casualty figures',
  'terrorism or mass violence of any kind',
  'sexual content or sexual offences',
  'suicide, self-harm or eating disorders',
  'graphic medical or surgical detail',
  'partisan political argument, elections or party politics',
  'anything about a named child',
  'drugs, alcohol or gambling',
  'natural disasters where people died',
]

const NEWS_TOPICS = [
  'science and discovery', 'space and astronomy', 'animals and wildlife',
  'technology and engineering', 'archaeology and history', 'the environment and conservation',
  'sport', 'the arts, music and film', 'medicine and health research',
  'oceans and marine life', 'weather and climate science', 'food and farming',
  'transport and infrastructure', 'mathematics and computing',
]

function make(deps) {
  const db = deps.db
  const callClaude = deps.callClaude

  /** The Sydney date, offset by whole days. Schools run on local dates. */
  function sydneyDayKey(offsetDays) {
    const now = new Date(Date.now() + (offsetDays || 0) * 86400000)
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Australia/Sydney', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(now)
  }

  /**
   * Maps over a list with at most `limit` promises in flight.
   *
   * The giveaway check is one model call per question and the questions do
   * not depend on each other, so running them in turn was costing about
   * half a minute a paper for nothing. Six slots run at once, though, so
   * letting every question go at once would put forty-eight requests in
   * flight and earn a rate limit instead of a speed-up.
   */
  async function mapLimit(items, limit, fn) {
    const out = new Array(items.length)
    let next = 0
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
      for (;;) {
        const i = next++
        if (i >= items.length) return
        out[i] = await fn(items[i], i)
      }
    })
    await Promise.all(workers)
    return out
  }

  /**
   * A model call, with the reason it stopped kept alongside what it said.
   *
   * "The reply was not the JSON asked for" is a true sentence about a reply
   * that ran out of room, and a useless one: the model wrote exactly what it
   * was asked for and was cut off mid-object. One is a prompt to fix, the
   * other is a budget to raise, and the stop reason is the only thing that
   * tells them apart. Six slots run at once, so it cannot be stashed in a
   * variable in this closure - it travels with the text or not at all.
   */
  async function askFull(body) {
    const { status, body: raw } = await callClaude({ model: QUEST_MODEL, ...body })
    if (status !== 200) throw new Error(`Claude ${status}: ${String(raw).slice(0, 300)}`)
    const data = JSON.parse(raw)
    // Every text block, not the first one.
    //
    // A reply with no tools in it holds exactly one, so for most callers here
    // this changes nothing. The news piece is the exception, and it was the
    // only caller that passes tools: it searches the web, so its reply runs
    // text, tool call, tool result, text, tool call, ... with a sentence of
    // "I'll look that up" in the FIRST block and the JSON we asked for in the
    // last. Taking the first block handed the parser the preamble, so every
    // news slot died as "the news reply was not the JSON asked for" while the
    // finished report sat further down the same reply, never read.
    return {
      text: (data.content || [])
        .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('\n'),
      stopReason: String(data.stop_reason || ''),
    }
  }

  /** The reply's words, for the callers that have no use for the rest. */
  const ask = async (body) => (await askFull(body)).text

  /** A JSON value out of a reply, without a regex that can run away on it. */
  /**
   * The first JSON value in a reply, however the model dressed it up.
   *
   * "Reply with JSON only" is a request, not a guarantee. A fenced block, a
   * sentence of preamble, or a closing remark are all common, and a preamble
   * that happens to contain a bracket used to move the start of the slice and
   * fail the parse - which reads downstream as "no questions came back", with
   * nothing to say that the questions were there and perfectly good.
   *
   * So the fences come off, and then every candidate opening bracket is tried
   * in turn against every closing one, nearest first.
   */
  function firstJson(text, open, close, wanted) {
    const raw = String(text)
      // ```json ... ``` and plain ``` ... ```
      .replace(/```[a-zA-Z]*\n?/g, '')
      .replace(/```/g, '')

    // Every caller wants either an object or a list of objects, and saying so
    // is what stops "See [1] and [2]." being read as a list of questions:
    // [1] parses perfectly well, and a parse that succeeds is not the same
    // thing as an answer.
    //
    // `wanted` goes one further, and the news slot is why. A model that has
    // been searching will think out loud on the way - "I considered
    // {"topic": "volcanoes"} first" - and that aside parses, and is an object,
    // so it satisfied everything asked here and was returned in place of the
    // report further down the reply. The caller is the only one that knows
    // which keys make a reply an answer, so the caller says.
    const useful = (v) => {
      if (!v || typeof v !== 'object') return false
      if (Array.isArray(v)) {
        if (!(v.length > 0 && !!v[0] && typeof v[0] === 'object')) return false
      }
      return wanted ? !!wanted(v) : true
    }

    for (let a = raw.indexOf(open); a !== -1; a = raw.indexOf(open, a + 1)) {
      for (let b = raw.lastIndexOf(close); b > a; b = raw.lastIndexOf(close, b - 1)) {
        try {
          const parsed = JSON.parse(raw.slice(a, b + 1))
          if (useful(parsed)) return parsed
        } catch (e) { /* try a shorter slice */ }
      }
    }
    return null
  }

  /**
   * The hosts a book is looked for on, in order.
   *
   * Project Gutenberg goes down for maintenance, and when it does it takes
   * four of the six slots with it - both essays and both fiction pieces come
   * from there. A whole week of nights was lost to one 503, with the job
   * working perfectly and nothing to read.
   *
   * pglaf is one of Gutenberg's own mirrors and lays its files out at exactly
   * the same paths, so the fallback is a different host and not a different
   * format. Same books, same licence, same text.
   */
  const BOOK_HOSTS = [
    'https://www.gutenberg.org',
    'https://gutenberg.pglaf.org',
  ]

  async function fetchBook(id) {
    const tried = []
    for (const host of BOOK_HOSTS) {
      try {
        const res = await fetch(`${host}/cache/epub/${id}/pg${id}.txt`, {
          headers: { 'user-agent': 'CleverSpace-EduPortal/1.0 (school reading tasks)' },
        })
        if (res.ok) return res.text()
        tried.push(`${host}: HTTP ${res.status}`)
      } catch (e) {
        tried.push(`${host}: ${e.message || e}`)
      }
    }
    throw new Error(`Gutenberg ${id}: ${tried.join('; ')}`)
  }

  /**
   * What the bank already holds, so the night does not set it again.
   *
   * Only the keys are read, not the papers: the bank is meant to grow to
   * thousands and reading all of it every night to avoid repeating one
   * chapter would be the most expensive part of the job.
   */
  async function readIndex() {
    const snap = await db.collection(QUEST_BANK).select('sourceKey', 'genre', 'band', 'chapter', 'workId').get()
    const keys = new Set()
    const chaptersByWork = {}
    snap.forEach((docSnap) => {
      const d = docSnap.data() || {}
      if (d.sourceKey) keys.add(d.sourceKey)
      if (d.workId && d.chapter) {
        const list = chaptersByWork[d.workId] || (chaptersByWork[d.workId] = new Set())
        list.add(d.chapter)
      }
    })
    return { keys, chaptersByWork, count: snap.size }
  }

  /** The works that can serve this genre and band, least-used first. */
  function candidateWorks(genre, band, index) {
    return SOURCES
      .filter((w) => w.genre === genre && w.fits[band])
      // The copyright test is applied again here rather than trusted from the
      // file: the list is data, and data can be edited by somebody who does
      // not know what the field is for.
      .filter((w) => w.died <= CLEAR_BEFORE())
      .map((w) => ({ work: w, used: (index.chaptersByWork[w.id] || new Set()).size }))
      .sort((a, b) => (a.used - b.used) || (Math.random() - 0.5))
      .map((x) => x.work)
  }

  /**
   * A passage from a public-domain book, with everything needed to attribute it.
   *
   * Walks the candidate works in order of how much of each has been used
   * already, so the whole shelf gets read rather than one novel being mined
   * until it runs out.
   */
  async function passageFromBooks(genre, band, index) {
    const tried = []
    for (const work of candidateWorks(genre, band, index).slice(0, SOURCE_ATTEMPTS)) {
      let raw
      try {
        raw = await fetchBook(work.id)
      } catch (e) {
        tried.push(`${work.title}: ${e.message}`)
        continue
      }
      const used = index.chaptersByWork[work.id] || new Set()
      const got = QT.pickExtract(raw, band, { usedChapters: used })
      if (!got.extract) { tried.push(`${work.title}: ${got.reason}`); continue }
      return {
        paper: {
          genre,
          band,
          title: `${work.title}, ${got.extract.chapter}`,
          workTitle: work.title,
          workId: work.id,
          chapter: got.extract.chapter,
          source: 'Project Gutenberg',
          sourceUrl: `https://www.gutenberg.org/ebooks/${work.id}`,
          attribution: `${work.author}. Public domain.`,
          licence: 'public-domain',
          text: got.extract.html,
          wordCount: got.extract.words,
          readability: { fk: got.extract.fk, band },
          minutes: QL.readingMinutes(got.extract.words),
        },
        tried,
      }
    }
    return { paper: null, tried }
  }

  /**
   * A news report written here, from sources read at the time.
   *
   * This is the route the plan calls (a). We may not store and serve somebody
   * else's article, and a two-sentence quotation will not carry six
   * proficiency-level questions, so the piece is ours - which means the facts
   * are ours to get wrong. Every source is linked under it so a teacher can
   * check, and the brief keeps it to events rather than analysis.
   */
  async function newsPiece(band, index) {
    const spec = QL.BANDS[band]
    const topic = NEWS_TOPICS[Math.floor(Math.random() * NEWS_TOPICS.length)]
    const recent = [...index.keys].filter((k) => k.startsWith('news:')).slice(-40)

    const prompt = [
      `Write a short news report for a school reading task, on ${topic}.`,
      '',
      'Search for something that actually happened in the last fortnight. Read',
      'at least three independent sources before writing. Then write the report',
      'in your own words - do not reproduce sentences from any source.',
      '',
      `Length: ${spec.minWords}-${spec.maxWords} words.`,
      `Reading level: a ${band === 'y6' ? 'Year 6 (about 11 years old)' : 'Year 9 (about 14 years old)'} reader.`,
      `Aim for a Flesch-Kincaid grade of about ${((spec.fkMin + spec.fkMax) / 2).toFixed(1)}.`,
      '',
      'It must not be about any of the following:',
      ...NEWS_EXCLUSIONS.map((x) => `- ${x}`),
      '',
      'Report what happened, who found it out and why it matters. No opinion,',
      'no advice to the reader, no direct address. Past tense. Name the people',
      'and places involved. Every number must come from a source you read.',
      '',
      recent.length ? `Already covered, pick something else:\n${recent.join('\n')}` : '',
      '',
      'Reply with JSON only:',
      '{"headline": "...", "paragraphs": ["...", "..."], "sources": ["url", "url", "url"]}',
      '',
      'Five to eight paragraphs. No markdown, no HTML.',
      '',
      // Nobody is reading this reply. It runs at half past two in the morning
      // and whatever comes back is parsed by a machine, so a question put to
      // the sender is a slot with no reading in it: one night this came back
      // "if you would rather choose the story yourself, send me the topic",
      // and there is no one there to send it.
      'Nobody will read this message or reply to it. Do not ask which story to',
      'cover, do not offer alternatives, and do not ask for confirmation -',
      'choose a story yourself and write the report. The JSON must be in this',
      'reply. If a search fails or you are unsure, pick a different story and',
      'write that one instead.',
    ].filter((l) => l !== null).join('\n')

    // Six searches' worth of reading, then eight paragraphs of writing. The
    // budget covers the writing; it has to be generous enough that the report
    // is never the thing that gets cut.
    const { text: reply, stopReason } = await askFull({
      max_tokens: 16000,
      tools: [{ type: 'web_search_20260209', name: 'web_search', max_uses: 6 }],
      messages: [{ role: 'user', content: prompt }],
    })
    const parsed = firstJson(reply, '{', '}',
      (v) => Array.isArray(v.paragraphs) && v.headline)
    if (!parsed || !Array.isArray(parsed.paragraphs) || !parsed.headline) {
      // Why, in enough detail to act on. Both news slots failed here for
      // eleven nights and the log said only that the JSON was missing, which
      // was a description of the symptom standing in for a diagnosis.
      return {
        paper: null,
        tried: [`the news reply was not the JSON asked for`
          + ` (stopped: ${stopReason || 'unsaid'}, ${reply.length} chars)`
          + `: ${reply.slice(-240).replace(/\s+/g, ' ')}`],
      }
    }
    const paragraphs = parsed.paragraphs.map((p) => String(p).trim()).filter(Boolean)
    if (!paragraphs.length) return { paper: null, tried: ['the news reply had no paragraphs'] }

    const sources = (Array.isArray(parsed.sources) ? parsed.sources : [])
      .map((u) => String(u).trim())
      .filter((u) => u.startsWith('http'))
    // A report we cannot point at anything for is a report nobody can check.
    if (!sources.length) return { paper: null, tried: ['the news piece cited no sources'] }

    const html = QT.asHtml(paragraphs)
    return {
      paper: {
        genre: 'news',
        band,
        title: String(parsed.headline).trim().slice(0, 160),
        source: 'Written for CleverSpace from the sources listed',
        sourceUrl: sources[0],
        attribution: 'Written for CleverSpace. Sources listed below.',
        licence: 'original',
        text: html,
        wordCount: QL.wordCount(html),
        readability: { fk: QL.fkGrade(html), band },
        minutes: QL.readingMinutes(QL.wordCount(html)),
        sources,
      },
      tried: [],
    }
  }

  /** Six questions in the Cambridge mix, written from the passage. */
  /**
   * Questions for a passage, or replacements for the ones a gate threw out.
   *
   * @param {object} paper
   * @param {string[]} [onlyTypes] when given, ask for these types and nothing
   *   else: a top-up round after the giveaway gate has emptied a required slot
   * @param {number} [atLeast] the smallest useful number to come back with.
   *   Two of each missing type is the floor, not the answer: a paper may be
   *   three questions short and missing only one type, and asking for two
   *   then leaves it one short and discards the passage anyway.
   */
  async function writeQuestions(paper, onlyTypes, atLeast) {
    const topUp = !!(onlyTypes && onlyTypes.length)
    const wanted = topUp
      ? Math.max(onlyTypes.length * 2, Number(atLeast) || 0)
      : QUESTIONS_ASKED
    const plan = topUp
      ? onlyTypes.map((t) => `- two ${t} questions`).join('\n')
      : QL.QUESTION_PLAN.map((t, i) => `${i + 1}. ${t}`).join('\n')
    const prompt = [
      'Here is a passage set for a school reading comprehension paper.',
      '',
      `Reader: ${paper.band === 'y6' ? 'Year 6, about 11 years old' : 'Year 9, about 14 years old'}.`,
      '',
      '--- passage ---',
      QL.stripHtml(paper.text),
      '--- end of passage ---',
      '',
      `Write ${wanted} multiple-choice questions about it, in the style of a`,
      'Cambridge English proficiency reading paper. Cover these types, in about',
      'this proportion:',
      plan,
      topUp
        // A top-up round is asked because the first questions of these
        // types were answerable without the passage. Saying so is the only
        // thing that makes the second attempt differ from the first.
        ? 'The earlier attempts at these types could be answered without reading'
          + ' the passage. Anchor each of these in a specific sentence.'
          + (wanted > onlyTypes.length * 2
            ? ` Write more of any of those types beyond the first two of each, to make ${wanted} in all.`
            : '')
        : `and two more of any of those types, to make ${wanted}.`,
      '',
      'Rules, all of which matter:',
      '- Every question must be answerable ONLY by reading this passage. If a',
      '  reader could get it right from general knowledge, it is a bad question.',
      '- Four options. Exactly one correct. The three wrong ones must be',
      '  plausible to somebody who read carelessly, not obviously silly.',
      '- Keep all four options about the same length.',
      '- No "all of the above" or "none of the above".',
      '- A vocabulary question must ask about a word whose meaning in THIS',
      '  passage is not its most common meaning.',
      '- The explanation must say which part of the passage settles it.',
      '',
      'Reply with JSON only, an array:',
      '[{"type": "gist", "question": "...", "options": ["a","b","c","d"],',
      '  "correct": 0, "explanation": "..."}]',
    ].join('\n')

    const reply = await ask({ max_tokens: 12000, messages: [{ role: 'user', content: prompt }] })
    const parsed = firstJson(reply, '[', ']',
      (v) => v.every((q) => q && q.question && Array.isArray(q.options)))
    return Array.isArray(parsed) ? parsed : []
  }

  /**
   * How many times a question must be guessed right before it is binned.
   *
   * One trial was wrong, and wrong in a way that showed in production: the
   * logs ran twenty-odd consecutive rejections a slot, almost all of them
   * inference questions, against a design expectation of a fifth. The maths
   * is the reason. Four options means a model that has not read the passage
   * is right one time in four BY CHANCE, so a single trial discards a
   * perfect question 25% of the time - and it bites hardest on exactly the
   * questions worth keeping, because a good inference question is one whose
   * intended answer is the most reasonable-sounding of the four.
   *
   * Three independent trials, all of which must land, take that false
   * rejection rate from 25% to about 1.6%. A real giveaway - one the model
   * knows the answer to - still fails all three.
   */
  const GIVEAWAY_TRIALS = 3

  /**
   * Whether a question can be answered without the passage.
   *
   * The fatal flaw in a comprehension question is that it tests general
   * knowledge wearing a passage as a disguise. So each one is put to a model
   * with the passage withheld: if it comes back right every time, the
   * question was never about the reading.
   *
   * The trials stop at the first wrong guess, because one wrong guess already
   * settles it - the question is kept. That is also why three trials cost
   * well under three calls: a sound question is expected to be guessed wrong
   * on the first trial three times out of four, so the average is about 1.3
   * calls, and only a genuine giveaway pays for all three.
   */
  async function answerableWithoutReading(q) {
    const prompt = [
      'A reading comprehension question, without the passage it belongs to.',
      'Guess the answer from general knowledge and common sense.',
      '',
      q.question,
      ...q.options.map((o, i) => `${'ABCD'[i]}. ${o}`),
      '',
      'Reply with one letter and nothing else.',
    ].join('\n')
    try {
      for (let trial = 0; trial < GIVEAWAY_TRIALS; trial++) {
        const reply = await ask({
          // Overrides askFull's default, which spreads the body over it.
          model: GIVEAWAY_MODEL,
          max_tokens: 512,
          // No effort setting here, unlike every other call in this file. It
          // was set to 'low' to keep a one-letter answer cheap, and the
          // lightest model is already cheap; a parameter a model might not
          // accept would throw, and a throw in this gate keeps the question -
          // so the failure would be a gate that silently passes everything.
          messages: [{ role: 'user', content: prompt }],
        })
        const letter = (/\b([ABCD])\b/.exec(String(reply).toUpperCase()) || [])[1]
        // No letter at all is not a correct guess, so the question survives.
        if (!letter || 'ABCD'.indexOf(letter) !== q.correct) return false
      }
      return true
    } catch (e) {
      // A failed check must not become a free pass: better to keep the
      // question than to lose a night, but say so in the log.
      console.warn('quest: giveaway check failed, keeping the question:', e.message)
      return false
    }
  }

  /** Whether a finished piece belongs in front of a ten-year-old. */
  async function suitableForSchool(paper) {
    const prompt = [
      'A passage proposed for a reading task at a tutoring school. The readers',
      'are children between 9 and 15, and a parent may read over their shoulder.',
      '',
      '--- passage ---',
      QL.stripHtml(paper.text).slice(0, 6000),
      '--- end of passage ---',
      '',
      'Is it suitable? Unsuitable means: graphic violence or injury, sexual',
      'content, suicide or self-harm, cruelty described in detail, racial or',
      'other slurs, or distress a child would need an adult to help with.',
      '',
      'Older books are expected to contain some period attitudes and mild peril;',
      'that alone is not unsuitable. Judge what a careful teacher would allow.',
      '',
      'Reply with JSON only: {"suitable": true} or {"suitable": false, "why": "..."}',
    ].join('\n')
    try {
      const reply = await ask({
        max_tokens: 1024,
        output_config: { effort: 'low' },
        messages: [{ role: 'user', content: prompt }],
      })
      const parsed = firstJson(reply, '{', '}', (v) => typeof v.suitable === 'boolean')
      if (!parsed || typeof parsed.suitable !== 'boolean') return { suitable: true, why: 'check gave no answer' }
      return { suitable: parsed.suitable, why: parsed.why || '' }
    } catch (e) {
      // A passage that could not be checked is not published. The quest can
      // miss a slot; it cannot put an unchecked passage in front of a child.
      console.warn('quest: suitability check failed:', e.message)
      return { suitable: false, why: `the suitability check failed: ${e.message}` }
    }
  }

  /**
   * Six questions for a passage, wherever the passage came from.
   *
   * Split out of buildPaper so that a passage a teacher wrote or chose goes
   * through exactly this code rather than a second copy of it. The question
   * plan, the rotation, the structural check, the giveaway gate and the
   * top-up round are the part of the quest that works, and the part most
   * expensive to get subtly wrong twice.
   *
   * @param {object} paper needs `text`, `title` and `band`
   * @returns {Promise<{questions: Array, why: string[]}>} the reasons are
   *   worth keeping whether or not the paper survived: they are the only
   *   record of what the gates refused.
   */
  async function questionsForPaper(paper) {
    const why = []
    const written = await writeQuestions(paper)
    if (!written.length) return { questions: [], why: ['no questions came back'] }

    const seen = new Set()
    const kept = []
    // Which position the next question's answer is moved to. Counted over the
    // whole paper rather than per batch, so the top-up round carries on the
    // rotation instead of restarting it at A.
    let rotations = 0

    // One verdict per question, so the top-up's second look at a batch does
    // not pay for the same checks again.
    //
    // Keyed by the position as well as the stem: the verdict is "did the model
    // pick the right letter", so the same question rotated differently is a
    // different question to this gate, and a cached answer from the other
    // rotation would be read off the wrong one.
    const verdicts = new Map()
    const giveaway = async (q) => {
      const key = `${QL.questionStem(q.question)}|${q.correct}`
      if (!verdicts.has(key)) verdicts.set(key, await answerableWithoutReading(q))
      return verdicts.get(key)
    }

    /**
     * Puts a batch of questions past both gates, keeping what survives.
     *
     * Two passes rather than one. The structural check is free and has to run
     * in order, because it is what decides that two questions ask the same
     * thing. The giveaway check is a model call each and the questions are
     * independent, so those go together.
     */
    const sift = async (batch) => {
      const candidates = []
      // Within this batch only: a near-duplicate is dropped before it costs a
      // call, but a question the giveaway gate later refuses must not have
      // taken a stem with it, so `seen` is only added to on the way in.
      const local = new Set(seen)
      for (const q of batch) {
        const bad = QL.questionStructurallyOk(q, local)
        if (bad) { why.push(`dropped a ${q && q.type} question: ${bad}`); continue }
        local.add(QL.questionStem(q.question))
        // Rotated BEFORE the gate sees it, rather than on the way into `kept`.
        //
        // The example in the generator's own prompt shows "correct": 0, and a
        // model follows the example it is given - so questions arrived with
        // the answer bunched in A. The checking model has its own lean towards
        // the first option, and the two together made it land on the right
        // letter far more often than guessing would, which this gate can only
        // read as "answerable without the passage". It was throwing away about
        // three quarters of what was written where a fifth was expected, and
        // the position was doing a good deal of that work.
        //
        // Rotating first means the gate judges the question rather than where
        // the answer happened to sit. The spread across the bank is unchanged
        // - that is what the rotation was always for - it just happens one
        // step earlier.
        candidates.push({ ...q, ...QL.rotateAnswerTo(q, rotations++ % 4) })
      }

      const given = await mapLimit(candidates, GIVEAWAY_AT_ONCE, giveaway)

      for (let i = 0; i < candidates.length; i++) {
        if (kept.length >= QUESTIONS_WANTED) break
        const q = candidates[i]
        const stem = QL.questionStem(q.question)
        if (seen.has(stem)) continue
        if (given[i]) {
          // The stem, not just the type. "dropped a detail question" told us
          // nothing we could act on: the whole of the December diagnosis was
          // blocked on not being able to read the questions the gate threw
          // away, and a reason nobody can check is a reason nobody can fix.
          why.push(`dropped a ${q.type} question: answerable without the passage`
            + ` - "${String(q.question).trim().slice(0, 80)}"`)
          continue
        }
        seen.add(stem)
        // Already rotated on the way in, so what the gate judged is exactly
        // what the student sits.
        kept.push({
          type: q.type,
          question: q.question.trim(),
          options: q.options,
          correct: q.correct,
          explanation: q.explanation.trim(),
        })
      }
    }

    await sift(written)

    // A passage that has been downloaded, measured and passed as suitable is
    // too expensive to throw away because the giveaway gate happened to take
    // the only inference question. Eight asked to keep six leaves room for
    // two refusals and no more, and the paper check demands one of each of
    // four types - so one unlucky drop used to cost the whole passage.
    //
    // So the types actually missing are asked for again, once. A second round
    // that fails costs one call; a discarded passage costs a book download,
    // a suitability check and eight questions.
    const missingTypes = () => QL.REQUIRED_TYPES.filter((t) => !kept.some((q) => q.type === t))
    const missing = missingTypes()
    if (missing.length || kept.length < QUESTIONS_WANTED) {
      why.push(`topping up: ${kept.length} kept, missing ${missing.join(', ') || 'nothing but short'}`)
      try {
        // Enough to finish the paper, not merely enough to fill the gaps in
        // the type list. Twice the shortfall, because the giveaway gate is
        // about to take some of these too.
        const more = await writeQuestions(
          paper,
          missing.length ? missing : QL.REQUIRED_TYPES,
          (QUESTIONS_WANTED - kept.length) * 2,
        )
        const batch = Array.isArray(more) ? more : []

        // One of each missing type before any second helping. Sifting the
        // batch straight through filled the six places with two inference
        // questions and two vocabulary ones and left purpose empty, which
        // fails the paper check for the same reason it was short to begin
        // with.
        for (const type of missing) {
          for (const q of batch.filter((c) => c && c.type === type)) {
            if (kept.some((k) => k.type === type)) break
            if (kept.length >= QUESTIONS_WANTED) {
              // Full, and still missing a type the paper must have. What makes
              // way is a question of a type the paper does not require - a
              // gist, vocabulary or purpose one - because dropping a detail or
              // an inference question to make room for a detail or an
              // inference question would be a swap for its own sake.
              const spare = kept.findIndex((k) => !QL.REQUIRED_TYPES.includes(k.type))
              if (spare < 0) break
              why.push(`made room for a ${type} question by dropping a ${kept[spare].type} one`)
              kept.splice(spare, 1)
            }
            await sift([q])
          }
        }

        // Then anything still unused fills whatever space is left.
        await sift(batch)
      } catch (e) {
        why.push(`the top-up round failed: ${e.message || e}`)
      }
    }

    return { questions: kept, why }
  }

  /** One finished paper for one slot, or null with the reasons it failed. */
  async function buildPaper(genre, band, index) {
    const sourced = genre === 'news'
      ? await newsPiece(band, index)
      : await passageFromBooks(genre, band, index)
    if (!sourced.paper) return { paper: null, why: sourced.tried }

    const paper = sourced.paper

    // Our own news text is written to a level and may miss; a book extract was
    // already measured on the way out of questText.
    const misfit = QL.passageFitsBand(paper.text, band)
    if (misfit) return { paper: null, why: [`${genre}: ${misfit}`] }

    const fit = await suitableForSchool(paper)
    if (!fit.suitable) return { paper: null, why: [`${genre}: unsuitable - ${fit.why}`] }

    const { questions, why } = await questionsForPaper(paper)
    if (!questions.length) return { paper: null, why: [`${genre}: ${why[0] || 'no questions came back'}`] }

    paper.questions = questions
    const faults = QL.paperStructurallyOk(paper)
    if (faults.length) return { paper: null, why: [...why, ...faults] }

    paper.id = `rq-${Math.random().toString(36).slice(2, 10)}`
    paper.sourceKey = QL.sourceKey(paper)
    if (index.keys.has(paper.sourceKey)) return { paper: null, why: [...why, 'already in the bank'] }
    return { paper, why }
  }

  /**
   * The `lastSetOn` of a paper that has never been set.
   *
   * fromBank orders by `lastSetOn` ascending, and Firestore leaves a document
   * out of an ordered query when the field is absent - so a banked paper has
   * to carry one. A date-shaped string that sorts before every real day puts
   * an unused paper at the front of the queue, which is where a passage a
   * teacher has just written belongs.
   */
  const UNSET_DAY = '0000-00-00'

  /**
   * The passage, its provenance and its measurements, with no questions yet.
   *
   * Shared by the two teacher paths rather than copied into both, because
   * what a passage *is* has to be one answer. There are now two ways a paper
   * arrives - the model writes the questions, or the teacher brings their own
   * - and a second copy of this would drift. The field that drifted would be
   * one a student's screen reads.
   *
   * @param {object} input
   * @param {'model'|'teacher'} questionsBy who wrote the questions. Recorded
   *   rather than inferred from the presence of a field, so the bank can be
   *   asked the question directly: these two kinds of paper have been through
   *   different checks, and a row that cannot say which is a row nobody can
   *   audit.
   */
  function passageShell(input, questionsBy) {
    const text = String(input.text || '').trim()
    // Counted once and passed on. readingMinutes takes a word count, not the
    // text - handed the text it returns NaN, which is what every teacher
    // passage banked before this carried as its reading time.
    const words = QL.wordCount(text)
    return {
      genre: String(input.genre || ''),
      band: String(input.band || ''),
      title: String(input.title || '').trim(),
      text,
      attribution: String(input.attribution || '').trim(),
      licence: String(input.licence || ''),
      sourceUrl: String(input.sourceUrl || '').trim() || null,
      readability: { fk: QL.fkGrade(text), words },
      wordCount: words,
      minutes: QL.readingMinutes(words),
      source: 'teacher',
      questionsBy,
      writtenBy: String(input.writtenBy || '').trim() || null,
    }
  }

  /**
   * A paper from a passage a teacher wrote or chose.
   *
   * The reason this exists: sourcing is the half of the quest that fails.
   * Fourteen nights produced only twenty-seven distinct papers, news/y9 not
   * once, and the essay slot served Whitman and Thoreau to eleven-year-olds
   * because a readability formula cannot tell that free verse is
   * impenetrable. Question-writing is the half that works. So this hands the
   * sourcing to a teacher and keeps every gate that earns its place.
   *
   * What is kept: the question plan, the rotation, the structural checks, the
   * giveaway gate and the top-up round - the identical code the night runs,
   * through questionsForPaper.
   *
   * What changes: the reading level is reported rather than enforced, because
   * the teacher read the passage and the formula did not. The suitability
   * check still runs, and its opinion is returned rather than obeyed - it
   * exists to catch what a generator dragged in off the web, and refusing a
   * teacher's deliberate choice on a model's say-so would be the tail wagging
   * the dog. The provenance rules in paperStructurallyOk are untouched: a
   * passage must say where it came from and under what licence, which for a
   * teacher means either they wrote it or they can link to it.
   *
   * @param {object} input genre, band, title, text, attribution, licence,
   *   sourceUrl
   * @returns {Promise<{paper: object|null, why: string[], advisory: string[]}>}
   */
  async function paperFromPassage(input) {
    const paper = passageShell(input, 'model')

    // Said before any model is paid, so a passage that could never be banked
    // does not cost a round of questions first.
    const upfront = QL.passageStructurallyOk(paper, { bandIsAdvisory: true })
    if (upfront.length) return { paper: null, why: upfront, advisory: [] }

    const advisory = []
    const misfit = QL.passageFitsBand(paper.text, paper.band)
    // Not a refusal. Worth saying out loud all the same: a teacher who picked
    // the wrong band by accident should find out before the class does.
    if (misfit) advisory.push(`reading level: ${misfit}`)

    const fit = await suitableForSchool(paper)
    if (!fit.suitable) advisory.push(`the suitability check objected: ${fit.why}`)

    const { questions, why } = await questionsForPaper(paper)
    if (!questions.length) return { paper: null, why, advisory }

    paper.questions = questions
    const faults = QL.paperStructurallyOk(paper, { bandIsAdvisory: true })
    if (faults.length) return { paper: null, why: [...why, ...faults], advisory }

    paper.id = `tq-${Math.random().toString(36).slice(2, 10)}`
    paper.sourceKey = QL.sourceKey(paper)
    return { paper, why, advisory }
  }


  /**
   * A paper from a passage AND the questions a teacher wrote for it.
   *
   * The import path, and the difference from paperFromPassage is the whole
   * point of it: no model is called. A teacher who has written six questions
   * has already done, by reading the passage, the judging that the giveaway
   * gate exists to approximate on the model's behalf. So the gate is not run,
   * nothing is generated, and the paper costs nothing to bank and cannot be
   * refused by a machine's opinion of work it did not do. The suitability
   * check is skipped for the same reason: it exists to catch what a generator
   * dragged in off the web.
   *
   * What does still run is every check that is free and that a student would
   * feel - four distinct options, a correct index in range, an explanation to
   * show after the answer, no two questions asking the same thing, six of
   * them, and at least one detail and one inference. Those are not an
   * opinion. They are the shape the student's screen requires, and a paper
   * that broke them would break the screen.
   *
   * The answers are rotated, exactly as on the generated path. Six questions
   * written by hand put the right answer first far more often than chance
   * does - a teacher drafts the answer and then invents the distractors - and
   * a child who has noticed that has stopped reading.
   *
   * Not async, deliberately: it performs no I/O at all, and a signature that
   * said otherwise would invite a caller to think something was being waited
   * on. Only bankPaper touches the database.
   *
   * @param {object} input genre, band, title, text, attribution, licence,
   *   sourceUrl, writtenBy, and questions as parseQuestions returns them
   * @returns {{paper: object|null, why: string[], advisory: string[]}}
   */
  function paperFromImport(input) {
    const paper = passageShell(input, 'teacher')

    const upfront = QL.passageStructurallyOk(paper, { bandIsAdvisory: true })
    if (upfront.length) return { paper: null, why: upfront, advisory: [] }

    // A note, never a refusal - the teacher read the passage and
    // Flesch-Kincaid counted its syllables.
    const advisory = []
    const misfit = QL.passageFitsBand(paper.text, paper.band)
    if (misfit) advisory.push(`reading level: ${misfit}`)

    const given = Array.isArray(input.questions) ? input.questions : []
    let rotations = 0
    paper.questions = given.map((q) => {
      const tidy = {
        type: String((q && q.type) || ''),
        question: String((q && q.question) || '').trim(),
        options: Array.isArray(q && q.options) ? q.options.map((o) => String(o).trim()) : [],
        correct: Number.isInteger(q && q.correct) ? q.correct : -1,
        explanation: String((q && q.explanation) || '').trim(),
      }
      // Rotated only when there is something rotatable. rotateAnswerTo on a
      // question with three options would move the answer to a place that
      // does not exist, and a malformed question has to reach
      // paperStructurallyOk intact to be reported as the fault it is.
      if (tidy.options.length !== 4 || tidy.correct < 0 || tidy.correct > 3) return tidy
      return { ...tidy, ...QL.rotateAnswerTo(tidy, rotations++ % 4) }
    })

    const faults = QL.paperStructurallyOk(paper, { bandIsAdvisory: true })
    if (faults.length) return { paper: null, why: faults, advisory }

    paper.id = `tq-${Math.random().toString(36).slice(2, 10)}`
    paper.sourceKey = QL.sourceKey(paper)
    return { paper, why: [], advisory }
  }

  /**
   * Banks a teacher's paper and publishes the quiz set a student sits.
   *
   * Banked rather than set for a day. A paper in the bank is picked up by the
   * night ahead of anything it would generate (see runNight), so a teacher
   * adds passages when they have time and the night spends them - which is
   * the arrangement that does not depend on anybody being at a desk at 2am.
   */
  async function bankPaper(paper) {
    // Published straight away, and before the paper is set for any day,
    // because the quiz editor is how a teacher reviews what came back. There
    // is no second editor written for the purpose, and a review step that
    // waited for the paper to go live would be a review of a paper students
    // were already sitting.
    const quizSetId = await publishQuizSet(paper, '')
    await db.collection(QUEST_BANK).doc(paper.id).set({
      ...paper,
      // Recorded rather than derived by whoever reads this document. The id
      // is deterministic, but a screen that rebuilt it from the prefix would
      // be a second place that has to change if the prefix ever does.
      quizSetId,
      createdAt: Date.now(),
      lastSetOn: UNSET_DAY,
      timesSet: 0,
    })
    return { id: paper.id, quizSetId }
  }

  /**
   * An unused teacher paper for a slot, if the bank holds one.
   *
   * Served by the same index fromBank uses - genre, band, lastSetOn ascending
   * - because an unused paper carries UNSET_DAY and therefore sorts first.
   * Filtering in memory rather than with two more equality clauses keeps this
   * off a new composite index, which is a thing a nightly job cannot be left
   * waiting on.
   */
  async function freshTeacherPaper(genre, band, exclude) {
    const snap = await db.collection(QUEST_BANK)
      .where('genre', '==', genre)
      .where('band', '==', band)
      .orderBy('lastSetOn', 'asc')
      .limit(20)
      .get()
    for (const docSnap of snap.docs) {
      const paper = docSnap.data()
      if (!paper || !paper.id || paper.pulled) continue
      if (exclude.has(paper.id)) continue
      if (paper.source !== 'teacher') continue
      if (Number(paper.timesSet) > 0) continue
      return paper
    }
    return null
  }

  /**
   * A paper the bank already holds, for a slot tonight could not fill.
   *
   * A reading day with two tasks is a bad day; a reading day with none is a
   * broken feature, and a chapter of Treasure Island nobody has read since
   * March is a perfectly good task.
   */
  async function fromBank(genre, band, exclude) {
    const snap = await db.collection(QUEST_BANK)
      .where('genre', '==', genre)
      .where('band', '==', band)
      .orderBy('lastSetOn', 'asc')
      .limit(BANK_POOL)
      .get()
    // Ordered by date in the query and by cycle in memory, rather than by
    // cycle in the query.
    //
    // Firestore drops a document that lacks a field the query orders by, so
    // ordering by `timesSet` would make a paper banked before the bank counted
    // settings invisible - not passed over, gone. It would also need a second
    // composite index, which is a thing a nightly job cannot be left waiting
    // on. Ordering by the date gets the stalest papers out of the collection,
    // and `nextInCycle` decides between them, where an absent count is simply
    // zero.
    //
    // The pool is read whole for that reason, so BANK_POOL has to exceed the
    // papers one genre and band will ever hold. It does, several times over.
    return QL.nextInCycle(snap.docs.map((d) => d.data()), exclude)
  }

  /** Tonight's six, banked, and set for the day. */
  /**
   * Writes a paper out as a quiz set, which is what a student actually sits.
   *
   * Written once and then left alone. A paper reused from the bank in March
   * may by then have had a wrong answer corrected or a clumsy question
   * reworded by a teacher, and re-deriving the set from the generator's
   * original would silently undo that work. So an existing set keeps its
   * questions and is only told which day it is set for.
   *
   * @returns {Promise<string>} the quiz set id
   */
  async function publishQuizSet(paper, dayKey) {
    const id = QQ.quizSetIdFor(paper.id)
    const ref = db.collection(QUIZ_SETS).doc(id)
    const existing = await ref.get()
    if (existing.exists) {
      await ref.set({ questDay: String(dayKey) }, { merge: true })
      return id
    }
    await ref.set(QQ.quizSetFromPaper(paper, dayKey))
    return id
  }

  /**
   * One tiny call, to find out whether there is any point in the rest.
   *
   * The suitability check is the first model call every slot makes, and a
   * failed check refuses the passage rather than publishing it unchecked - so
   * an unreachable model does not look like an unreachable model. It looks
   * like all six papers being unsuitable, after four and a half minutes and
   * sixty-odd calls. This asks once, costs about nothing, and says the status
   * and the body it got back.
   */
  async function modelReachable() {
    try {
      const reply = await ask({
        max_tokens: 16,
        messages: [{ role: 'user', content: 'Reply with one word: ready' }],
      })
      if (!/ready/i.test(String(reply))) {
        return { ok: false, why: `it replied "${String(reply).slice(0, 120)}" rather than "ready"` }
      }
      return { ok: true }
    } catch (e) {
      return { ok: false, why: String(e.message || e) }
    }
  }

  async function runNight(dayKey) {
    const reach = await modelReachable()
    if (!reach.ok) {
      const error = `the model could not be reached: ${reach.why}`
      console.error(`questNightly: ${dayKey} ${error}`)
      // Returned as an error rather than six missed slots, because they are
      // not the same thing and the teacher's panel should not say they are.
      return { day: dayKey, made: [], reused: [], missed: [], set: 0, error }
    }

    const index = await readIndex()
    const slots = []
    for (const genre of QL.GENRES) {
      for (const band of ['y6', 'y9']) slots.push({ genre, band })
    }

    const report = { day: dayKey, made: [], reused: [], missed: [], bankBefore: index.count }

    // Slots a teacher has already placed a paper in for this day.
    //
    // The day document is written whole at the end of this function, so
    // without reading it first a night would wipe anything scheduled in
    // advance - and silently, since the paper would still be in the bank. A
    // scheduled slot is left exactly as it is and nothing is generated for
    // it, which is also what stops the night paying for a passage it is
    // about to throw away.
    //
    // Only entries marked `scheduled` are protected. A paper last night's run
    // put there is not, because "Generate now" has always meant replace what
    // is set, and a teacher's placement is the only thing that outranks it.
    const existing = await db.collection(DAILY_QUEST).doc(dayKey).get()
    const kept = new Map()
    for (const p of (existing.exists ? (existing.data() || {}).papers : []) || []) {
      if (p && p.scheduled && p.id) kept.set(`${p.genre}/${p.band}`, p)
    }

    // A teacher's passage is used before anything the night would write.
    //
    // The bank used to be a fallback only, which was right when everything in
    // it came from the same generator. It is wrong now: a passage a teacher
    // chose is better material than one scraped from Gutenberg and passed by
    // a syllable count, so if the night generated first the teacher's work
    // would sit unused for as long as the generator kept succeeding.
    //
    // Claimed before the slots run, and in order, because two slots of the
    // same genre and band would otherwise race to the same document.
    const claimed = new Set()
    const fromTeacher = new Map()
    for (const slot of slots) {
      // A slot already placed by hand needs nothing found for it.
      if (kept.has(`${slot.genre}/${slot.band}`)) continue
      try {
        const got = await freshTeacherPaper(slot.genre, slot.band, claimed)
        if (got) {
          fromTeacher.set(`${slot.genre}/${slot.band}`, got)
          claimed.add(got.id)
        }
      } catch (e) {
        // The night must run whether or not this query does.
        console.warn(`quest: could not look for a teacher paper for ${slot.genre}/${slot.band}:`, e.message || e)
      }
    }

    // Six slots at once: each is several model calls and a book download, and
    // the function has nine minutes.
    const built = await Promise.all(slots.map(async (slot) => {
      const label = `${slot.genre}/${slot.band}`
      // Placed by a teacher for this day: kept as it stands, and nothing is
      // generated or paid for.
      if (kept.has(label)) return { slot, paper: null, why: [], entry: kept.get(label) }
      const mine = fromTeacher.get(label)
      if (mine) return { slot, paper: mine, why: [], teacher: true }
      // A genre teachers supply is never generated, only placed. Falling
      // through to the bank below is the whole of the behaviour: an unused
      // teacher paper was already claimed above, so what is left is a
      // recycled one, and if the bank is empty the slot is honestly missed.
      //
      // Said as a reason rather than left silent, because "no news today"
      // read as a generator failure for a fortnight, and the thing a teacher
      // needs to be told is that the bank wants filling.
      if (!QL.isGenerated(slot.genre)) {
        return {
          slot,
          paper: null,
          why: [`${slot.genre} is supplied by teachers, and the bank has none unused for ${slot.band}`],
        }
      }
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          const got = await buildPaper(slot.genre, slot.band, index)
          if (got.paper) return { slot, paper: got.paper, why: got.why }
          console.warn(`quest: ${slot.genre}/${slot.band} attempt ${attempt} refused: ${JSON.stringify(got.why)}`)
          if (attempt === 2) return { slot, paper: null, why: got.why }
        } catch (e) {
          // Written out per slot as well as in the report: a nine-minute
          // function that runs out of time never reaches the report at all,
          // and then the only trace of what went wrong is this line.
          console.warn(`quest: ${slot.genre}/${slot.band} attempt ${attempt} threw: ${e.message || e}`)
          if (attempt === 2) return { slot, paper: null, why: [String(e.message || e)] }
        }
      }
      return { slot, paper: null, why: ['gave up'] }
    }))

    const papers = []
    const usedIds = new Set()

    // Day entries a teacher placed, carried through untouched. They are
    // already entries rather than papers - their quiz sets were published
    // when they were scheduled - so they travel separately from `papers`,
    // which holds papers this run still has to publish.
    const placed = []

    for (const out of built) {
      const label = `${out.slot.genre}/${out.slot.band}`

      if (out.entry) {
        placed.push(out.entry)
        usedIds.add(out.entry.id)
        report.made.push({
          slot: label, title: out.entry.title, fk: out.entry.readability?.fk ?? null,
          dropped: [], teacher: true, scheduled: true,
        })
        continue
      }

      // A teacher's paper is already in the bank, so it is marked as set
      // rather than written again. A full overwrite here would reset the
      // createdAt and the timesSet the bank keeps, and the sourceKey check
      // below would reject it for being in the bank - which it is, on
      // purpose.
      if (out.teacher) {
        const paper = out.paper
        await db.collection(QUEST_BANK).doc(paper.id).set(
          { lastSetOn: dayKey, timesSet: (Number(paper.timesSet) || 0) + 1 },
          { merge: true },
        )
        papers.push(paper)
        usedIds.add(paper.id)
        report.made.push({
          slot: label,
          title: paper.title,
          fk: paper.readability?.fk ?? null,
          dropped: [],
          teacher: true,
        })
        continue
      }

      if (out.paper) {
        const paper = out.paper
        // The six slots run at once, so two of them can arrive at the same
        // source before either has been banked. The index check inside
        // buildPaper reads a snapshot taken before any of them ran.
        if (index.keys.has(paper.sourceKey)) {
          report.missed.push({ slot: label, why: [...out.why, 'another slot took the same source tonight'] })
          continue
        }
        await db.collection(QUEST_BANK).doc(paper.id).set({
          ...paper,
          createdAt: Date.now(),
          lastSetOn: dayKey,
          timesSet: 1,
        })
        index.keys.add(paper.sourceKey)
        if (paper.workId && paper.chapter) {
          const list = index.chaptersByWork[paper.workId] || (index.chaptersByWork[paper.workId] = new Set())
          list.add(paper.chapter)
        }
        papers.push(paper)
        usedIds.add(paper.id)
        report.made.push({ slot: label, title: paper.title, fk: paper.readability.fk, dropped: out.why })
        continue
      }

      const spare = await fromBank(out.slot.genre, out.slot.band, usedIds)
      if (spare) {
        await db.collection(QUEST_BANK).doc(spare.id).set(
          { lastSetOn: dayKey, timesSet: QL.timesSetOf(spare) + 1 },
          { merge: true },
        )
        papers.push(spare)
        usedIds.add(spare.id)
        report.reused.push({ slot: label, title: spare.title, why: out.why })
      } else {
        report.missed.push({ slot: label, why: out.why })
      }
    }

    // Logged as JSON rather than handed to console.error as an object.
    // Node's inspector stops at two levels deep and prints the rest as
    // "[Array]" - and the reasons are three deep, one list per slot. The
    // first night this failed, every slot came back as { slot, why: [Array] }
    // and the only record of why was the reply to the browser.
    console.log(`questNightly: ${dayKey} ${JSON.stringify(report)}`)

    // Nothing at all leaves yesterday's quest standing, which is better than
    // an empty card that says there is no reading today. A day that holds
    // only scheduled papers is not nothing, so it is written.
    if (!papers.length && !placed.length) {
      console.error(`questNightly: nothing could be set for ${dayKey}`)
      return { ...report, set: 0 }
    }

    // Each paper becomes a quiz set before the day's index names it, so a
    // card can never point at a paper a student cannot open. The scheduled
    // ones were published when they were placed.
    for (const p of papers) await publishQuizSet(p, dayKey)

    const entries = [...placed, ...papers.map((p) => QQ.dayEntryFromPaper(p, dayKey))]
    await db.collection(DAILY_QUEST).doc(dayKey).set({
      day: dayKey,
      setAt: Date.now(),
      papers: entries,
    })

    return { ...report, set: entries.length }
  }

  /**
   * A banked paper set for a particular day by a teacher.
   *
   * The bank's own rotation decides when a passage is used, which is the
   * right default and the wrong answer when a passage belongs to a
   * particular lesson. So a teacher can place one.
   *
   * The entry is marked `scheduled`, and that mark is what makes this
   * survive: runNight writes the day document whole, so without a way to
   * tell a teacher's placement from last night's output, the 2.30am run
   * would quietly wipe anything set in advance. A night keeps a scheduled
   * slot and does not generate for it.
   *
   * One paper per slot, so placing one into an occupied slot replaces what
   * was there. The replaced paper stays in the bank.
   */
  async function schedulePaper(dayKey, paperId) {
    const bankRef = db.collection(QUEST_BANK).doc(String(paperId))
    const snap = await bankRef.get()
    if (!snap.exists) return { scheduled: false, why: 'there is no such paper in the bank' }
    const paper = snap.data() || {}
    if (paper.pulled) return { scheduled: false, why: 'that paper was taken down and cannot be set again' }
    if (!paper.id) return { scheduled: false, why: 'that bank entry has no paper in it' }

    const ref = db.collection(DAILY_QUEST).doc(String(dayKey))
    const daySnap = await ref.get()
    const doc = daySnap.exists ? (daySnap.data() || {}) : {}
    const papers = Array.isArray(doc.papers) ? doc.papers : []

    const sameSlot = (p) => p && p.genre === paper.genre && p.band === paper.band
    const already = papers.find((p) => p && p.id === paper.id)
    if (already) {
      return { scheduled: false, why: 'that paper is already set for that day' }
    }
    const replaced = papers.find(sameSlot)

    // The set before the day's index names it, so a card can never point at
    // a paper a student cannot open.
    await publishQuizSet(paper, dayKey)
    const entry = { ...QQ.dayEntryFromPaper(paper, dayKey), scheduled: true }

    await ref.set({
      day: String(dayKey),
      setAt: Date.now(),
      papers: [...papers.filter((p) => !sameSlot(p)), entry],
    })
    await bankRef.set(
      { lastSetOn: String(dayKey), timesSet: (Number(paper.timesSet) || 0) + 1 },
      { merge: true },
    )
    return {
      scheduled: true,
      slot: `${paper.genre}/${paper.band}`,
      replaced: replaced ? replaced.title : null,
      papersOnDay: papers.filter((p) => !sameSlot(p)).length + 1,
    }
  }

  /**
   * Taking a scheduled paper off a day without condemning it.
   *
   * Not the same act as pulling. Pull means a paper should never be set
   * again, which is the right answer to "this is unsuitable" and much too
   * strong for "I put it on the wrong Tuesday". So this removes the entry and
   * hands the paper back to the bank as though it had never been set, which
   * is also what makes the night pick it up again as fresh material.
   */
  async function unschedulePaper(dayKey, paperId) {
    const ref = db.collection(DAILY_QUEST).doc(String(dayKey))
    const daySnap = await ref.get()
    if (!daySnap.exists) return { unscheduled: false, why: 'no quest is set for that day' }
    const doc = daySnap.data() || {}
    const papers = Array.isArray(doc.papers) ? doc.papers : []
    const gone = papers.find((p) => p && p.id === paperId)
    if (!gone) return { unscheduled: false, why: 'that paper is not set for that day' }
    if (!gone.scheduled) {
      return {
        unscheduled: false,
        why: 'the night set that paper rather than a teacher, so take it down with Pull',
      }
    }

    await ref.set({ ...doc, papers: papers.filter((p) => !(p && p.id === paperId)), setAt: Date.now() })

    const bankRef = db.collection(QUEST_BANK).doc(String(paperId))
    const banked = await bankRef.get()
    if (banked.exists) {
      const times = Math.max(0, (Number((banked.data() || {}).timesSet) || 0) - 1)
      await bankRef.set(
        // Back to the front of the queue when this was its only outing, so an
        // unscheduled passage is used rather than quietly shelved.
        { timesSet: times, lastSetOn: times ? (banked.data() || {}).lastSetOn || UNSET_DAY : UNSET_DAY },
        { merge: true },
      )
    }
    return { unscheduled: true, slot: `${gone.genre}/${gone.band}`, papersLeft: papers.length - 1 }
  }

  /**
   * A teacher taking one of today's papers down.
   *
   * The gates are automatic and the suitability check is a model's opinion, so
   * there has to be a way for a person who disagrees to remove a paper from
   * the day in one press. The paper is marked pulled rather than deleted - the
   * bank is the record of what was made, and a paper removed without a trace
   * cannot be learned from - and the slot is refilled from the bank where
   * anything is available.
   *
   * Students cannot do this: the rules forbid writing dailyQuest from a
   * browser at all, which is the point of it being here.
   */
  async function pullPaper(dayKey, paperId) {
    // No day means a paper sitting in the bank that has never been set - a
    // passage a teacher has just added and thought better of. There is no day
    // document to take it out of, so marking it is the whole job. "Pulled"
    // means the same thing either way: never set again.
    if (!dayKey) {
      const ref = db.collection(QUEST_BANK).doc(String(paperId))
      const snap = await ref.get()
      if (!snap.exists) return { pulled: false, why: 'there is no such paper in the bank' }
      const paper = snap.data() || {}
      if (Number(paper.timesSet) > 0) {
        return {
          pulled: false,
          why: 'that paper has already been set for a day, so pull it from that day instead',
        }
      }
      await ref.set({ pulled: true, pulledOn: '', pulledAt: Date.now() }, { merge: true })
      return { pulled: true, slot: `${paper.genre}/${paper.band}`, replacedWith: null, papersLeft: 0 }
    }

    const ref = db.collection(DAILY_QUEST).doc(String(dayKey))
    const snap = await ref.get()
    if (!snap.exists) return { pulled: false, why: 'no quest is set for that day' }

    const doc = snap.data() || {}
    const papers = Array.isArray(doc.papers) ? doc.papers : []
    const gone = papers.find((p) => p && p.id === paperId)
    if (!gone) return { pulled: false, why: 'that paper is not set for that day' }

    const kept = papers.filter((p) => p && p.id !== paperId)

    // Marked, not deleted. A pulled paper must never come back on its own.
    await db.collection(QUEST_BANK).doc(String(paperId)).set(
      { pulled: true, pulledOn: dayKey, pulledAt: Date.now() },
      { merge: true },
    )

    const inUse = new Set(kept.map((p) => p.id))
    inUse.add(paperId)
    // fromBank skips pulled papers, so the one just taken down cannot come
    // back as its own replacement.
    const replacement = await fromBank(gone.genre, gone.band, inUse)

    if (replacement) {
      await db.collection(QUEST_BANK).doc(replacement.id).set(
        { lastSetOn: dayKey, timesSet: QL.timesSetOf(replacement) + 1 },
        { merge: true },
      )
      await publishQuizSet(replacement, dayKey)
      kept.push(QQ.dayEntryFromPaper(replacement, dayKey))
    }

    await ref.set({ ...doc, papers: kept, pulledAt: Date.now() })
    return {
      pulled: true,
      slot: `${gone.genre}/${gone.band}`,
      replacedWith: replacement ? replacement.title : null,
      papersLeft: kept.length,
    }
  }

  return {
    sydneyDayKey,
    runNight,
    pullPaper,
    publishQuizSet,
    firstJson,
    modelReachable,
    buildPaper,
    questionsForPaper,
    paperFromPassage,
    paperFromImport,
    bankPaper,
    schedulePaper,
    unschedulePaper,
    freshTeacherPaper,
    UNSET_DAY,
    BANK_POOL,
    GIVEAWAY_MODEL,
    readIndex,
    candidateWorks,
    passageFromBooks,
    newsPiece,
    writeQuestions,
    answerableWithoutReading,
    suitableForSchool,
    GIVEAWAY_TRIALS,
    QUEST_BANK,
    DAILY_QUEST,
    QUIZ_SETS,
  }
}

module.exports = { make, NEWS_EXCLUSIONS, NEWS_TOPICS, QUEST_BANK, DAILY_QUEST }
