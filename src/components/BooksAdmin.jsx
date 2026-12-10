import { useEffect, useMemo, useRef, useState } from 'react'
import { readBookPdf, renderCover, coverFromImage } from '../utils/bookPdf.js'
import { splitIntoChapters, paginate, chapterMinutes, chapterDueOn, countWords } from '../data/bookReader.js'
import { getBooks, saveBook, updateBook, removeBook, todayKey } from '../data/books.js'
import { YEAR_BANDS } from '../data/library.js'

/**
 * Putting a book on the shelf.
 *
 * A PDF in, a book out, with a chapter set for each day from a start date.
 * The whole of it happens in this browser - see utils/bookPdf.js for why
 * there is no upload and no server side to this.
 *
 * THE STEP THAT MATTERS IS THE REVIEW
 *
 * Chapter detection reads somebody else's typesetting through a parser and
 * cannot be right on every book. It gets most of them, it is confidently
 * wrong on some, and the way it is wrong is quiet: a chapter cut in half is
 * a child reading half a chapter and being told they are finished. So
 * nothing is saved until a teacher has looked at the split, and the screen
 * is built around that look rather than around the upload - the word count
 * of every chapter is on show, because a 300-word chapter in a list of
 * 3,000-word ones is the shape a bad cut makes.
 *
 * @param {object} props
 * @param {() => void} [props.onChanged]
 * @param {string} [props.teacherName] recorded against the book
 */
function BooksAdmin({ onChanged, teacherName = '' }) {
  const [shelf, setShelf] = useState(null)
  const [busy, setBusy] = useState('')
  const [note, setNote] = useState('')

  // The proposal, before it is saved.
  const [draft, setDraft] = useState(null)
  const [title, setTitle] = useState('')
  const [author, setAuthor] = useState('')
  const [band, setBand] = useState('all')
  const [startDate, setStartDate] = useState(todayKey())
  const [cover, setCover] = useState('')
  const [coverPage, setCoverPage] = useState(1)
  const [peek, setPeek] = useState(null)
  const fileRef = useRef(null)
  const pdfRef = useRef(null)      // the File, kept to re-render the cover

  const refresh = () => { getBooks().then(setShelf); onChanged?.() }
  useEffect(() => { refresh() }, [])    // eslint-disable-line react-hooks/exhaustive-deps

  async function onPick(e) {
    const file = e.target.files?.[0]
    if (!file) return
    if (!/\.pdf$/i.test(file.name)) { setNote('That is not a PDF.'); return }
    setNote(''); setDraft(null); setCover('')
    pdfRef.current = file
    try {
      setBusy('Opening the book…')
      const { pages, title: metaTitle } = await readBookPdf(file, (msg) => setBusy(msg))
      setBusy('Finding the chapters…')
      const cut = splitIntoChapters(pages)
      if (!cut.chapters.length) {
        setBusy('')
        setNote('No text came out of that PDF at all. If it is a scan of a book rather '
          + 'than a digital copy, the pages are pictures and there are no words to read.')
        return
      }
      setDraft(cut)
      setTitle(metaTitle || file.name.replace(/\.pdf$/i, '').replace(/[_-]+/g, ' ').trim())
      setBusy('Making a cover…')
      setCover(await renderCover(file, 1))
      setCoverPage(1)
      setBusy('')
    } catch (err) {
      setBusy('')
      setNote(`That PDF would not read: ${err?.message || err}`)
    }
  }

  async function recover(pageNum) {
    if (!pdfRef.current) return
    setCoverPage(pageNum)
    setBusy('Making a cover…')
    setCover(await renderCover(pdfRef.current, pageNum))
    setBusy('')
  }

  async function onCoverImage(e) {
    const file = e.target.files?.[0]
    if (!file) return
    setBusy('Shrinking the cover…')
    setCover(await coverFromImage(file))
    setBusy('')
  }

  // --- editing the proposal ------------------------------------------------

  const edit = (fn) => setDraft((d) => {
    if (!d) return d
    const chapters = d.chapters.map((c) => ({ ...c }))
    fn(chapters)
    return { ...d, chapters: chapters.map((c, i) => ({ ...c, n: i + 1 })) }
  })

  const rename = (i, value) => edit((cs) => { cs[i].title = value })

  // Merging into the one above is the fix for the common failure: a heading
  // found in the middle of a chapter, or a part divider read as a chapter of
  // its own. Merging rather than deleting means the text is kept.
  const mergeUp = (i) => edit((cs) => {
    if (i < 1) return
    cs[i - 1].paragraphs = [...cs[i - 1].paragraphs, ...cs[i].paragraphs]
    cs[i - 1].words = cs[i - 1].paragraphs.reduce((t, p) => t + countWords(p), 0)
    cs.splice(i, 1)
  })

  const drop = (i) => edit((cs) => { cs.splice(i, 1) })

  const stats = useMemo(() => {
    const cs = draft?.chapters || []
    const words = cs.reduce((t, c) => t + c.words, 0)
    const lengths = cs.map((c) => c.words).sort((a, b) => a - b)
    const median = lengths.length ? lengths[Math.floor(lengths.length / 2)] : 0
    return {
      count: cs.length,
      words,
      median,
      // A chapter under a third of the median length is the shape a bad cut
      // makes. Flagged rather than fixed: some books really do have a
      // two-page chapter, and only a person can tell which this is.
      odd: cs.filter((c) => median > 0 && c.words < median / 3).length,
    }
  }, [draft])

  async function publish() {
    if (!draft?.chapters.length) return
    if (!title.trim()) { setNote('Give the book a title.'); return }
    setBusy('Saving the book…')
    const id = await saveBook({
      title, author, yearBand: band, startDate, cover, addedBy: teacherName,
    }, draft.chapters)
    setBusy('')
    if (!id) { setNote('It would not save. Nothing was written.'); return }
    setNote(`Saved. ${draft.chapters.length} chapters, a chapter a day from ${startDate}.`)
    setDraft(null); setCover(''); setTitle(''); setAuthor('')
    if (fileRef.current) fileRef.current.value = ''
    pdfRef.current = null
    refresh()
  }

  const bandLabel = (id) => YEAR_BANDS.find((b) => b.id === id)?.label || id

  return (
    <div className="ba">
      {/* ---------------- upload ---------------- */}
      <div className="td2-group">
        <div className="td2-group-title">Add a book from a PDF</div>
        <p className="td2-muted td2-small ba-blurb">
          The book is read, cut into chapters and shown to you before anything is saved.
          It all happens in this tab, so a long book takes a minute and nothing is
          uploaded until you say the split is right. A scan of a book will not work &mdash;
          the pages have to be text, not pictures.
        </p>
        <input
          ref={fileRef}
          className="td2-input"
          type="file"
          accept="application/pdf,.pdf"
          onChange={onPick}
          disabled={!!busy}
        />
        {busy && <p className="ba-busy">{busy}</p>}
        {note && <p className="td2-muted td2-small ba-note">{note}</p>}
      </div>

      {/* ---------------- the proposal ---------------- */}
      {draft && (
        <div className="td2-group">
          <div className="td2-group-title">
            Check the split &mdash; {stats.count} chapters, {stats.words.toLocaleString()} words
          </div>

          {draft.guessed && (
            <p className="ba-warn">
              <b>No chapter headings were found in this book.</b> It has been cut into
              even parts instead, which is readable but is not where the chapters are.
              Worth checking whether the PDF has a text layer at all, or whether this
              book sets its chapter openings as a picture.
            </p>
          )}
          {draft.frontMatterWords > 200 && (
            <p className="td2-muted td2-small">
              {draft.frontMatterWords.toLocaleString()} words before the first chapter were
              left out &mdash; the title page, the copyright notice and the contents.
            </p>
          )}
          {stats.odd > 0 && (
            <p className="ba-warn">
              {stats.odd === 1 ? 'One chapter is' : `${stats.odd} chapters are`} far shorter
              than the rest. That is usually a heading found in the middle of a chapter, or a
              &ldquo;Part Two&rdquo; page read as a chapter. <b>Merge up</b> joins one to the
              chapter above it.
            </p>
          )}

          <div className="ba-chapters">
            {draft.chapters.map((c, i) => {
              const pages = paginate(c.paragraphs)
              return (
                <div key={i} className={`ba-ch${stats.median && c.words < stats.median / 3 ? ' is-odd' : ''}`}>
                  <span className="ba-ch-n">{c.n}</span>
                  <input
                    className="td2-input ba-ch-title"
                    value={c.title}
                    onChange={(e) => rename(i, e.target.value)}
                  />
                  <span className="ba-ch-meta">
                    {c.words.toLocaleString()} words &middot; {pages.length} pages &middot;{' '}
                    {chapterMinutes(pages)} min
                    {startDate ? ` · ${chapterDueOn({ startDate, chapterCount: stats.count }, c.n)}` : ''}
                  </span>
                  <button className="td2-btn-ghost td2-btn-sm" onClick={() => setPeek(peek === i ? null : i)}>
                    {peek === i ? 'Hide' : 'Peek'}
                  </button>
                  <button
                    className="td2-btn-ghost td2-btn-sm"
                    onClick={() => mergeUp(i)}
                    disabled={i === 0}
                    title="Join this chapter onto the one above"
                  >Merge up</button>
                  <button className="td2-btn-ghost td2-btn-sm" onClick={() => drop(i)}>Drop</button>
                  {peek === i && (
                    <div className="ba-peek">
                      {(pages[0]?.paragraphs || []).slice(0, 3).map((p, k) => <p key={k}>{p}</p>)}
                      <p className="td2-muted td2-small">
                        &hellip;and {Math.max(0, pages.length - 1)} more pages, ending:{' '}
                        <i>{(pages[pages.length - 1]?.paragraphs.slice(-1)[0] || '').slice(-140)}</i>
                      </p>
                    </div>
                  )}
                </div>
              )
            })}
          </div>

          {/* ---------------- the details ---------------- */}
          <div className="ba-details">
            <div className="ba-cover-pick">
              {cover
                ? <img className="ba-cover" src={cover} alt="cover" />
                : <div className="ba-cover ba-cover-none">no cover</div>}
              <div className="ba-cover-ctl">
                <label className="ra-field">
                  <span>Cover from page</span>
                  <input
                    className="td2-input ra-mins"
                    type="number"
                    min="1"
                    value={coverPage}
                    onChange={(e) => recover(Math.max(1, Number(e.target.value) || 1))}
                  />
                </label>
                <label className="ba-upload">
                  <span>or upload an image</span>
                  <input type="file" accept="image/*" onChange={onCoverImage} />
                </label>
              </div>
            </div>

            <div className="lib-admin-form">
              <input
                className="td2-input"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Title"
              />
              <input
                className="td2-input"
                value={author}
                onChange={(e) => setAuthor(e.target.value)}
                placeholder="Author"
              />
              <select className="td2-select" value={band} onChange={(e) => setBand(e.target.value)}>
                {YEAR_BANDS.map((b) => <option key={b.id} value={b.id}>{b.label}</option>)}
              </select>
              <label className="ra-field">
                <span>Chapter 1 on</span>
                <input
                  className="td2-input"
                  type="date"
                  value={startDate}
                  onChange={(e) => setStartDate(e.target.value)}
                />
              </label>
              <p className="td2-muted td2-small">
                A chapter a day from then, so this book runs to{' '}
                <b>{chapterDueOn({ startDate, chapterCount: stats.count }, stats.count) || '—'}</b>.
                Children who miss a day are handed that chapter afterwards rather than
                skipped past it.
              </p>
              <button className="td2-btn" onClick={publish} disabled={!!busy}>
                Put it on the shelf
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ---------------- what is on the shelf ---------------- */}
      <div className="td2-group">
        <div className="td2-group-title">On the shelf ({shelf?.length ?? '…'})</div>
        {shelf === null ? <p className="td2-empty">Fetching&hellip;</p>
          : !shelf.length ? <p className="td2-empty">No books yet.</p>
            : shelf.map((b) => (
              <div key={b.id} className="ba-shelf-row">
                {b.cover
                  ? <img className="ba-shelf-cover" src={b.cover} alt="" />
                  : <span className="ba-shelf-cover ba-cover-none" />}
                <span className="td2-grow">
                  <b>{b.title}</b>
                  {b.author ? <span className="td2-muted"> &mdash; {b.author}</span> : null}
                  <span className="td2-muted td2-small ba-shelf-meta">
                    {b.chapterCount} chapters &middot; {bandLabel(b.yearBand)} &middot;{' '}
                    {b.startDate} to {chapterDueOn(b, b.chapterCount)}
                    {b.active === false ? ' · taken down' : ''}
                  </span>
                </span>
                <label className="ra-field">
                  <span>Starts</span>
                  <input
                    className="td2-input"
                    type="date"
                    value={b.startDate || ''}
                    onChange={async (e) => {
                      await updateBook(b, { startDate: e.target.value })
                      refresh()
                    }}
                  />
                </label>
                <button
                  className="td2-btn-ghost td2-btn-sm"
                  onClick={async () => { await updateBook(b, { active: b.active === false }); refresh() }}
                >{b.active === false ? 'Put back' : 'Take down'}</button>
                <button
                  className="td2-btn-ghost td2-btn-sm"
                  onClick={async () => {
                    // No confirm dialog of its own: this screen has no
                    // requestConfirm of the dashboard's, and a book is a lot
                    // of work to lose to a misclick.
                    if (!window.confirm(`Delete "${b.title}" and all ${b.chapterCount} chapters? `
                      + 'This cannot be undone. "Take down" hides it instead and keeps the text.')) return
                    await removeBook(b.id)
                    refresh()
                  }}
                >Delete</button>
              </div>
            ))}
      </div>
    </div>
  )
}

export default BooksAdmin
