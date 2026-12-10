import {
  saveLibraryBookDoc, loadLibraryBooks, loadBookChapter, deleteLibraryBookDoc,
} from './firebase.js'
import { countWords, paginate, chapterMinutes } from './bookReader.js'

/**
 * The library's books: the shelf, not the reading of it.
 *
 * A book is a record of what it is plus a document per chapter, in
 * libraryBooks - not in the shared content document, which every child loads
 * whole and which is already over Firestore's index ceiling. What a child has
 * read is in their own record, in data/store.js. All the judgement about
 * cutting a book up and pacing it is in data/bookReader.js, which is pure.
 *
 * This file is the seam between those three and Firestore, and nothing else.
 */

/** The Sydney date, because a chapter is set for a local day. */
export function todayKey() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Australia/Sydney', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date())
}

/**
 * Every book on the shelf.
 *
 * Not cached. The shelf is one small document per book and it is read when a
 * child opens the Library, which is a handful of times a day - a cache here
 * would buy nothing and would mean a book a teacher has just taken down
 * staying on the shelf until a reload.
 */
export function getBooks() {
  return loadLibraryBooks()
}

/** One chapter's paragraphs, laid out in pages ready to read. */
export async function getChapterPages(bookId, n) {
  const chapter = await loadBookChapter(bookId, n)
  if (!chapter) return null
  const pages = paginate(chapter.paragraphs || [])
  return {
    n: Number(chapter.n) || Number(n),
    title: chapter.title || `Chapter ${n}`,
    pages,
    words: (chapter.paragraphs || []).reduce((t, p) => t + countWords(p), 0),
    minutes: chapterMinutes(pages),
  }
}

/**
 * Puts a book on the shelf.
 *
 * The chapters' text is written to its own documents; what stays on the
 * record is an index of them - the title, the length and the page count of
 * each. That index is what the shelf and the week strip read, so neither of
 * them has to fetch a single word of the book to know what it is made of.
 *
 * @param {object} meta title, author, yearBand, startDate, cover, addedBy
 * @param {Array<{n: number, title: string, paragraphs: string[]}>} chapters
 * @returns {Promise<string|null>} the book's id
 */
export function saveBook(meta, chapters) {
  const list = (Array.isArray(chapters) ? chapters : [])
    .filter((c) => c && Array.isArray(c.paragraphs))
    .map((c, i) => ({ ...c, n: i + 1 }))

  const index = list.map((c) => {
    const pages = paginate(c.paragraphs)
    return {
      n: c.n,
      title: String(c.title || `Chapter ${c.n}`).slice(0, 160),
      words: c.paragraphs.reduce((t, p) => t + countWords(p), 0),
      pages: pages.length,
      minutes: chapterMinutes(pages),
    }
  })

  const book = {
    schemaVersion: 1,
    id: String(meta?.id || `book-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`),
    title: String(meta?.title || 'Untitled').trim().slice(0, 200),
    author: String(meta?.author || '').trim().slice(0, 160),
    yearBand: ['all', 'lower', 'upper'].includes(meta?.yearBand) ? meta.yearBand : 'all',
    startDate: String(meta?.startDate || todayKey()).slice(0, 10),
    // A data URL, a few tens of kilobytes. Kept on the record rather than in
    // Storage because the shelf shows every cover at once: in Storage that is
    // a signed-URL fetch per book before anything can be drawn, and the
    // covers are small enough that the record can simply carry them.
    cover: String(meta?.cover || '').slice(0, 400000),
    active: meta?.active !== false,
    chapterCount: index.length,
    chapters: index,
    words: index.reduce((t, c) => t + c.words, 0),
    addedAt: new Date().toISOString(),
    addedBy: String(meta?.addedBy || '').slice(0, 80),
  }

  return saveLibraryBookDoc(book, list)
}

/**
 * Changes a book's details without touching its chapters.
 *
 * Which is the common edit by a long way: the start date was wrong, or the
 * band was. Rewriting forty chapter documents to move a date is forty writes
 * for nothing, and a dropped connection halfway through it would leave the
 * book in pieces.
 */
export async function updateBook(book, changes) {
  if (!book?.id) return null
  const next = { ...book, ...changes, id: book.id }
  return saveLibraryBookDoc(next, [])
}

/** Takes a book off the shelf for good, chapters and all. */
export function removeBook(bookId) {
  return deleteLibraryBookDoc(bookId)
}
