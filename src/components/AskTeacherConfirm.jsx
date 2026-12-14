import { useEffect, useState } from 'react'

/**
 * The gate in front of Ask Teacher / Ask for Help.
 *
 * Both buttons sit in the action band beside Submit, Next and the dojo, and
 * a single tap used to send the question straight to a teacher's queue. Too
 * many of those taps were accidental - a thumb reaching for Next - and a
 * teacher cannot tell an accident from a real question, so every one of them
 * had to be read.
 *
 * The tick box is the whole point. A plain "Are you sure?" with a Yes button
 * is two taps in the same place and gets tapped through just as fast; making
 * the student reach for a box somewhere else on the dialog, and only then
 * enabling Send, is what costs enough attention to stop the reflex. It is not
 * a test of honesty - a child can tick it without reading - it is a second
 * deliberate action in a different spot.
 *
 * @param {string} [questionLabel] - which question, shown so they can see
 *   they are asking about the one they meant
 * @param {string} [note] - what else the button does here, e.g. that the
 *   dojo moves on to the next card
 * @param {() => void} onConfirm - fires once, then the dialog closes itself
 * @param {() => void} onClose
 */
function AskTeacherConfirm({ questionLabel, note, onConfirm, onClose }) {
  const [sure, setSure] = useState(false)

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  function send() {
    if (!sure) return
    onConfirm()
    onClose()
  }

  return (
    <div className="neon-overlay rim-overlay" onClick={onClose}>
      <div className="rim atc" role="dialog" aria-modal="true" aria-label="Ask your teacher" onClick={(e) => e.stopPropagation()}>
        <button className="rim-close" onClick={onClose} aria-label="Close">&#10005;</button>

        <p className="rim-title">Send this to your teacher?</p>
        {questionLabel && <p className="rim-sub">{questionLabel}</p>}

        <p className="atc-body">
          Your teacher will see this question, your answer, and that you asked
          for help with it. Only ask if you have had a proper go and you are
          still stuck.
        </p>
        {note && <p className="atc-note">{note}</p>}

        <label className="atc-check">
          <input type="checkbox" checked={sure} onChange={(e) => setSure(e.target.checked)} />
          <span>I have read it again and I still don&rsquo;t understand it.</span>
        </label>

        <div className="rim-actions">
          <button className="rim-btn rim-btn-ghost" onClick={onClose}>No, go back</button>
          <button className="rim-btn" disabled={!sure} onClick={send}>
            {sure ? 'Send to teacher' : 'Tick the box first'}
          </button>
        </div>
      </div>
    </div>
  )
}

export default AskTeacherConfirm
