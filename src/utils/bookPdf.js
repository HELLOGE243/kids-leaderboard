import { linesFromItems } from '../data/bookReader.js'

/**
 * Reading a book out of a PDF, in the browser.
 *
 * WHY THIS IS NOT A CLOUD FUNCTION
 *
 * It was going to be. Uploading the PDF and splitting it server-side is the
 * obvious shape, and it is the wrong one here for four reasons, in order of
 * how much they cost:
 *
 * A novel is 2-20 MB. An HTTPS function takes 32 MB of request body, so the
 * big ones are near the limit and a scanned book is over it - and the failure
 * is a timeout a teacher cannot interpret.
 *
 * pdf.js is already in this app, for the booklet importer. The functions
 * deploy has no PDF library at all, so the server route means a new
 * dependency on the thing that also handles sign-in and the payment-adjacent
 * paths.
 *
 * The cover needs a page rendered to an image. In a browser that is a canvas,
 * already there. In Node it is a native canvas build, which is a compiled
 * dependency in a deploy that currently has none.
 *
 * And the teacher has to approve the chapter split anyway - it cannot be got
 * right unattended - so the work has to happen where somebody is watching it
 * either way. Doing it in the browser means nothing is uploaded until a human
 * has said the split is right, instead of a book being stored and then
 * corrected.
 *
 * The cost is that it runs on the teacher's laptop and a long book takes a
 * minute or two. That is a progress bar, not a problem.
 */

let pdfjsLib = null

async function getPdfjs() {
  if (pdfjsLib) return pdfjsLib
  pdfjsLib = await import('pdfjs-dist')
  pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
    'pdfjs-dist/build/pdf.worker.min.mjs',
    import.meta.url,
  ).href
  return pdfjsLib
}

/** Opens the file once, so pages and cover are not two parses of the same book. */
async function openPdf(file) {
  const pdfjs = await getPdfjs()
  const data = await file.arrayBuffer()
  return pdfjs.getDocument({ data }).promise
}

/**
 * The book's text, a page at a time, as lines.
 *
 * Lines, not one joined string. The booklet importer joins every text item on
 * a page with a space because it is feeding the text to a model, and that
 * throws away every line break - which is exactly what a chapter heading is
 * recognised by. So the items are grouped back into lines by their baseline,
 * in bookReader.linesFromItems, which is pure and tested.
 *
 * @param {File} file
 * @param {(msg: string, done: number, total: number) => void} [onProgress]
 * @returns {Promise<{pages: Array<{pageNum: number, lines: string[]}>,
 *   numPages: number, title: string}>}
 */
export async function readBookPdf(file, onProgress) {
  const pdf = await openPdf(file)
  const pages = []
  for (let i = 1; i <= pdf.numPages; i++) {
    onProgress?.(`Reading page ${i} of ${pdf.numPages}`, i, pdf.numPages)
    const page = await pdf.getPage(i)
    const content = await page.getTextContent()
    pages.push({ pageNum: i, lines: linesFromItems(content.items) })
    // The parse holds the page's operator list until it is told not to. On a
    // 400-page book that is hundreds of megabytes and the tab dies partway
    // through, which is what this one line is for.
    page.cleanup()
  }

  // The PDF's own metadata title, where it has one worth using. Many have the
  // filename, or the name of whatever produced the file, so it is offered as
  // a suggestion rather than used.
  let title = ''
  try {
    const meta = await pdf.getMetadata()
    const t = String(meta?.info?.Title || '').trim()
    if (t && !/^(untitled|microsoft word|document\d*)/i.test(t)) title = t
  } catch { /* no metadata: the teacher types the title */ }

  return { pages, numPages: pdf.numPages, title }
}

/**
 * One page of the PDF rendered as a cover image.
 *
 * Page 1 by default, which is the cover on most books and the title page on
 * the rest - so the admin screen lets the page be changed, rather than this
 * guessing which it is. JPEG at quality 0.72: a cover is shown at about 150
 * pixels wide on the shelf and this comes to 20-40 KB, which is small enough
 * to live on the book's own record and save a fetch per cover.
 *
 * @param {File} file
 * @param {number} [pageNum]
 * @param {number} [width] pixels across
 * @returns {Promise<string>} a data URL, or '' if the page would not render
 */
export async function renderCover(file, pageNum = 1, width = 420) {
  try {
    const pdf = await openPdf(file)
    const n = Math.min(Math.max(1, Math.floor(Number(pageNum) || 1)), pdf.numPages)
    const page = await pdf.getPage(n)
    const unscaled = page.getViewport({ scale: 1 })
    const viewport = page.getViewport({ scale: width / unscaled.width })

    const canvas = document.createElement('canvas')
    canvas.width = Math.round(viewport.width)
    canvas.height = Math.round(viewport.height)

    // `canvas`, and pdf.js's own `background` - not a context with the paper
    // painted on by hand. In pdf.js 6 the context is the backwards-compatible
    // parameter and its documentation says that to use one the canvas must be
    // null, so passing both is asking for trouble; and `background` is there
    // precisely because a PDF page paints nothing where the paper would be,
    // which flattens into a black JPEG.
    await page.render({ canvas, viewport, background: '#ffffff' }).promise
    page.cleanup()
    return canvas.toDataURL('image/jpeg', 0.72)
  } catch (e) {
    console.warn('bookPdf: could not render a cover:', e?.message || e)
    return ''
  }
}

/** An uploaded image shrunk to cover size, for when page 1 is not the cover. */
export function coverFromImage(file, width = 420) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => {
      const canvas = document.createElement('canvas')
      const scale = Math.min(1, width / (img.naturalWidth || width))
      canvas.width = Math.round((img.naturalWidth || width) * scale)
      canvas.height = Math.round((img.naturalHeight || width) * scale)
      const ctx = canvas.getContext('2d')
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
      URL.revokeObjectURL(url)
      resolve(canvas.toDataURL('image/jpeg', 0.72))
    }
    img.onerror = () => { URL.revokeObjectURL(url); resolve('') }
    img.src = url
  })
}
