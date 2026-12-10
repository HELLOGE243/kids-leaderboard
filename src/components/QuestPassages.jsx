import { useEffect, useMemo, useState } from 'react'
import {
  addQuestPassage, loadTeacherQuestBank, pullQuestPaper, scheduleQuestPaper,
} from '../data/firebase.js'

/** The Sydney date, which is the date a quest is set for. */
function todayKey() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Australia/Sydney', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date())
}

const BAND_LABEL = { y6: 'Year 6', y9: 'Year 9' }
const GENRE_LABEL = { news: 'News', essay: 'Essay', fiction: 'Fiction' }

/**
 * Where a passage came from. Recorded on every paper and printed under the
 * text a student reads.
 *
 * 'copyright-study' covers in-copyright material copied for a class: a news
 * article, a textbook page, a chapter. The school's decision, taken
 * knowingly - the quest is read inside the app by enrolled students and is
 * published nowhere. It is its own value rather than being waved through as
 * "I wrote this", so that what the school holds is answerable from the data.
 *
 * The credit line is still asked for in every case, because it is one field
 * and it is what a student sees. A link is asked for only where there is one
 * to give: a textbook page has no URL.
 */
const LICENCES = [
  { value: 'original', label: 'I wrote or rewrote this myself', needsUrl: false },
  { value: 'copyright-study', label: 'Copied for study (stays inside the app)', needsUrl: false },
  { value: 'public-domain', label: 'Public domain', needsUrl: true },
  { value: 'cc-by', label: 'Creative Commons BY', needsUrl: true },
  { value: 'cc-by-sa', label: 'Creative Commons BY-SA', needsUrl: true },
  { value: 'cc-by-nd', label: 'Creative Commons BY-ND', needsUrl: true },
]

/** Roughly what the server will count, for feedback while typing. */
function countWords(text) {
  const m = String(text || '').trim().match(/[A-Za-z0-9'’-]+/g)
  return m ? m.length : 0
}

/**
 * How long a band's passages usually run, so a teacher can aim at it.
 *
 * Shown as a guide and never enforced. The server reports the measured
 * reading level and will say if it looks wrong for the band, but it banks the
 * passage regardless: a teacher who has read it is better evidence than a
 * syllable count, which is the whole reason this screen exists.
 */
const BAND_GUIDE = {
  y6: { words: '400-650 words', level: 'about grade 5-8' },
  y9: { words: '600-900 words', level: 'about grade 8-11' },
}

/**
 * What the questions box is filled with when a teacher asks for a template.
 *
 * The first question is worked through so the format is read rather than
 * explained, and the other five are bare headers in the order the paper asks
 * them - gist, detail, detail, inference, vocabulary, purpose. That order is
 * a Cambridge paper's, and it is the whole reason the quest is a paper rather
 * than a quiz, so a teacher writing one by hand is handed it rather than left
 * to remember it.
 */
const TEMPLATE = [
  '[gist] Which sentence best describes what the whole passage is about?',
  '- A wrong answer',
  '* The right answer, marked with a star',
  '- Another wrong answer',
  '- And a fourth',
  'why: What the student is shown once they have answered.',
  '',
  '[detail] ',
  '- ',
  '* ',
  '- ',
  '- ',
  'why: ',
  '',
  '[detail] ',
  '- ',
  '* ',
  '- ',
  '- ',
  'why: ',
  '',
  '[inference] ',
  '- ',
  '* ',
  '- ',
  '- ',
  'why: ',
  '',
  '[vocabulary] ',
  '- ',
  '* ',
  '- ',
  '- ',
  'why: ',
  '',
  '[purpose] ',
  '- ',
  '* ',
  '- ',
  '- ',
  'why: ',
  '',
].join('\n')

const BLANK = {
  genre: 'news',
  band: 'y6',
  title: '',
  attribution: '',
  licence: 'original',
  sourceUrl: '',
  text: '',
  questionsText: '',
}

/**
 * Passages a teacher writes or chooses, turned into reading papers.
 *
 * Why this exists. The quest has two halves: finding something to read, and
 * writing questions about it. The second half works - the question plan, the
 * rotation and the giveaway gate produce sound, passage-dependent questions.
 * The first half is where every problem lives. In its first fortnight the job
 * produced only twenty-seven distinct papers, never once managed a Year 9 news
 * piece, and handed eleven-year-olds Whitman and Thoreau as "essays" because a
 * readability formula counts syllables and cannot tell that free verse is
 * impenetrable to a child.
 *
 * So this hands the first half to a teacher and keeps the second. A passage
 * added here goes through the identical question code the night runs, and is
 * then used ahead of anything the generator would write - the night spends
 * what this bank holds. Nobody has to be at a desk when it runs.
 *
 * @param {object} props
 * @param {() => void} [props.onChanged]
 * @param {(quizSetId: string) => void} [props.onEditQuiz] opens the ordinary
 *   quiz editor on a banked paper, which is how its questions are reviewed:
 *   there is no second editor written for this screen.
 */
function QuestPassages({ onChanged, onEditQuiz }) {
  const [form, setForm] = useState(BLANK)
  // Which half of the work the teacher is handing over. Not derived from
  // whether the questions box has anything in it: a half-typed set of
  // questions would then silently become an import, and the refusal a
  // teacher got back would be about question 4 when they had asked for six
  // to be written.
  const [mode, setMode] = useState('ai')
  const [busy, setBusy] = useState('')
  const [result, setResult] = useState(null)
  const [bank, setBank] = useState({ loading: true, papers: [] })
  // One date box for the whole table rather than one a row. A teacher sets a
  // day and then places the passages for it, which is the order the work
  // happens in; a date per row would be six pickers to fill the same day in.
  const [day, setDay] = useState(todayKey())
  const [note, setNote] = useState('')

  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }))
  const licence = LICENCES.find((l) => l.value === form.licence) || LICENCES[0]
  const words = useMemo(() => countWords(form.text), [form.text])

  /**
   * Reads the bank again. Shows the spinner on the way, which is right for a
   * press of Reload and wrong on first mount - the state starts loading, and
   * setting it again there is a render for nothing.
   */
  function load() {
    setBank((b) => ({ ...b, loading: true }))
    loadTeacherQuestBank().then((papers) => setBank({ loading: false, papers }))
  }

  useEffect(() => {
    let alive = true
    loadTeacherQuestBank().then((papers) => { if (alive) setBank({ loading: false, papers }) })
    return () => { alive = false }
  }, [])

  const missing = []
  if (!form.title.trim()) missing.push('a title')
  if (!form.attribution.trim()) missing.push('an attribution')
  if (licence.needsUrl && !/^https?:\/\//.test(form.sourceUrl.trim())) missing.push('a link to the source')
  if (words < 120) missing.push('a passage of at least 120 words')
  // Only the presence of something. Whether it parses into six sound
  // questions is the server's answer, and it is reported by question number
  // so a fault can be found in the box.
  if (mode === 'own' && !form.questionsText.trim()) missing.push('your questions')

  async function submit() {
    setBusy('write')
    setResult(null)
    const out = await addQuestPassage({
      genre: form.genre,
      band: form.band,
      title: form.title,
      attribution: form.attribution,
      licence: form.licence,
      sourceUrl: licence.needsUrl ? form.sourceUrl : '',
      text: form.text,
      // Sent only in import mode. The server reads an empty one as 'write
      // them', so sending it always would make the mode toggle a lie.
      questionsText: mode === 'own' ? form.questionsText : '',
    })
    setBusy('')
    setResult(out)
    if (out.banked) {
      // Cleared only on success. A refusal keeps everything typed, because the
      // usual refusal is one field short and retyping a 600-word passage to
      // fix a missing link would be a cruelty.
      setForm({ ...BLANK, genre: form.genre, band: form.band })
      load()
      onChanged?.()
    }
  }

  async function place(paper) {
    setBusy(paper.id)
    setNote('')
    const out = await scheduleQuestPaper(day, paper.id)
    setBusy('')
    setNote(out.scheduled
      ? `“${paper.title}” is set for ${day}.`
        + (out.replaced ? ` It took the place of “${out.replaced}”, which is still in the bank.` : '')
        + ' The night will leave it alone.'
      : `It could not be set: ${out.why}`)
    load()
    onChanged?.()
  }

  async function discard(paper) {
    const sure = window.confirm(
      `Take "${paper.title}" out of the bank?\n\nIt will never be set. This cannot be undone.`)
    if (!sure) return
    setBusy(paper.id)
    const out = await pullQuestPaper('', paper.id)
    setBusy('')
    if (!out.pulled) window.alert(`It could not be taken out: ${out.why}`)
    load()
    onChanged?.()
  }

  const live = bank.papers.filter((p) => !p.pulled)
  const waiting = live.filter((p) => !p.timesSet)

  return (
    <div className="qa-wrap">
      <div className="qp-form">
        {/* Which half of the work the teacher is handing over. Asked first,
            because it changes what the rest of the form needs: a teacher who
            has written their own questions is importing a finished paper, and
            one who has not is buying six questions. */}
        <div className="qp-modes">
          <button
            className={`btn ${mode === 'ai' ? 'btn-primary' : 'btn-outline'}`}
            disabled={!!busy}
            onClick={() => setMode('ai')}
          >
            Write the questions for me
          </button>
          <button
            className={`btn ${mode === 'own' ? 'btn-primary' : 'btn-outline'}`}
            disabled={!!busy}
            onClick={() => setMode('own')}
          >
            I have written the questions
          </button>
          <p className="qp-guide">
            {mode === 'ai'
              ? 'Six questions are written from the passage and each is checked that it cannot be '
                + 'answered without reading it. Takes about half a minute.'
              : 'Your six questions are used exactly as written. Nothing is generated, nothing is '
                + 'judged by the AI, and the answers are shuffled so they do not all sit at A.'}
          </p>
        </div>

        <div className="qp-row">
          <label className="qa-field">
            <span>Kind</span>
            <select className="input" value={form.genre} onChange={set('genre')}>
              {Object.entries(GENRE_LABEL).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          </label>
          <label className="qa-field">
            <span>Level</span>
            <select className="input" value={form.band} onChange={set('band')}>
              {Object.entries(BAND_LABEL).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          </label>
          <p className="qp-guide">
            Usually {BAND_GUIDE[form.band].words}, {BAND_GUIDE[form.band].level}. A guide, not a
            rule &mdash; you have read the passage and the formula has not.
          </p>
          {/* Said here rather than in a help page, because the consequence of
              not knowing it is a morning with no news task. The night used to
              write its own reports and could not: a report has to be true,
              which means reading several live sources and agreeing the facts
              between them, and what came back was a search that failed and an
              honest refusal to invent numbers. So news is ours to bank now,
              and a day nobody has banked one for has an empty news slot. */}
          {form.genre === 'news' && (
            <p className="qp-guide qp-guide-note">
              News is not generated. Every news task comes from here, so a day
              nobody has banked one for goes without &mdash; two a day keeps
              both levels covered.
            </p>
          )}
        </div>

        <label className="qa-field qp-wide">
          <span>Title</span>
          <input
            className="input"
            value={form.title}
            placeholder="What the students see at the top"
            onChange={set('title')}
          />
        </label>

        <div className="qp-row">
          <label className="qa-field qp-wide">
            <span>Where it came from</span>
            <select className="input" value={form.licence} onChange={set('licence')}>
              {LICENCES.map((l) => <option key={l.value} value={l.value}>{l.label}</option>)}
            </select>
          </label>
          {licence.needsUrl && (
            <label className="qa-field qp-wide">
              <span>Link</span>
              <input
                className="input"
                value={form.sourceUrl}
                placeholder="https://"
                onChange={set('sourceUrl')}
              />
            </label>
          )}
        </div>

        <label className="qa-field qp-wide">
          <span>Credit line</span>
          <input
            className="input"
            value={form.attribution}
            placeholder={form.licence === 'original'
              ? 'Written for Avant Academy by …'
              : 'Author, title, publication, year'}
            onChange={set('attribution')}
          />
        </label>
        <p className="qp-guide qp-guide-block">
          Printed under the passage, so the class can see where it came from. For
          copied material name the author and the publication.
        </p>

        <label className="qa-field qp-wide qp-text">
          <span>The passage</span>
          <textarea
            className="input qp-textarea"
            rows={14}
            value={form.text}
            placeholder="Paste or type the passage. Plain paragraphs are fine."
            onChange={set('text')}
          />
        </label>

        {mode === 'own' && (
          <>
            <label className="qa-field qp-wide qp-text">
              <span>The questions</span>
              <textarea
                className="input qp-textarea"
                rows={16}
                value={form.questionsText}
                placeholder="Press Template below if you have not used this box before."
                onChange={set('questionsText')}
              />
            </label>
            <div className="qp-actions">
              <span className="qp-count">
                One blank line between questions. The type goes in square brackets, options start
                with <code>-</code>, the right answer with <code>*</code>, and the explanation with{' '}
                <code>why:</code>. Six questions, including at least one{' '}
                <code>[detail]</code> and one <code>[inference]</code>.
              </span>
              <button
                className="btn btn-outline"
                disabled={!!busy}
                title="Fill the box with a worked example and five headers"
                onClick={() => setForm((f) => ({ ...f, questionsText: TEMPLATE }))}
              >
                Template
              </button>
            </div>
          </>
        )}

        <div className="qp-actions">
          <span className="qp-count">
            {words} word{words === 1 ? '' : 's'}
            {words >= 120 && ` · about ${Math.max(1, Math.round(words / 150))} min to read`}
          </span>
          <button
            className="btn btn-primary"
            disabled={!!busy || missing.length > 0}
            title={missing.length
              ? `Still needs ${missing.join(', ')}`
              : (mode === 'own' ? 'Check the questions and bank the paper' : 'Write six questions and bank it')}
            onClick={submit}
          >
            {busy === 'write'
              ? (mode === 'own' ? 'Checking…' : 'Writing questions…')
              : (mode === 'own' ? 'Bank the paper' : 'Write the questions')}
          </button>
        </div>
        {!!missing.length && (
          <p className="qp-guide">Still needs {missing.join(', ')}.</p>
        )}
        {/* Only the path that waits. Importing is a parse and a write, and a
            note promising half a minute of work would be describing a
            different screen. */}
        {busy === 'write' && mode === 'ai' && (
          <p className="qa-note">
            Writing eight questions, then putting each one past the check that it cannot be
            answered without the passage. Half a minute or so.
          </p>
        )}
      </div>

      {result && (
        <div className={result.banked ? 'qp-result is-ok' : 'qp-result is-bad'}>
          {result.error && <p><strong>It failed:</strong> {result.error}</p>}
          {result.banked && (
            <p>
              <strong>Banked.</strong> {result.questions} questions on &ldquo;{result.title}&rdquo;
              {result.questionsBy === 'teacher' ? ', yours as written' : ', written from the passage'}.
              Measured at grade {result.readability?.fk ?? '--'}, about {result.minutes} minutes to
              read. It will be set on the next night that needs this slot.
            </p>
          )}
          {!result.banked && !result.error && (
            <>
              <p><strong>Not banked.</strong> Nothing was saved.</p>
              <ul>{(result.why || []).map((w, i) => <li key={i}>{w}</li>)}</ul>
            </>
          )}
          {/* Said whether or not it was banked: a level that looks wrong for
              the band is a note, never a refusal, but a teacher who picked the
              wrong band by accident should hear about it before the class. */}
          {!!result.advisory?.length && (
            <ul className="qp-advisory">
              {result.advisory.map((w, i) => <li key={i}>Worth knowing: {w}</li>)}
            </ul>
          )}
        </div>
      )}

      <div className="qp-bank">
        <div className="qa-bar">
          <h3 className="td2-h2 qp-bank-head">The bank</h3>
          <label className="qa-field">
            <span>Set for</span>
            <input type="date" className="input" value={day} onChange={(e) => setDay(e.target.value)} />
          </label>
          <button className="btn btn-outline" disabled={!!busy} onClick={load}>Reload</button>
        </div>
        {note && <p className="qa-note">{note}</p>}
        {bank.loading && <p className="td2-muted td2-small">Loading…</p>}
        {!bank.loading && !live.length && (
          <p className="td2-muted td2-small">
            No passages yet. What you add here is used before anything the night would write,
            so the bank is worth keeping a few deep.
          </p>
        )}
        {!!live.length && (
          <>
            <p className="td2-muted td2-small">
              {live.length} passage{live.length === 1 ? '' : 's'}, {waiting.length} still waiting to
              be set. Review the questions in the quiz editor &mdash; a fix there is what students sit.
              <strong> Set for</strong> places one on the date above and the night leaves that slot
              alone; left to itself, the night takes unused passages first anyway.
            </p>
            <table className="qa-table">
              <thead>
                <tr>
                  <th>Slot</th>
                  <th>Title</th>
                  <th>Level</th>
                  <th>Length</th>
                  <th>Set</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {live.map((p) => (
                  <tr key={p.id}>
                    <td className="qa-slot">
                      {GENRE_LABEL[p.genre] || p.genre}<br />
                      <span>{BAND_LABEL[p.band] || p.band}</span>
                    </td>
                    <td>
                      {p.title}
                      <br />
                      <span className="qp-attrib">{p.attribution}</span>
                      {p.writtenBy && <span className="qp-attrib"> &middot; added by {p.writtenBy}</span>}
                      {p.questionsBy === 'teacher'
                        && <span className="qp-attrib"> &middot; questions written by hand</span>}
                    </td>
                    <td>{p.readability?.fk ?? '--'}</td>
                    <td>{p.wordCount}w &middot; {p.minutes}m &middot; {p.questionCount}q</td>
                    <td>
                      {p.timesSet
                        ? <>{p.timesSet}&times;<br /><span className="qp-attrib">last {p.lastSetOn}</span></>
                        : <span className="qp-waiting">waiting</span>}
                    </td>
                    <td className="qa-acts">
                      <button
                        className="btn btn-outline qa-pull"
                        disabled={!!busy || !day}
                        title={`Set this passage for ${day || 'the chosen date'}`}
                        onClick={() => place(p)}
                      >
                        {busy === p.id ? 'Setting…' : 'Set for day'}
                      </button>
                      {onEditQuiz && p.quizSetId && (
                        <button
                          className="btn btn-outline qa-pull"
                          disabled={!!busy}
                          title="Review the questions in the quiz editor"
                          onClick={() => onEditQuiz(p.quizSetId)}
                        >
                          Review
                        </button>
                      )}
                      {/* Only before it has ever been set. After that it is
                          pulled from the day it is on, which is also what
                          refills the slot. */}
                      {!p.timesSet && (
                        <button
                          className="btn btn-outline qa-pull"
                          disabled={!!busy}
                          onClick={() => discard(p)}
                        >
                          {busy === p.id ? 'Removing…' : 'Remove'}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </div>
    </div>
  )
}

export default QuestPassages
