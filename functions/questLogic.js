/**
 * The parts of the daily reading quest that are decisions rather than calls.
 *
 * Everything here is pure: given a passage and some questions it says whether
 * they are fit to put in front of a child, and at which level. That means the
 * whole judgement half of the job can be tested on a laptop with no
 * credentials, no network and no cost - which is how the balance repair got
 * proven before it ever touched the database.
 *
 * It lives in functions/ rather than scripts/lib/ because the deployed job is
 * its main caller; the test harness reaches in from outside.
 */

/** Text as a reader meets it: no tags, no entities, single spaces. */
function stripHtml(html) {
  return String(html || '')
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&(?:#39|apos|rsquo|lsquo);/gi, "'")
    .replace(/&(?:quot|ldquo|rdquo);/gi, '"')
    .replace(/&[a-z]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function words(text) {
  return stripHtml(text).split(/[^A-Za-z0-9'-]+/).filter((w) => /[A-Za-z0-9]/.test(w))
}

/**
 * Sentences, counted the way a reading-level formula needs them.
 *
 * An abbreviation is not the end of a sentence, and a passage of dialogue is
 * full of them. Counting "Mr. Holmes said so." as two sentences halves the
 * average sentence length and makes Conan Doyle look like a picture book.
 */
function sentences(text) {
  const flat = stripHtml(text)
    .replace(/\b(Mr|Mrs|Ms|Dr|St|Prof|Sgt|Capt|Lt|Rev|Hon|Jr|Sr|vs|etc|eg|ie|approx|No)\./gi, '$1')
    .replace(/\b([A-Z])\./g, '$1')
  const parts = flat.split(/[.!?]+(?=\s|$)/).map((s) => s.trim()).filter(Boolean)
  return parts.length || (words(text).length ? 1 : 0)
}

/**
 * Syllables in one word, by the vowel-group rule.
 *
 * Wrong on individual words - "fire" and "poem" both come out as one - but
 * the formula wants an average over several hundred words, where the errors
 * cancel. Anything cleverer needs a pronunciation dictionary, which is
 * megabytes to ship for a number used to make one yes-or-no decision.
 */
function syllablesIn(word) {
  const w = String(word).toLowerCase().replace(/[^a-z]/g, '')
  if (!w) return 0
  if (w.length <= 3) return 1
  const trimmed = w
    .replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, '')
    .replace(/^y/, '')
  const groups = trimmed.match(/[aeiouy]{1,2}/g)
  return Math.max(1, groups ? groups.length : 1)
}

/**
 * Flesch-Kincaid grade level: roughly the US school year that can read it.
 *
 * Crude by design. It cannot tell that a short sentence about mitosis is
 * harder than a long one about a dog, so it is used as a floor and not as a
 * judgement - it catches the Y9 paper that is really Y12 and leaves the rest
 * to a teacher's eye.
 */
function fkGrade(text) {
  const ws = words(text)
  const ss = sentences(text)
  if (!ws.length || !ss) return null
  const syl = ws.reduce((n, w) => n + syllablesIn(w), 0)
  const grade = 0.39 * (ws.length / ss) + 11.8 * (syl / ws.length) - 15.59
  return Math.round(grade * 10) / 10
}

function wordCount(text) {
  return words(text).length
}

/** A piece read at a child's pace, not an adult's. */
function readingMinutes(count) {
  return Math.max(1, Math.round(Number(count || 0) / 180))
}

/**
 * The two levels the quest is written for, and what each will accept.
 *
 * The word counts are ranges rather than targets: a chapter does not end
 * where a word budget does, and refusing a good extract for being forty words
 * long is how a night ends with nothing set.
 */
const BANDS = {
  y6: { fkMin: 5.0, fkMax: 7.9, minWords: 400, maxWords: 650 },
  y9: { fkMin: 8.0, fkMax: 11.5, minWords: 600, maxWords: 900 },
}

const GENRES = ['news', 'essay', 'fiction']

/**
 * The genres the night writes for itself.
 *
 * News is not among them, and that is the whole of the change: a news
 * report has to be true, which means reading several live sources and
 * agreeing the facts between them. The generator could not do it - its
 * search would return an index page, it would rightly refuse to invent
 * numbers, and the slot came back empty. A teacher pasting an article does
 * that sourcing in the act of choosing it, so news is supplied by hand and
 * the night only places what the bank already holds.
 *
 * Kept as a list rather than a `genre !== 'news'` test so that turning a
 * genre over to teachers, or back, is one edit in one place.
 */
const GENERATED_GENRES = ['essay', 'fiction']

/** Whether the night writes this genre, or waits for a teacher to bank one. */
function isGenerated(genre) {
  return GENERATED_GENRES.includes(String(genre || ''))
}

/**
 * How many times a paper has been set, for ordering purposes.
 *
 * Absent is zero. A paper banked before the bank counted settings has no
 * `timesSet` at all, and reading that as NaN would sort it past everything
 * or nowhere depending on the comparison - either way it would never be
 * picked again.
 */
function timesSetOf(paper) {
  const n = Number((paper || {}).timesSet)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

/**
 * The next paper to set from a pool, so the pool is used in whole cycles.
 *
 * Least-set first, and only then least-recently-set. Ordering by the date
 * alone very nearly does this already - a paper that has never been set
 * carries a date that sorts before every real one - but it breaks as soon
 * as a date is wrong or missing, and a paper whose `lastSetOn` was never
 * written would then be served every single night. Counting settings says
 * what was actually meant: nothing goes round twice until everything has
 * gone round once.
 *
 * The id is the last tiebreak so that two papers banked in the same minute
 * do not depend on the order Firestore happened to return them in. A night
 * that picks differently on a retry is a night that sets two papers.
 *
 * @param {Array<object>} pool papers for one genre and band
 * @param {Set<string>} [exclude] ids already taken by another slot tonight
 * @returns {object|null}
 */
function nextInCycle(pool, exclude) {
  const taken = exclude || new Set()
  const usable = (Array.isArray(pool) ? pool : []).filter((p) => {
    if (!p || !p.id) return false
    // A paper a teacher took down does not come back, here or anywhere.
    if (p.pulled) return false
    return !taken.has(p.id)
  })
  usable.sort((a, b) => (timesSetOf(a) - timesSetOf(b))
    || String(a.lastSetOn || '').localeCompare(String(b.lastSetOn || ''))
    || String(a.id).localeCompare(String(b.id)))
  return usable[0] || null
}

/**
 * What a passage may be set under.
 *
 * The generator can only ever produce two of these: it writes its own news
 * ('original') and takes book extracts whose authors died before 1955
 * ('public-domain'). The rest exist for passages a teacher brings.
 *
 * 'copyright-study' is in-copyright material - a news article, a textbook
 * page, a chapter - copied for a class to study. The school's decision, taken
 * knowingly: the quest is read inside the app by enrolled students and is not
 * published anywhere, which is the use Australian fair dealing for research
 * or study contemplates. It is recorded as its own value rather than waved
 * through as 'original' so that what the school holds and why is answerable
 * from the data, and so that a passage like this could be found again if the
 * position ever needed revisiting.
 */
const LICENCES = ['public-domain', 'cc-by-nd', 'cc-by', 'cc-by-sa', 'original', 'copyright-study']

/** Licences for which there may be no URL to give: ours, and a copied page. */
const LICENCE_NEEDS_NO_URL = ['original', 'copyright-study']

/** Which band a student reads, from their year group. */
function bandFromYearGroup(yearGroup) {
  const year = Number(String(yearGroup == null ? '' : yearGroup).replace(/[^0-9]/g, '')) || 0
  if (!year) return 'y6'
  return year >= 8 ? 'y9' : 'y6'
}

/**
 * Whether a passage belongs in a band, and if not, why not.
 *
 * Returns null when it fits, so a caller reads it as "no objection".
 */
function passageFitsBand(text, band) {
  const spec = BANDS[band]
  if (!spec) return `unknown band ${band}`
  const count = wordCount(text)
  if (count < spec.minWords) return `${count} words, short of ${spec.minWords}`
  if (count > spec.maxWords) return `${count} words, over ${spec.maxWords}`
  const fk = fkGrade(text)
  if (fk === null) return 'nothing readable in it'
  if (fk < spec.fkMin) return `reads at grade ${fk}, under ${spec.fkMin} for ${band}`
  if (fk > spec.fkMax) return `reads at grade ${fk}, over ${spec.fkMax} for ${band}`
  return null
}

/**
 * Every question type a paper may contain.
 *
 * Wider than the old six, because the old six were a guess at what a reading
 * paper asks and the real papers ask more than that. Taken from OC and
 * selective papers: how a character feels, the impression a passage gives of
 * somebody, what the language itself is doing, what the writer is up to.
 * "The language used by the Phoenix is repetitive and limited / is copied from
 * that of the children / is a mixture of formal and less formal styles" is a
 * question the old list had no name for, so it could not be asked for.
 */
const QUESTION_TYPES = [
  'gist', 'theme', 'detail', 'inference', 'feeling', 'vocabulary', 'language', 'purpose',
]

/**
 * The three kinds of work a paper has to ask for, and the types that do each.
 *
 * Grouped rather than listed because the types inside a group are the same
 * question wearing different clothes. "How does Mikey feel about crossing the
 * river" and "what does the Medicare example suggest" are both asking a reader
 * to go past what the passage states, and a paper that has one does not need
 * the other to be a paper.
 */
const QUESTION_GROUPS = {
  literal: ['detail'],
  inferential: ['inference', 'feeling', 'gist', 'theme'],
  language: ['vocabulary', 'language', 'purpose'],
}

/**
 * The six types one paper asks, in order.
 *
 * Varies between papers, which the fixed list it replaces did not. A fixed
 * plan meant every passage in the bank asked gist, detail, detail, inference,
 * vocabulary, purpose, in that order - so a child doing three a day for a week
 * met the same paper twenty-one times with the words changed. The variation is
 * the point of the mix, not a decoration on it.
 *
 * Deterministic from the seed rather than random, so the same passage asks the
 * same mix every time it is built. A night that retries a slot must not get a
 * different paper shape on the second attempt, and a test must be able to say
 * what it expects.
 *
 * One from each group first, so the paper is publishable by construction
 * rather than by luck, and the rest drawn from the whole pool with nothing
 * appearing three times.
 *
 * @param {string} seed anything stable about the paper - its source key
 * @returns {string[]} six types
 */
function questionPlan(seed) {
  // A small deterministic generator. Not for anything that needs to be
  // unguessable; it needs to be stable and to spread, and it does both.
  let h = 2166136261
  for (const ch of String(seed || 'cleverspace')) {
    h ^= ch.charCodeAt(0)
    h = Math.imul(h, 16777619)
  }
  const next = () => {
    h ^= h << 13; h >>>= 0
    h ^= h >>> 17
    h ^= h << 5; h >>>= 0
    return h / 4294967296
  }
  const pick = (list) => list[Math.floor(next() * list.length) % list.length]

  const plan = Object.keys(QUESTION_GROUPS).map((g) => pick(QUESTION_GROUPS[g]))
  const counts = () => plan.reduce((m, t) => Object.assign(m, { [t]: (m[t] || 0) + 1 }), {})
  let guard = 0
  while (plan.length < 6 && guard++ < 200) {
    const t = pick(QUESTION_TYPES)
    if ((counts()[t] || 0) >= 2) continue
    plan.push(t)
  }
  // A short draw cannot happen with eight types and a cap of two, but a plan
  // of five would silently ask for five questions, so it is topped up rather
  // than trusted.
  while (plan.length < 6) plan.push('detail')

  // Shuffled so the required three are not always the first three.
  for (let i = plan.length - 1; i > 0; i--) {
    const k = Math.floor(next() * (i + 1)) % (i + 1)
    const tmp = plan[i]; plan[i] = plan[k]; plan[k] = tmp
  }
  return plan
}

/**
 * The order a paper asks in when nothing has said otherwise.
 *
 * Kept because it is what the prompt shows the model as an example of the
 * shape of a type name, and because a caller with no paper to seed from needs
 * something to ask for.
 */
const QUESTION_PLAN = questionPlan('')

/**
 * What a paper must ask before it is worth setting: one of each group.
 *
 * It was two types, detail and inference, and the narrowing was forced rather
 * than chosen. The giveaway gate - which put every question to a model with
 * the passage withheld and binned it if the model answered - refused
 * vocabulary, gist and purpose questions far more often than the other two,
 * because a model knows what a word means without reading anything and gist
 * hands most of the answer to the options. One night's measured rejections:
 *
 *     vocabulary 56   gist 39   purpose 36   inference 35   detail 14
 *
 * "no vocabulary question" became the commonest reason a finished paper was
 * thrown away, so the bar was dropped to the two types the gate was a fair
 * test of. The gate is gone now, and with it the reason to ask for less.
 *
 * Three groups rather than three types, because a question about how a
 * character feels does the same work as one about what a passage implies, and
 * a paper holding one does not need the other. The groups are what makes the
 * mix able to vary and the bar able to be met at the same time.
 */
const REQUIRED_GROUPS = Object.keys(QUESTION_GROUPS)

/**
 * The type asked for when a group has nothing in it yet.
 *
 * The first member of each group, which is the plainest one to ask for: a
 * top-up round wanting an inferential question is better off asking for an
 * inference question than for a theme.
 */
const REQUIRED_TYPES = REQUIRED_GROUPS.map((g) => QUESTION_GROUPS[g][0])

/** The group a type belongs to, or null if it is not a type we know. */
function groupOf(type) {
  return REQUIRED_GROUPS.find((g) => QUESTION_GROUPS[g].includes(String(type))) || null
}

/**
 * The groups a set of questions does not cover yet.
 *
 * @param {Array<object>} questions
 * @returns {string[]} group names
 */
function missingGroups(questions) {
  const have = new Set((Array.isArray(questions) ? questions : [])
    .map((x) => groupOf(x && x.type))
    .filter(Boolean))
  return REQUIRED_GROUPS.filter((g) => !have.has(g))
}

/** Two questions asking the same thing in different words share a stem. */
function questionStem(question) {
  return String(question || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
}

/**
 * Cheap rejections of one question, before anything is spent judging it.
 *
 * Returns a reason or null. The expensive check - whether it can be answered
 * without reading the passage at all - costs a model call and happens later,
 * only to questions that get past here.
 */
function questionStructurallyOk(q, seenStems) {
  if (!q || typeof q !== 'object') return 'not an object'
  if (typeof q.question !== 'string' || q.question.trim().length < 15) return 'stem too short'
  if (!QUESTION_TYPES.includes(q.type)) return `unknown type ${q.type}`
  if (!Array.isArray(q.options) || q.options.length !== 4) return 'not four options'
  if (q.options.some((o) => typeof o !== 'string' || !o.trim())) return 'blank option'
  if (!Number.isInteger(q.correct) || q.correct < 0 || q.correct > 3) return 'bad correct index'
  if (typeof q.explanation !== 'string' || q.explanation.trim().length < 20) return 'no explanation'

  const lower = q.options.map((o) => o.trim().toLowerCase())
  if (new Set(lower).size !== 4) return 'duplicate options'
  if (lower.some((o) => /\b(all|none)\b.*\babove\b/.test(o))) return 'all/none of the above'

  // An option several times the length of its rivals is the answer, and a
  // child who has noticed that is no longer reading.
  const lengths = lower.map((o) => o.length)
  const longest = Math.max(...lengths)
  const others = lengths.filter((l) => l !== longest)
  if (others.length && longest > 2.5 * Math.max(...others)) return 'one option much longer'

  const stem = questionStem(q.question)
  if (seenStems && seenStems.has(stem)) return 'asked before'
  return null
}

/**
 * Whether a finished paper may be set.
 *
 * Returns a list of reasons, empty when it is fit. A list rather than the
 * first fault, because a paper is regenerated wholesale and it is worth
 * knowing everything wrong with the attempt.
 *
 * @param {object} paper
 * @param {{bandIsAdvisory?: boolean}} [opts] with bandIsAdvisory the reading
 *   level is measured and reported but never refused.
 *
 *   That option exists for passages a teacher chose. Flesch-Kincaid counts
 *   syllables and sentence length and nothing else, which is why it passed
 *   Whitman's free verse and Thoreau as Year 6 "essays": it cannot see that
 *   a text is incomprehensible to a child, only that its sentences are
 *   short. A generator has nothing better to go on, so for a generated
 *   passage the formula is the gate. A teacher who has read the passage is
 *   strictly better evidence than the formula, so for theirs it is a note.
 */
function passageStructurallyOk(paper, opts) {
  if (!paper || typeof paper !== 'object') return ['not an object']
  const faults = []
  if (!GENRES.includes(paper.genre)) faults.push(`unknown genre ${paper.genre}`)
  if (!BANDS[paper.band]) faults.push(`unknown band ${paper.band}`)
  if (typeof paper.title !== 'string' || !paper.title.trim()) faults.push('no title')
  if (typeof paper.text !== 'string' || !paper.text.trim()) faults.push('no passage')

  // Attribution is not decoration: every passage says where it came from,
  // and the credit line is printed under the text a student reads.
  if (typeof paper.attribution !== 'string' || !paper.attribution.trim()) faults.push('no attribution')
  if (!LICENCES.includes(paper.licence)) {
    faults.push(`unknown licence ${paper.licence}`)
  }
  // A link is asked for where there is one to give. 'original' is ours and
  // 'copyright-study' may be a textbook page or a PDF, neither of which has a
  // URL - so for those the credit line alone has to carry the provenance.
  if (!LICENCE_NEEDS_NO_URL.includes(paper.licence)
    && !String(paper.sourceUrl || '').startsWith('http')) {
    faults.push('copied text with no source link')
  }

  if (!(opts && opts.bandIsAdvisory) && BANDS[paper.band] && typeof paper.text === 'string') {
    const misfit = passageFitsBand(paper.text, paper.band)
    if (misfit) faults.push(misfit)
  }
  return faults
}

function paperStructurallyOk(paper, opts) {
  if (!paper || typeof paper !== 'object') return ['not an object']
  // The passage and its provenance, which are judged the same whether the
  // questions came back or not - and are the only part worth checking before
  // paying for a round of questions.
  const faults = passageStructurallyOk(paper, opts)

  const qs = Array.isArray(paper.questions) ? paper.questions : []
  if (qs.length !== 6) faults.push(`${qs.length} questions, want 6`)
  const seen = new Set()
  qs.forEach((q, i) => {
    const bad = questionStructurallyOk(q, seen)
    if (bad) faults.push(`q${i + 1}: ${bad}`)
    else seen.add(questionStem(q.question))
  })
  // Named as the group rather than the type, because "no language question"
  // is a thing a teacher can act on and "no vocabulary question" sent one
  // looking for a word when a question about what the writer is doing would
  // have done just as well.
  for (const group of missingGroups(qs)) faults.push(`no ${group} question`)
  return faults
}

/**
 * The same question with the right answer moved to `target`.
 *
 * A rotation rather than a shuffle, so options written as a sequence - four
 * dates, four quantities - stay in the order they were written in.
 *
 * Every question is rotated to a position taken in turn as it is written.
 * Without that the bank drifts into whatever position the model favours: the
 * first hand-written trivia bank had the answer second in 44 of 60, where
 * pressing the second button every time scored 73%.
 */
function rotateAnswerTo(q, target) {
  const options = q.options.map((o) => String(o).trim())
  const shift = ((target - q.correct) % 4 + 4) % 4
  if (shift === 0) return { options, correct: q.correct }
  const moved = new Array(4)
  for (let i = 0; i < 4; i++) moved[(i + shift) % 4] = options[i]
  return { options: moved, correct: target }
}

/**
 * What makes two papers the same source.
 *
 * A book may be drawn from many times, so the chapter is part of the key; a
 * news story may not, so for news the headline is the key and a second report
 * of the same event collides with the first.
 *
 * The band is part of it too, and that is a decision rather than a detail.
 * The same event written for Year 6 and for Year 9 is two papers, not one
 * repeated - one school reading one story at two levels is the better outcome,
 * and it is what the night naturally produces when both slots search at the
 * same time. Without the band in the key the two collide and the second is
 * thrown away, leaving one level with no news.
 */
function sourceKey(paper) {
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
  const band = paper.band || 'any'
  if (paper.genre === 'fiction') {
    return `fiction:${band}:${norm(paper.workTitle || paper.title)}:${norm(paper.chapter)}`
  }
  return `${paper.genre}:${band}:${norm(paper.title)}`
}

/**
 * The six questions out of the plain text a teacher typed.
 *
 * Why a format at all. A teacher who has written their own paper should not
 * have to retype it into six separate web forms, and should certainly not
 * have to write JSON. So this takes one textarea and parses it, which means
 * the format has to be forgiving about the things people do without thinking
 * - numbering their questions, lettering their options, capitalising a type -
 * and strict about the one thing that cannot be guessed, which is which
 * option is the right answer.
 *
 * The shape, one blank line between questions:
 *
 *   [gist] Which sentence best describes what the passage is about?
 *   - A wrong one
 *   * The right one, marked with a star
 *   - Another wrong one
 *   - And a fourth
 *   why: What a student is shown after they have answered.
 *
 * The type is required rather than filled in from the plan by position.
 * Position would be a guess, and the guess would be wrong in exactly the case
 * that matters: six detail questions typed in a hurry would come out labelled
 * gist, detail, detail, inference, vocabulary, purpose, and those labels are
 * what the question statistics are later counted by. A label that lies is
 * worse than a field that has to be filled in, and the screen offers a
 * template with the six types already written out.
 *
 * Nothing here judges a question - that is questionStructurallyOk's job, and
 * it runs on what comes out of this. This reports only what it could not
 * read, with the question's number, so a fault can be found in the textarea.
 *
 * @param {string} text
 * @returns {{questions: Array<object>, faults: string[]}}
 */
function parseQuestions(text) {
  const blocks = String(text || '')
    .replace(/\r\n?/g, '\n')
    .split(/\n\s*\n/)
    .map((b) => b.trim())
    .filter(Boolean)

  const questions = []
  const faults = []

  blocks.forEach((block, i) => {
    const at = `question ${i + 1}`
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean)

    const head = lines.shift() || ''
    const typed = /^\[\s*([a-zA-Z]+)\s*\]\s*(.*)$/.exec(head)
    if (!typed) {
      faults.push(`${at}: the first line has to start with a type in square brackets, `
        + `like [${QUESTION_PLAN[0]}]`)
      return
    }
    const type = typed[1].toLowerCase()
    // A number typed out of habit in front of the question. Dropped rather
    // than refused: it carries no information the order of the blocks does
    // not already carry.
    const question = typed[2].replace(/^\s*\d+\s*[.)]\s*/, '').trim()

    const options = []
    let correct = -1
    let explanation = ''

    for (const line of lines) {
      const why = /^why\s*[:.-]\s*(.*)$/i.exec(line)
      if (why) {
        // Joined rather than overwritten, so an explanation typed across two
        // lines keeps its second half instead of losing it silently.
        explanation = explanation ? `${explanation} ${why[1].trim()}` : why[1].trim()
        continue
      }
      const opt = /^([*-])\s*(.*)$/.exec(line)
      if (!opt) {
        faults.push(`${at}: could not read "${line.slice(0, 40)}" - an option starts with `
          + '- or *, and the explanation starts with why:')
        continue
      }
      // "A)" or "a." in front of the option, which is how a multiple choice
      // question is written on paper.
      const body = opt[2].replace(/^[A-Da-d]\s*[.)]\s*/, '').trim()
      if (opt[1] === '*') {
        if (correct >= 0) faults.push(`${at}: two options are marked with *`)
        else correct = options.length
      }
      options.push(body)
    }

    if (correct < 0) faults.push(`${at}: no option is marked with * as the right answer`)
    questions.push({ type, question, options, correct, explanation })
  })

  if (!questions.length && !faults.length) faults.push('no questions were given')
  return { questions, faults }
}

module.exports = {
  stripHtml,
  words,
  sentences,
  syllablesIn,
  fkGrade,
  wordCount,
  readingMinutes,
  BANDS,
  GENRES,
  GENERATED_GENRES,
  isGenerated,
  timesSetOf,
  nextInCycle,
  LICENCES,
  LICENCE_NEEDS_NO_URL,
  QUESTION_TYPES,
  QUESTION_GROUPS,
  QUESTION_PLAN,
  questionPlan,
  REQUIRED_GROUPS,
  REQUIRED_TYPES,
  groupOf,
  missingGroups,
  bandFromYearGroup,
  passageFitsBand,
  questionStem,
  questionStructurallyOk,
  passageStructurallyOk,
  paperStructurallyOk,
  rotateAnswerTo,
  parseQuestions,
  sourceKey,
}
