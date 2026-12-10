/**
 * Which genres the night writes, and the order the bank is recycled in.
 *
 *   node scripts/test-quest-cycle.mjs
 *
 * Two decisions, both pure, both of which went wrong quietly rather than
 * loudly. News was generated for a fortnight and produced nothing, because a
 * report has to be true and the generator could not read live sources; the
 * slot came back empty and nothing said why. And the bank was recycled by
 * `lastSetOn` alone, which is very nearly a whole-cycle rotation and stops
 * being one the moment a date is missing - at which point one paper is served
 * every night for ever.
 *
 * So: that the night asks for news from teachers only, and that a pool is
 * used right through before anything in it comes round again.
 */
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const Q = require('../functions/questLogic.js')

let pass = 0
const fails = []

function ok(name, cond, detail) {
  if (cond) { pass++; console.log(`pass  ${name}`) } else {
    fails.push(name)
    console.log(`FAIL  ${name}${detail ? `\n        ${detail}` : ''}`)
  }
}

function eq(name, got, want) {
  const same = JSON.stringify(got) === JSON.stringify(want)
  ok(name, same, same ? '' : `got ${JSON.stringify(got)}\n        want ${JSON.stringify(want)}`)
}

// ---------------------------------------------------------------- the genres

eq('the night writes essays and fiction and nothing else', Q.GENERATED_GENRES, ['essay', 'fiction'])
ok('news is still a genre a student sits', Q.GENRES.includes('news'))
ok('news is not written by the night', !Q.isGenerated('news'))
ok('an essay is written by the night', Q.isGenerated('essay'))
ok('fiction is written by the night', Q.isGenerated('fiction'))
ok('a genre nobody has heard of is not written', !Q.isGenerated('limerick'))
ok('a missing genre is not written', !Q.isGenerated(undefined))
ok('every generated genre is a real genre',
  Q.GENERATED_GENRES.every((g) => Q.GENRES.includes(g)))

// -------------------------------------------------------- the settings count

eq('a paper never set counts as zero', Q.timesSetOf({ timesSet: 0 }), 0)
eq('a paper with no count at all counts as zero', Q.timesSetOf({}), 0)
eq('a paper with a null count counts as zero', Q.timesSetOf({ timesSet: null }), 0)
eq('a paper with a nonsense count counts as zero', Q.timesSetOf({ timesSet: 'often' }), 0)
eq('a negative count counts as zero', Q.timesSetOf({ timesSet: -3 }), 0)
eq('a count of four is four', Q.timesSetOf({ timesSet: 4 }), 4)
eq('a fractional count is floored', Q.timesSetOf({ timesSet: 2.7 }), 2)
eq('no paper at all counts as zero', Q.timesSetOf(undefined), 0)

// ------------------------------------------------------------- the rotation

const pool = () => [
  { id: 'a', timesSet: 1, lastSetOn: '2026-12-01' },
  { id: 'b', timesSet: 0, lastSetOn: '0000-00-00' },
  { id: 'c', timesSet: 1, lastSetOn: '2026-11-20' },
  { id: 'd', timesSet: 2, lastSetOn: '2026-11-01' },
]

eq('an unused paper is taken before any used one',
  Q.nextInCycle(pool()).id, 'b')

eq('among equally used papers the stalest comes first',
  Q.nextInCycle(pool().filter((p) => p.id !== 'b')).id, 'c')

ok('a paper set twice waits behind one set once, however stale it is',
  Q.nextInCycle(pool().filter((p) => p.id !== 'b')).id !== 'd')

// The whole point: a pool is used right through before anything repeats.
{
  const papers = [
    { id: 'p1', timesSet: 0, lastSetOn: '0000-00-00' },
    { id: 'p2', timesSet: 0, lastSetOn: '0000-00-00' },
    { id: 'p3', timesSet: 0, lastSetOn: '0000-00-00' },
  ]
  const order = []
  for (let day = 1; day <= 9; day++) {
    const got = Q.nextInCycle(papers)
    order.push(got.id)
    got.timesSet = Q.timesSetOf(got) + 1
    got.lastSetOn = `2026-12-${String(day).padStart(2, '0')}`
  }
  eq('three papers over nine days run as three whole cycles',
    order, ['p1', 'p2', 'p3', 'p1', 'p2', 'p3', 'p1', 'p2', 'p3'])
  eq('and each has been set exactly three times',
    papers.map((p) => p.timesSet), [3, 3, 3])
}

// The failure this replaces. A paper whose date was never written sorted
// first for ever under the old ordering; counting settings moves it on.
{
  const papers = [
    { id: 'nodate', timesSet: 0 },
    { id: 'dated', timesSet: 0, lastSetOn: '0000-00-00' },
  ]
  const first = Q.nextInCycle(papers)
  first.timesSet = 1
  const second = Q.nextInCycle(papers)
  ok('a paper with no date is not served twice in a row',
    second.id !== first.id, `both times ${first.id}`)
}

eq('a pulled paper is never served', Q.nextInCycle([
  { id: 'gone', timesSet: 0, pulled: true },
  { id: 'here', timesSet: 5, lastSetOn: '2026-12-09' },
]).id, 'here')

eq('a paper another slot took tonight is skipped', Q.nextInCycle([
  { id: 'taken', timesSet: 0, lastSetOn: '0000-00-00' },
  { id: 'free', timesSet: 1, lastSetOn: '2026-12-01' },
], new Set(['taken'])).id, 'free')

eq('an empty pool gives nothing', Q.nextInCycle([]), null)
eq('a pool of nothing but pulled papers gives nothing',
  Q.nextInCycle([{ id: 'x', pulled: true }]), null)
eq('a pool that is not a list gives nothing', Q.nextInCycle(null), null)
eq('a paper with no id is not served', Q.nextInCycle([{ timesSet: 0 }]), null)

// Two papers banked in the same minute must not depend on the order the
// store happened to return them in: a night that picks differently on a
// retry is a night that sets two papers.
{
  const two = [
    { id: 'zzz', timesSet: 0, lastSetOn: '0000-00-00' },
    { id: 'aaa', timesSet: 0, lastSetOn: '0000-00-00' },
  ]
  eq('a tie is broken by id, whichever way round they arrive',
    [Q.nextInCycle(two).id, Q.nextInCycle([...two].reverse()).id], ['aaa', 'aaa'])
}

ok('the pool it was given is not reordered underneath the caller', (() => {
  const given = [
    { id: 'b', timesSet: 2, lastSetOn: '2026-12-01' },
    { id: 'a', timesSet: 0, lastSetOn: '0000-00-00' },
  ]
  Q.nextInCycle(given)
  return given[0].id === 'b'
})())

console.log(`\n${pass} pass, ${fails.length} fail`)
if (fails.length) {
  for (const f of fails) console.log(`  - ${f}`)
  process.exit(1)
}
