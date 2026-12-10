/**
 * Books in the library: cutting one up, laying it out, and pacing the reading.
 *
 * Pure. No Firestore, no DOM, no clock of its own - every decision this
 * feature makes about a book is made here and checked in
 * scripts/test-books.mjs. A PDF is somebody else's typesetting read back by a
 * parser, so the guesses in this file are wrong on some books no matter how
 * careful they are; being pure is what lets them be argued about with a test
 * instead of by uploading a novel and squinting.
 *
 * THE DESIGN DECISION WORTH KNOWING
 *
 * Pages are cut by word count, not by measuring the rendered text.
 *
 * Measuring would give a page that exactly fills whatever screen it is on,
 * which is what a real e-reader does. It would also mean the page count, and
 * therefore how long a chapter takes to be allowed through, changed with the
 * window size, the font size and the device - so a child could get the tick
 * faster by turning their phone sideways, and the same chapter would be
 * fifteen pages on a laptop and thirty on a phone. The gate is the feature;
 * a gate that can be resized is not one.
 *
 * So a page is a fixed number of words everywhere, and on a small screen a
 * page may scroll a little. That is the cost, and it is the right way round.
 */

/** Words on a page. About a paperback page, and about a phone screen. */
export const WORDS_PER_PAGE = 230

/**
 * The fastest we will believe anybody is reading, in words a minute.
 *
 * This is a ceiling on speed, not a target. A strong 12-year-old reads
 * somewhere around 200-250 wpm and a quick adult perhaps 400, so a page
 * released at 400 wpm is never the thing holding up a child who is actually
 * reading - it only catches the one flicking to the end.
 */
export const MAX_WPM = 400

/** The least and most time any single page is held, whatever its length. */
export const MIN_PAGE_SECONDS = 8
export const MAX_PAGE_SECONDS = 90

/** What finishing a day's chapter pays. */
export const CHAPTER_TOKENS = 5

/** Chapters per day. One. Named so the arithmetic below reads. */
export const CHAPTERS_PER_DAY = 1

/** A week of chapters, which is what the Library's own strip counts to. */
export const BOOK_WEEK_TARGET = 7

// ---------------------------------------------------------------------------
// Reading a PDF's text back as lines
// ---------------------------------------------------------------------------

/**
 * Rebuilds lines from pdf.js text items.
 *
 * The existing booklet importer joins every item on a page with a space, which
 * is right for feeding a model and useless here: chapter headings are found by
 * looking at how a line sits on its own, and that join throws away every line
 * break on the page. So the items are grouped by their baseline instead.
 *
 * @param {Array<{str: string, transform?: number[]}>} items pdf.js text items
 * @param {number} [tolerance] how far apart two baselines can be and still be
 *   one line, in PDF units - superscripts and kerned runs wobble a little
 * @returns {string[]} the page's lines, top to bottom, trimmed
 */
export function linesFromItems(items, tolerance = 2.5) {
  const rows = []
  for (const item of Array.isArray(items) ? items : []) {
    const str = String(item?.str ?? '')
    // A wholly blank item carries no text but often carries the line break,
    // which the grouping below gets from the baseline anyway.
    if (!str.trim()) continue
    const y = Number(item?.transform?.[5])
    const x = Number(item?.transform?.[4])
    const row = rows.find((r) => Math.abs(r.y - y) <= tolerance)
    if (row) row.parts.push({ x: Number.isFinite(x) ? x : 0, str })
    else rows.push({ y: Number.isFinite(y) ? y : 0, parts: [{ x: Number.isFinite(x) ? x : 0, str }] })
  }
  // PDF y grows upwards, so the top of the page is the largest y.
  rows.sort((a, b) => b.y - a.y)
  return rows
    .map((r) => r.parts
      .sort((a, b) => a.x - b.x)
      .map((p) => p.str)
      .join('')
      .replace(/\s+/g, ' ')
      .trim())
    .filter(Boolean)
}

// ---------------------------------------------------------------------------
// Finding the chapters
// ---------------------------------------------------------------------------

const NUMBER_WORDS = [
  'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen',
  'eighteen', 'nineteen', 'twenty', 'thirty', 'forty', 'fifty',
]

/** Sections of a book that are chapters without being numbered. */
const NAMED_PARTS = [
  'prologue', 'epilogue', 'foreword', 'afterword', 'preface', 'introduction',
  'interlude', 'coda',
]

const ROMAN = 'ivxlcdm'

/**
 * Whether one line is a chapter heading, and what it says.
 *
 * Deliberately strict about length. A heading is a short line on its own; the
 * sentence "In the next chapter of her life, Mary went to London" is not one,
 * and an earlier version of this that only looked for the word "chapter"
 * sliced a novel into pieces in the middle of paragraphs.
 *
 * @param {string} line
 * @returns {{kind: string, number: number|null, title: string}|null}
 */
export function headingOf(line) {
  const raw = String(line || '').trim()
  // Long enough to be prose. Real headings are short, even with a title on
  // the same line ("CHAPTER THE SECOND - IN WHICH POOH GOES VISITING").
  if (!raw || raw.length > 90) return null
  // A heading does not end in a sentence's punctuation, which is the cheapest
  // way to refuse a line of dialogue that happens to start with a number.
  if (/[.,;:!?]$/.test(raw) && !/^\s*(chapter|part|book)\b/i.test(raw)) return null

  const named = new RegExp(`^(${NAMED_PARTS.join('|')})\\b[\\s.:\\u2013\\u2014-]*(.*)$`, 'i')
  const asNamed = named.exec(raw)
  if (asNamed) {
    return { kind: asNamed[1].toLowerCase(), number: null, title: tidyTitle(asNamed[0]) }
  }

  const words = NUMBER_WORDS.join('|')
  const worded = new RegExp(
    `^(?:chapter|part|book)\\s+(?:the\\s+)?` +
    `(\\d{1,3}|[${ROMAN}]{1,7}|(?:${words})(?:[\\s-](?:${words}))?)` +
    `\\b[\\s.:\\u2013\\u2014-]*(.*)$`, 'i')
  const asWorded = worded.exec(raw)
  if (asWorded) {
    return {
      kind: 'chapter',
      number: readNumber(asWorded[1]),
      title: tidyTitle(raw),
    }
  }

  // A bare number on a line of its own, which is how a great many novels are
  // set. Capped at 3 digits so a page number in a running header, or a year,
  // is not read as a chapter.
  const bare = /^(\d{1,3})$/.exec(raw)
  if (bare) return { kind: 'chapter', number: Number(bare[1]), title: `Chapter ${bare[1]}` }

  // A bare roman numeral on its own line, the same case in older typesetting.
  // "I" alone is excluded: it is far more often the pronoun.
  if (new RegExp(`^[${ROMAN.toUpperCase()}]{1,7}$`).test(raw) && raw !== 'I') {
    const n = romanToNumber(raw.toLowerCase())
    if (n) return { kind: 'chapter', number: n, title: `Chapter ${n}` }
  }

  return null
}

/** "CHAPTER 3 - The Egg" from whatever case and dashes the book used. */
function tidyTitle(raw) {
  const s = String(raw).replace(/\s+/g, ' ').trim().replace(/[\s.:–—-]+$/, '')
  // Set in full capitals, which most are. Title case reads better at the top
  // of a page than a shout does.
  if (s === s.toUpperCase() && /[A-Z]{3}/.test(s)) {
    return s.toLowerCase().replace(/(^|[\s–—-])([a-z])/g, (m, pre, ch) => pre + ch.toUpperCase())
  }
  return s
}

/** A chapter number from "7", "vii" or "seven". */
export function readNumber(token) {
  const s = String(token || '').trim().toLowerCase()
  if (!s) return null
  if (/^\d+$/.test(s)) return Number(s)
  const asRoman = new RegExp(`^[${ROMAN}]+$`).test(s) ? romanToNumber(s) : null
  // "mix" and "dill" are roman-looking; a word that is also a number word wins.
  const words = s.split(/[\s-]+/)
  const asWords = words.reduce((sum, w) => {
    const i = NUMBER_WORDS.indexOf(w)
    if (i < 0) return sum === null ? null : sum
    return (sum || 0) + (i < 20 ? i + 1 : (i - 19) * 10 + 10)
  }, 0)
  if (words.every((w) => NUMBER_WORDS.includes(w)) && asWords) return asWords
  return asRoman
}

function romanToNumber(s) {
  const v = { i: 1, v: 5, x: 10, l: 50, c: 100, d: 500, m: 1000 }
  let total = 0
  let prev = 0
  for (const ch of String(s).split('').reverse()) {
    const n = v[ch]
    if (!n) return null
    total += n < prev ? -n : n
    prev = Math.max(prev, n)
  }
  return total > 0 && total < 400 ? total : null
}

/**
 * Cuts a book into chapters.
 *
 * What comes back is a proposal, not a result. It is shown to the teacher to
 * approve, rename or merge before anything is saved, because this cannot be
 * got right on every book and a chapter silently cut in half is a child
 * reading half a chapter and being told they are done.
 *
 * Everything before the first heading is dropped and reported rather than
 * kept: it is the title page, the copyright notice and the contents, and none
 * of those is a day's reading. When no heading is found at all the book is cut
 * into even parts instead, which is wrong but legible, and the teacher can see
 * that is what happened.
 *
 * @param {Array<{pageNum: number, lines: string[]}>} pages
 * @param {object} [opts]
 * @param {number} [opts.partWords] how big an even part is, when guessing
 * @returns {{chapters: Array<{n, title, paragraphs, words, startPage}>,
 *   frontMatterWords: number, guessed: boolean}}
 */
export function splitIntoChapters(pages, opts = {}) {
  const partWords = opts.partWords ?? 2500

  const flat = []
  for (const page of Array.isArray(pages) ? pages : []) {
    for (const line of page?.lines || []) flat.push({ line, page: page.pageNum })
  }

  const chapters = []
  let front = 0
  let current = null

  const wordsIn = (c) => c.paragraphs.reduce((n, p) => n + countWords(p), 0)

  for (const { line, page } of flat) {
    const heading = headingOf(line)

    if (heading) {
      if (!current) {
        current = { title: heading.title, number: heading.number, paragraphs: [], startPage: page }
        continue
      }
      // The same heading again is the book's own running header, reprinted at
      // the top of every page of the chapter. Read as a new chapter it cut
      // the book into one piece per page. Caught by the text rather than by
      // how far back the last heading was, because a long chapter clears any
      // distance you care to set and still carries its header.
      if (heading.title === current.title) continue

      // Nothing written under the last heading yet, so the last heading was a
      // divider page - "PART TWO" with "CHAPTER 9" underneath it - and this
      // is the real chapter. The later heading wins and keeps its own title.
      //
      // This replaced a minimum word count, which was the obvious fix and the
      // wrong one: at 300 words it also swallowed every genuinely short
      // chapter, and children's books are full of four-page chapters. A real
      // five-page novel came back as one guessed part because of it. There is
      // no length a chapter has to be.
      if (!current.paragraphs.length) {
        current.title = heading.title
        current.number = heading.number
        continue
      }

      chapters.push(current)
      current = { title: heading.title, number: heading.number, paragraphs: [], startPage: page }
      continue
    }

    if (!current) { front += countWords(line); continue }
    pushLine(current.paragraphs, line)
  }
  if (current) chapters.push(current)

  // Nothing that looks like a chapter anywhere. Cut it into even parts so the
  // book is at least readable, and say so.
  let guessed = false
  if (chapters.length < 2) {
    guessed = true
    const paragraphs = []
    for (const { line } of flat) pushLine(paragraphs, line)
    chapters.length = 0
    let part = { title: 'Part 1', number: 1, paragraphs: [], startPage: flat[0]?.page || 1 }
    for (const p of paragraphs) {
      part.paragraphs.push(p)
      if (part.paragraphs.reduce((n, q) => n + countWords(q), 0) >= partWords) {
        chapters.push(part)
        part = { title: `Part ${chapters.length + 1}`, number: chapters.length + 1, paragraphs: [] }
      }
    }
    if (part.paragraphs.length) chapters.push(part)
    front = 0
  }

  return {
    chapters: chapters.map((c, i) => ({
      n: i + 1,
      title: c.title || `Chapter ${i + 1}`,
      paragraphs: c.paragraphs,
      words: wordsIn(c),
      startPage: c.startPage || 0,
    })),
    frontMatterWords: front,
    guessed,
  }
}

/**
 * Adds a line to a run of paragraphs, joining it to the last one unless the
 * last one plainly ended.
 *
 * A PDF gives one line per line of type, not one per paragraph, so without
 * this every line of the book would be its own paragraph. A line is treated as
 * continuing the previous one unless that one ended in sentence punctuation
 * and this one starts a new sentence - which is a guess, and the reason a
 * paragraph break occasionally lands a line early. It reads fine either way;
 * the alternative, one paragraph per line, does not.
 */
function pushLine(paragraphs, rawLine) {
  const line = String(rawLine || '').trim()
  if (!line) return
  const last = paragraphs[paragraphs.length - 1]
  if (!last) { paragraphs.push(line); return }
  const ended = /[.!?][")'”’]?$/.test(last)
  const opens = /^[“"'(—-]|^[A-Z]/.test(line)
  if (ended && opens) paragraphs.push(line)
  else paragraphs[paragraphs.length - 1] = `${last} ${line}`
}

/** Words in a string, the way every word count in this app does it. */
export function countWords(text) {
  const s = String(text || '').trim()
  return s ? s.split(/\s+/).length : 0
}

// ---------------------------------------------------------------------------
// Laying a chapter out in pages
// ---------------------------------------------------------------------------

/**
 * Cuts a chapter's paragraphs into pages of about `perPage` words.
 *
 * Paragraphs are kept whole where they fit, because a page that ends mid-
 * paragraph and carries on overleaf is fine in a book and jarring on a screen
 * where the turn is a button press. A paragraph longer than a page on its own
 * is split at sentence ends; one sentence longer than a page is left long,
 * which is better than cutting a sentence in half.
 *
 * @param {string[]} paragraphs
 * @param {number} [perPage]
 * @returns {Array<{paragraphs: string[], words: number}>}
 */
export function paginate(paragraphs, perPage = WORDS_PER_PAGE) {
  const size = Math.max(40, Math.floor(Number(perPage) || WORDS_PER_PAGE))
  const pages = []
  let page = { paragraphs: [], words: 0 }

  const flush = () => {
    if (page.paragraphs.length) pages.push(page)
    page = { paragraphs: [], words: 0 }
  }

  for (const para of Array.isArray(paragraphs) ? paragraphs : []) {
    const text = String(para || '').trim()
    if (!text) continue
    const words = countWords(text)

    // Longer than a whole page on its own. This is tested before anything
    // else on purpose: the obvious shape here is "put it on the page if the
    // page is empty, it has to go somewhere", and that shape means a
    // paragraph is only ever split when it happens to arrive at a part-full
    // page - so a chapter set as one enormous block of text came back as a
    // single page and the gate released it in one dwell.
    if (words > size) {
      flush()
      for (const run of sentenceRuns(text, size)) {
        pages.push({ paragraphs: [run], words: countWords(run) })
      }
      continue
    }

    if (page.words + words > size && page.paragraphs.length) flush()
    page.paragraphs.push(text)
    page.words += words
    if (page.words >= size) flush()
  }
  flush()

  return pages.length ? pages : [{ paragraphs: [], words: 0 }]
}

/** One over-long paragraph, in runs of whole sentences of about `size` words. */
function sentenceRuns(text, size) {
  const sentences = String(text).match(/[^.!?]+(?:[.!?]+[")'”’]*|$)/g) || [text]
  const runs = []
  let run = ''
  for (const s of sentences) {
    const next = run ? `${run} ${s.trim()}` : s.trim()
    if (run && countWords(next) > size) { runs.push(run); run = s.trim() }
    else run = next
  }
  if (run) runs.push(run)
  return runs
}

/**
 * The least time a page is held before the turn unlocks.
 *
 * Why there is a floor and a ceiling: without the floor a three-word page
 * ("'No,' said Robert.") would unlock instantly and give a free turn, and
 * without the ceiling one badly-parsed page carrying a whole chapter would
 * lock a child out for a quarter of an hour with no way forward.
 *
 * @param {number} words on the page
 * @returns {number} whole seconds
 */
export function dwellSecondsFor(words) {
  const n = Math.max(0, Math.floor(Number(words) || 0))
  const at = Math.round((n / MAX_WPM) * 60)
  return Math.min(MAX_PAGE_SECONDS, Math.max(MIN_PAGE_SECONDS, at))
}

/** The whole chapter's floor, which is what the shelf shows as "about N min". */
export function chapterMinutes(pages) {
  const seconds = (Array.isArray(pages) ? pages : [])
    .reduce((n, p) => n + dwellSecondsFor(p?.words), 0)
  return Math.max(1, Math.round(seconds / 60))
}

// ---------------------------------------------------------------------------
// Which chapter is due when
// ---------------------------------------------------------------------------

/** A day key moved by whole days. Calendar days, stepped in UTC. */
export function dayKeyPlus(dayKey, days) {
  const [y, m, d] = String(dayKey || '').split('-').map(Number)
  if (!y || !m || !d) return ''
  const at = new Date(Date.UTC(y, m - 1, d + Math.round(Number(days) || 0)))
  return at.toISOString().slice(0, 10)
}

/** Whole days from one day key to another, which may be negative. */
export function daysBetween(from, to) {
  const a = Date.parse(`${from}T00:00:00Z`)
  const b = Date.parse(`${to}T00:00:00Z`)
  if (Number.isNaN(a) || Number.isNaN(b)) return null
  return Math.round((b - a) / 86400000)
}

/** The day chapter `n` of a book is set for. */
export function chapterDueOn(book, n) {
  const k = Math.floor(Number(n) || 0)
  if (!book?.startDate || k < 1) return ''
  return dayKeyPlus(book.startDate, (k - 1) * CHAPTERS_PER_DAY)
}

/** Which chapter a book sets on a given day, or 0 for none. */
export function chapterDueFor(book, dayKey) {
  const gap = book?.startDate ? daysBetween(book.startDate, dayKey) : null
  if (gap === null || gap < 0) return 0
  const n = Math.floor(gap / CHAPTERS_PER_DAY) + 1
  return n <= Number(book?.chapterCount || 0) ? n : 0
}

/**
 * Whether a book is meant for this reader.
 *
 * The same three bands the reading list uses, and the same rule: a child whose
 * year group we do not know is shown everything rather than nothing.
 */
export function suitsBand(book, yearGroup) {
  const band = book?.yearBand || 'all'
  if (band === 'all') return true
  const year = Number(String(yearGroup || '').replace(/[^0-9]/g, '')) || 0
  if (!year) return true
  return band === 'lower' ? year <= 5 : year >= 6
}

/** Whether a book has anything left to read on or before `dayKey`. */
export function isRunning(book, dayKey) {
  if (!book || book.active === false) return false
  const last = chapterDueOn(book, Number(book.chapterCount || 0))
  return !!book.startDate && !!last && book.startDate <= dayKey
}

/** Whether a book has not started yet, so the shelf can say "from Monday". */
export function isUpcoming(book, dayKey) {
  return !!book && book.active !== false && !!book.startDate && book.startDate > dayKey
}

/**
 * A book's own week: seven days, with the chapter each sets and whether it is
 * read.
 *
 * Monday to Sunday, like the quest's strip, so the two read the same way - but
 * counted and rewarded separately. A chapter is a different kind of work from
 * a comprehension paper and folding them into one number would mean a child
 * who read every chapter and sat no papers looked like they had done nothing.
 *
 * @param {object} book
 * @param {Array<{bookId: string, n: number}>} log the student's book log
 * @param {string[]} days the seven day keys, Monday first
 * @param {string} todayKey
 */
export function bookWeek(book, log, days, todayKey) {
  const read = new Set((Array.isArray(log) ? log : [])
    .filter((e) => e && String(e.bookId) === String(book?.id))
    .map((e) => Number(e.n)))
  const out = (Array.isArray(days) ? days : []).map((key) => {
    const n = chapterDueFor(book, key)
    return {
      key,
      n,
      done: n > 0 && read.has(n),
      future: key > todayKey,
      today: key === todayKey,
    }
  })
  return {
    days: out,
    set: out.filter((d) => d.n > 0).length,
    done: out.filter((d) => d.done).length,
  }
}

/**
 * Every chapter a student owes across every book they are set.
 *
 * Due today or earlier and not read, oldest first. A child who missed Tuesday
 * is handed Tuesday's chapter rather than told they are behind - the same
 * decision the reading challenge made, and the right one: a book read a day
 * late is a book read.
 *
 * @param {object[]} books
 * @param {Array<{bookId: string, n: number}>} log
 * @param {string} todayKey
 * @param {string} [yearGroup]
 * @returns {Array<{book: object, n: number, due: string}>}
 */
export function owedChapters(books, log, todayKey, yearGroup) {
  const read = new Set((Array.isArray(log) ? log : [])
    .map((e) => `${e?.bookId}#${Number(e?.n)}`))
  const out = []
  for (const book of Array.isArray(books) ? books : []) {
    if (!book || book.active === false) continue
    if (!suitsBand(book, yearGroup)) continue
    const latest = chapterDueFor(book, todayKey)
    // chapterDueFor returns 0 once the book has run out, which would hide the
    // chapters still owed from the middle of a finished book. So the ceiling
    // is the chapter count when today is past the end.
    const top = latest > 0
      ? latest
      : (book.startDate && book.startDate <= todayKey ? Number(book.chapterCount || 0) : 0)
    for (let n = 1; n <= top; n++) {
      if (read.has(`${book.id}#${n}`)) continue
      out.push({ book, n, due: chapterDueOn(book, n) })
    }
  }
  return out.sort((a, b) => String(a.due).localeCompare(String(b.due))
    || String(a.book.id).localeCompare(String(b.book.id)))
}

/**
 * How many days in a row, counting back from today, hold a finished chapter.
 *
 * Only the days a chapter was actually set on are walked. A day with nothing
 * set neither counts nor breaks the run, which is what makes a book that
 * starts on a Monday survive the weekend before it.
 */
export function bookStreak(books, log, todayKey) {
  const read = new Set((Array.isArray(log) ? log : [])
    .map((e) => `${e?.bookId}#${Number(e?.n)}`))
  const setOn = new Map()
  for (const book of Array.isArray(books) ? books : []) {
    for (let n = 1; n <= Number(book?.chapterCount || 0); n++) {
      const day = chapterDueOn(book, n)
      if (!day || day > todayKey) continue
      const was = setOn.get(day) || []
      was.push(read.has(`${book.id}#${n}`))
      setOn.set(day, was)
    }
  }
  const days = [...setOn.keys()].sort().reverse()
  let streak = 0
  for (const day of days) {
    const any = setOn.get(day).some(Boolean)
    if (any) streak += 1
    else if (day === todayKey) continue   // today is not over yet
    else break
  }
  return streak
}
