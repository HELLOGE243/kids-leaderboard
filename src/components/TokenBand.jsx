import { useEffect, useRef, useState } from 'react'

/** Enough coins to read as a stream, few enough to stay cheap on a phone. */
const COINS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]

/**
 * The gold band that crosses the screen when a card is finally finished with.
 *
 * The same shape as the Daily Revision card's correct-answer sweep and the
 * Training Dojo's pass band, on purpose - a student already knows what a band
 * crossing the screen means. What marks this one out is that it is gold and
 * that coins fly across behind the words, because it is the only one of the
 * three that is about being paid rather than about being right.
 *
 * It is fired by a nonce rather than by a boolean, so the same event twice in a
 * row replays the animation instead of doing nothing the second time.
 *
 * @param {number} nonce changes on every award; a new value replays the band
 * @param {number} [amount] tokens awarded, shown in the words
 * @param {string} [label] a short line after the amount
 * @param {() => void} [onDone]
 */
function TokenBand({ nonce, amount = 1, label, onDone }) {
  const [shown, setShown] = useState(null)
  const doneCb = useRef(onDone)
  const latest = useRef({ amount, label })

  useEffect(() => { doneCb.current = onDone; latest.current = { amount, label } })

  useEffect(() => {
    if (nonce == null) return undefined
    // Read from the ref so the band shows the figures that belonged to the
    // award that fired it, even if a re-render has moved them since.
    setShown({ key: nonce, ...latest.current })
    const t = setTimeout(() => { setShown(null); doneCb.current?.() }, 2200)
    return () => clearTimeout(t)
  }, [nonce])

  if (!shown) return null

  const words = `+${shown.amount} ${shown.amount === 1 ? 'token' : 'tokens'}`

  return (
    <div className="tb-burst" key={shown.key} role="status" aria-live="polite">
      <div className="tb-strip">
        <span className="tb-coins" aria-hidden="true">
          {COINS.map((i) => <span key={i} className={`tb-coin tb-coin-${i}`} />)}
        </span>
        <span className="tb-shimmer" aria-hidden="true" />
        <span className="tb-text">
          {words}
          {shown.label ? <small className="tb-label">{shown.label}</small> : null}
        </span>
      </div>
    </div>
  )
}

export default TokenBand
