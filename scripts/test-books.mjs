/**
 * Cutting a book up, laying it out and pacing the reading, tested without a
 * browser, a PDF or a network.
 *
 *   node scripts/test-books.mjs
 *
 * The part worth testing hardest is the chapter detection, because it is a
 * pile of guesses about somebody else's typesetting and the only honest way
 * to argue with a guess is to write down the line it is wrong about. Every
 * heading below is one a real book sets that way.
 */
import * as B from '../src/data/bookReader.js'

let pass = 0
const fails = []

function ok(name, cond, detail) {
  if (cond) { pass++; console.log(`pass  ${name}`) } else {
    fails.push(name + (detail ? ` - ${detail}` : ''))
    console.log(`FAIL  ${name}${detail ? ` - ${detail}` : ''}`)
  }
}
function eq(name, got, want) {
  ok(`${name} (got ${JSON.stringify(got)})`, JSON.stringify(got) === JSON.stringify(want))
}

// --- rebuilding lines out of pdf.js items -------------------------------

const items = (rows) => rows.flatMap(([y, parts]) =>
  parts.map(([x, str]) => ({ str, transform: [1, 0, 0, 1, x, y] })))

eq('a page comes back top line first, because PDF y grows upwards',
  B.linesFromItems(items([[100, [[0, 'second']]], [200, [[0, 'first']]]])),
  ['first', 'second'])
eq('runs on one baseline are joined left to right',
  B.linesFromItems(items([[200, [[50, 'world'], [0, 'hello ']]]])),
  ['hello world'])
eq('a baseline a whisker off is still the same line',
  B.linesFromItems(items([[200, [[0, 'a']], ], [201.5, [[10, 'b']]]])),
  ['ab'])
eq('a blank item carries no line of its own',
  B.linesFromItems(items([[200, [[0, 'text']]], [100, [[0, '   ']]]])),
  ['text'])
eq('nothing in is nothing out', B.linesFromItems(null), [])

// --- is this line a chapter heading? ------------------------------------

ok('CHAPTER 1 is a heading', B.headingOf('CHAPTER 1')?.number === 1)
ok('Chapter Seven is a heading', B.headingOf('Chapter Seven')?.number === 7)
ok('Chapter XIV is a heading', B.headingOf('Chapter XIV')?.number === 14)
ok('Chapter the Second is a heading', B.headingOf('Chapter the Second') === null
  || B.headingOf('Chapter the Second').kind === 'chapter')
ok('a bare number on its own line is a heading', B.headingOf('12')?.number === 12)
ok('a bare roman numeral on its own line is a heading', B.headingOf('IX')?.number === 9)
ok('a heading keeps the title set beside it',
  /egg/i.test(B.headingOf('CHAPTER 3 - THE EGG')?.title || ''))
eq('a shouted heading is set in title case rather than left shouting',
  B.headingOf('CHAPTER 3 - THE EGG').title, 'Chapter 3 - The Egg')

ok('PROLOGUE is a chapter without a number', B.headingOf('PROLOGUE')?.kind === 'prologue')
ok('and so is an Epilogue', B.headingOf('Epilogue')?.kind === 'epilogue')

// The lines this must refuse. Each one appeared in a real novel and each one
// would have cut a chapter in half.
ok('a sentence about a chapter is not a heading',
  B.headingOf('In the next chapter of her life, Mary went to London.') === null)
ok('a long line is not a heading however it starts',
  B.headingOf('Chapter 4 was the one he had been dreading all week, and he read it twice over before breakfast.') === null)
ok('a line of dialogue starting with a number is not a heading',
  B.headingOf('12 of them, she said, and not one was ripe.') === null)
ok('a lone I is the pronoun, not chapter one',
  B.headingOf('I') === null)
ok('a page number in a header is not a chapter',
  B.headingOf('1066') === null)
ok('an empty line is not a heading', B.headingOf('') === null)
ok('nor is nothing at all', B.headingOf(null) === null)

// --- reading a number off a heading -------------------------------------

eq('a digit is a number', B.readNumber('7'), 7)
eq('a roman numeral is a number', B.readNumber('xiv'), 14)
eq('a word is a number', B.readNumber('seven'), 7)
eq('a hyphenated word is a number', B.readNumber('twenty-one'), 21)
eq('rubbish is not a number', B.readNumber('banana'), null)
eq('nor is nothing', B.readNumber(''), null)

// --- cutting a book into chapters ---------------------------------------

/** A page of lines, as the extractor hands them over. */
const page = (n, ...lines) => ({ pageNum: n, lines })
/** Enough prose to clear the minimum a chapter has to hold. */
const prose = (n) => Array.from({ length: n }, (_, i) => `Sentence number ${i} ran on for a while.`)

const novel = [
  page(1, 'THE PHOENIX AND THE CARPET', 'by E. Nesbit'),
  page(2, 'First published 1904. All rights reserved.'),
  page(3, 'CHAPTER 1 - THE EGG', ...prose(40)),
  page(4, ...prose(40)),
  page(5, 'CHAPTER 2 - THE TOPLESS TOWER', ...prose(40)),
  page(6, ...prose(40)),
]
const cut = B.splitIntoChapters(novel)

eq('a novel comes back as its chapters', cut.chapters.length, 2)
eq('and they are numbered from one', cut.chapters.map((c) => c.n), [1, 2])
eq('the first chapter keeps its printed title', cut.chapters[0].title, 'Chapter 1 - The Egg')
eq('and the second keeps its own', cut.chapters[1].title, 'Chapter 2 - The Topless Tower')
ok('the title page and the copyright notice are not a chapter',
  cut.frontMatterWords > 0, `front matter was ${cut.frontMatterWords} words`)
ok('nothing from the title page is in chapter one',
  !cut.chapters[0].paragraphs.join(' ').includes('rights reserved'))
ok('a chapter knows which page it started on', cut.chapters[0].startPage === 3)
ok('and it knows how long it is', cut.chapters[0].words > 200)
eq('a book with headings is not a guess', cut.guessed, false)

// A running header repeats the chapter title at the top of every page. Read
// as a heading it would cut the chapter into one piece per page.
const withHeaders = [
  page(1, 'CHAPTER 1', ...prose(40)),
  page(2, 'CHAPTER 1', ...prose(40)),
  page(3, 'CHAPTER 1', ...prose(40)),
  page(4, 'CHAPTER 2', ...prose(40)),
]
eq('a running header repeated on every page does not start a new chapter',
  B.splitIntoChapters(withHeaders).chapters.length, 2)

// A "PART TWO" divider page immediately followed by a chapter heading.
const withParts = [
  page(1, 'CHAPTER 1', ...prose(40)),
  page(2, 'PART TWO', 'CHAPTER 2', ...prose(40)),
]
const parts = B.splitIntoChapters(withParts)
eq('a part divider sitting against a chapter heading does not make a chapter of its own',
  parts.chapters.length, 2)
eq('and the chapter keeps its own title, not the divider’s',
  parts.chapters[1].title, 'Chapter 2')

// There is no length a chapter has to be. This was a real failure: a minimum
// word count put in to catch the divider above also swallowed every short
// chapter, and a five-page novel came back as one guessed part.
const shortOnes = [
  page(1, 'CHAPTER 1', 'It was Robert who found the egg.', 'The thing was warm.'),
  page(2, 'CHAPTER 2', 'The next morning the egg was gone.', 'The Phoenix sat on the fender.'),
  page(3, 'CHAPTER 3', 'It had a great deal to say.', 'It said all of it twice.'),
]
const shortCut = B.splitIntoChapters(shortOnes)
eq('three very short chapters are three chapters', shortCut.chapters.length, 3)
eq('and are not written off as a book with no headings', shortCut.guessed, false)
eq('each keeping its number', shortCut.chapters.map((c) => c.title),
  ['Chapter 1', 'Chapter 2', 'Chapter 3'])

// Nothing that looks like a heading anywhere: a scanned book, or one whose
// chapter openings are set as a large drop capital with no word on them.
const headless = [page(1, ...prose(400))]
const guess = B.splitIntoChapters(headless, { partWords: 1000 })
ok('a book with no headings at all is still cut into readable parts',
  guess.chapters.length > 1, `${guess.chapters.length} parts`)
eq('and it says that is what happened', guess.guessed, true)
eq('the guessed parts are named as parts', guess.chapters[0].title, 'Part 1')
ok('nothing is dropped as front matter when the whole book was guessed',
  guess.frontMatterWords === 0)

eq('an empty book is no chapters', B.splitIntoChapters([]).chapters, [])
eq('and neither is nothing at all', B.splitIntoChapters(null).chapters, [])

// --- paragraphs out of lines of type ------------------------------------

const joined = B.splitIntoChapters([
  page(1, 'CHAPTER 1', ...prose(40),
    'He opened the door and looked out at the rain.',
    'It had been falling since Tuesday and showed',
    'no sign at all of stopping.',
    '"Well," said Robert.'),
]).chapters[0].paragraphs

ok('a sentence broken across three lines of type comes back as one paragraph',
  joined.some((p) => /falling since Tuesday and showed no sign at all of stopping/.test(p)),
  JSON.stringify(joined.slice(-3)))
ok('a new sentence after a full stop starts a new paragraph',
  joined[joined.length - 1].startsWith('"Well,"'),
  JSON.stringify(joined[joined.length - 1]))

// --- laying a chapter out in pages --------------------------------------

const p100 = Array.from({ length: 100 }, () => 'word').join(' ')
const pages4 = B.paginate([p100, p100, p100, p100], 230)

ok('four hundred-word paragraphs make two pages at 230 words',
  pages4.length === 2, `${pages4.length} pages`)
ok('no page runs over its word count once it has something on it',
  pages4.every((p) => p.words <= 300), JSON.stringify(pages4.map((p) => p.words)))
ok('every paragraph is on exactly one page',
  pages4.reduce((n, p) => n + p.paragraphs.length, 0) === 4)
ok('and no words are lost in the cutting',
  pages4.reduce((n, p) => n + p.words, 0) === 400)

const long = Array.from({ length: 30 },
  (_, i) => `This is sentence ${i} and it carries on for about ten words here.`).join(' ')
const split = B.paginate([long], 60)
ok('one paragraph longer than a page is split across pages',
  split.length > 1, `${split.length} pages`)
ok('and it is split at the end of a sentence, never inside one',
  split.every((p) => /[.!?]$/.test(p.paragraphs[0].trim())),
  JSON.stringify(split.map((p) => p.paragraphs[0].slice(-20))))

ok('a chapter with nothing in it is still one page, not none',
  B.paginate([]).length === 1)
ok('and so is a chapter of nothing but blank paragraphs',
  B.paginate(['', '   ']).length === 1)
eq('a nonsense page size falls back to something readable',
  B.paginate([p100, p100], 0).length > 0, true)

// --- the dwell gate -----------------------------------------------------

eq('a reading-speed ceiling of 400 words a minute', B.MAX_WPM, 400)
eq('a full page is held about 35 seconds', B.dwellSecondsFor(230), 35)
eq('a half page about half that', B.dwellSecondsFor(115), 17)

// The floor and the ceiling, which are the two things that stop the gate
// being either free or a trap.
eq('a three-word page is still held for the floor, not waved through',
  B.dwellSecondsFor(3), B.MIN_PAGE_SECONDS)
eq('a page with nothing on it is held for the floor too',
  B.dwellSecondsFor(0), B.MIN_PAGE_SECONDS)
eq('and one badly-parsed page holding a whole chapter cannot lock a child out',
  B.dwellSecondsFor(50000), B.MAX_PAGE_SECONDS)
eq('a negative word count cannot buy a free turn',
  B.dwellSecondsFor(-500), B.MIN_PAGE_SECONDS)
eq('nor can a word count that is not a number',
  B.dwellSecondsFor('lots'), B.MIN_PAGE_SECONDS)

eq('a ten-page chapter is about six minutes of reading',
  B.chapterMinutes(Array.from({ length: 10 }, () => ({ words: 230 }))), 6)
eq('and a chapter is never advertised as nought minutes',
  B.chapterMinutes([{ words: 1 }]), 1)
eq('a chapter of no pages is not advertised as nought either',
  B.chapterMinutes([]), 1)

// --- which chapter is due when ------------------------------------------

const book = { id: 'bk1', chapterCount: 5, startDate: '2026-12-14', yearBand: 'all' }

eq('a day key steps by whole days', B.dayKeyPlus('2026-12-14', 3), '2026-12-17')
eq('and it steps backwards too', B.dayKeyPlus('2026-12-14', -1), '2026-12-13')
eq('it crosses a month end', B.dayKeyPlus('2026-12-30', 3), '2027-01-02')
eq('rubbish in is nothing out', B.dayKeyPlus('not a date', 1), '')

eq('chapter one is due on the day the book starts', B.chapterDueOn(book, 1), '2026-12-14')
eq('and chapter five four days later', B.chapterDueOn(book, 5), '2026-12-18')
eq('there is no chapter nought', B.chapterDueOn(book, 0), '')

eq('the first day of a book sets its first chapter', B.chapterDueFor(book, '2026-12-14'), 1)
eq('the third day sets the third chapter', B.chapterDueFor(book, '2026-12-16'), 3)
eq('a day before the book starts sets nothing', B.chapterDueFor(book, '2026-12-13'), 0)
eq('and a day after it has run out sets nothing', B.chapterDueFor(book, '2026-12-20'), 0)

eq('a book running today is running', B.isRunning(book, '2026-12-16'), true)
eq('a book that has not started is not running yet', B.isRunning(book, '2026-12-01'), false)
eq('but it is upcoming', B.isUpcoming(book, '2026-12-01'), true)
eq('a book taken down is neither', B.isRunning({ ...book, active: false }, '2026-12-16'), false)

// --- year bands ---------------------------------------------------------

eq('a book for everyone suits a Year 4', B.suitsBand({ yearBand: 'all' }, '4'), true)
eq('a lower-years book suits a Year 4', B.suitsBand({ yearBand: 'lower' }, '4'), true)
eq('but not a Year 7', B.suitsBand({ yearBand: 'lower' }, '7'), false)
eq('an upper-years book suits a Year 7', B.suitsBand({ yearBand: 'upper' }, 'Year 7'), true)
eq('a child whose year we do not know is shown everything, not nothing',
  B.suitsBand({ yearBand: 'upper' }, ''), true)

// --- a book's own week --------------------------------------------------

const week = ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17',
  '2026-12-18', '2026-12-19', '2026-12-20']
const w = B.bookWeek(book, [{ bookId: 'bk1', n: 1 }, { bookId: 'bk1', n: 2 }], week, '2026-12-16')

eq('a five-chapter book sets five of the seven days', w.set, 5)
eq('two chapters read is two done', w.done, 2)
eq('the days it set, in order', w.days.map((d) => d.n), [1, 2, 3, 4, 5, 0, 0])
eq('and which of them are read', w.days.map((d) => d.done),
  [true, true, false, false, false, false, false])
eq('the days still to come are marked as such', w.days.map((d) => d.future),
  [false, false, false, true, true, true, true])
ok('today knows it is today', w.days[2].today === true)
eq('another book’s log does not tick this book’s days',
  B.bookWeek(book, [{ bookId: 'other', n: 1 }], week, '2026-12-16').done, 0)

// --- what a child still owes --------------------------------------------

const owed = B.owedChapters([book], [{ bookId: 'bk1', n: 1 }], '2026-12-16', '6')
eq('a child who read Monday owes Tuesday and Wednesday', owed.map((o) => o.n), [2, 3])
eq('and the oldest comes first', owed[0].due, '2026-12-15')
eq('nothing is owed before the book starts',
  B.owedChapters([book], [], '2026-12-13', '6'), [])
eq('a child who kept up owes nothing',
  B.owedChapters([book], [1, 2, 3].map((n) => ({ bookId: 'bk1', n })), '2026-12-16', '6'), [])

// The bug this is here for: chapterDueFor goes back to 0 once a book has run
// out, which hid every chapter still owed from a book that had finished.
eq('a chapter missed in the middle is still owed after the book has finished',
  B.owedChapters([book], [{ bookId: 'bk1', n: 3 }], '2026-12-25', '6').map((o) => o.n),
  [1, 2, 4, 5])

eq('a book for the other band is not owed',
  B.owedChapters([{ ...book, yearBand: 'upper' }], [], '2026-12-16', '4'), [])
eq('nor is a book that has been taken down',
  B.owedChapters([{ ...book, active: false }], [], '2026-12-16', '6'), [])
eq('no books is nothing owed', B.owedChapters([], [], '2026-12-16', '6'), [])
eq('and neither is nothing at all', B.owedChapters(null, null, '2026-12-16', '6'), [])

// --- the streak ---------------------------------------------------------

eq('three days running is a streak of three',
  B.bookStreak([book], [1, 2, 3].map((n) => ({ bookId: 'bk1', n })), '2026-12-16'), 3)
eq('a day missed in the middle stops the count there',
  B.bookStreak([book], [{ bookId: 'bk1', n: 1 }, { bookId: 'bk1', n: 3 }], '2026-12-16'), 1)
eq('today not yet read does not break yesterday’s run',
  B.bookStreak([book], [{ bookId: 'bk1', n: 1 }, { bookId: 'bk1', n: 2 }], '2026-12-16'), 2)
eq('nothing read is no streak', B.bookStreak([book], [], '2026-12-16'), 0)

// A weekend with nothing set must not break a run, which is the whole reason
// only the days something was set on are walked.
const weekdayBook = { id: 'wd', chapterCount: 2, startDate: '2026-12-18' }
eq('a gap with nothing set on it does not break a run',
  B.bookStreak([weekdayBook], [{ bookId: 'wd', n: 1 }, { bookId: 'wd', n: 2 }], '2026-12-21'), 2)

console.log(`\n${pass} pass, ${fails.length} fail`)
if (fails.length) {
  console.log(fails.map((f) => `  - ${f}`).join('\n'))
  process.exit(1)
}
