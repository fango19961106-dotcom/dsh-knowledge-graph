/**
 * Smoke + behavioural test for dsh-knowledge-graph, runnable with plain Node
 * (type stripping), no test framework. Exit 0 = pass.
 * Run: node --experimental-strip-types test/smoke.mjs (or .ts)
 */
import { KnowledgeStore } from '../src/store.ts'
import { apply } from '../src/index.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let passed = 0
let failed = 0
function t(name: string, fn: () => void | Promise<void>): Promise<void> {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log(`  ✓ ${name}`) })
    .catch((e) => { failed++; console.error(`  ✗ ${name}\n    ${e.message}`) })
}

const dir = mkdtempSync(join(tmpdir(), 'dsh-kg-'))
const dbPath = join(dir, 'kg.db')

await t('remember + count', () => {
  const s = new KnowledgeStore(dbPath)
  const r = s.remember('lesson', 'Pin action SHAs', 'Tag refs are mutable; pin commit SHAs in workflows.', ['supply-chain', 'ci'], 'proj-a')
  if (r.id <= 0) throw new Error('no id')
  if (s.count() !== 1) throw new Error(`count ${s.count()} != 1`)
  s.close()
})

await t('FTS5 match with snippet + rank', () => {
  const s = new KnowledgeStore(dbPath)
  s.remember('pattern', 'FTS5 injection guard', 'Sanitize MATCH input: strip quotes, parens, colon, caret.', ['sqlite'], 'proj-a')
  const hits = s.search('FTS5 injection')
  if (hits.length < 1) throw new Error('no hits')
  if (!hits[0].snippet) throw new Error('no snippet')
  if (typeof hits[0].rank !== 'number') throw new Error('no rank')
  s.close()
})

await t('sanitized query does not throw on operators', () => {
  const s = new KnowledgeStore(dbPath)
  // raw FTS syntax that would otherwise be a syntax error
  const hits = s.search('"unclosed OR (neAR) : ^ *')
  if (!Array.isArray(hits)) throw new Error('not array')
  s.close()
})

await t('empty query returns recent (id desc)', () => {
  const s = new KnowledgeStore(dbPath)
  s.remember('decision', 'Use node:sqlite', 'Zero-dep beats better-sqlite3 native binding for a plugin.', [], '')
  const hits = s.search('')
  if (hits.length < 2) throw new Error('expected >=2 recent')
  if (hits[0].title !== 'Use node:sqlite') throw new Error('order wrong')
  s.close()
})

await t('persistence across handles (durable)', () => {
  const a = new KnowledgeStore(dbPath)
  const n = a.count()
  a.close()
  const b = new KnowledgeStore(dbPath)
  if (b.count() !== n) throw new Error('lost rows on reopen')
  b.close()
})

await t('apply() registers 3 tools + effect closes store', () => {
  const s = new KnowledgeStore(dbPath)
  const registered: string[] = []
  let cleanup: (() => void) | undefined
  const fakeCtx = {
    tools: { register: (tool: { name: string }) => { registered.push(tool.name); return tool } },
    effect: (cb: () => () => void) => { cleanup = cb() },
  }
  apply(fakeCtx as never, { dbPath: join(dir, 'kg2.db') })
  for (const expected of ['kg_remember', 'kg_search', 'kg_recent']) {
    if (!registered.includes(expected)) throw new Error(`missing ${expected}`)
  }
  if (!cleanup) throw new Error('no effect registered')
  cleanup() // should close without throwing
  s.close()
})

await t('invalid kind rejected', () => {
  const s = new KnowledgeStore(dbPath)
  let threw = false
  try { s.remember('bogus' as never, 't', 'b') } catch { threw = true }
  if (!threw) throw new Error('accepted invalid kind')
  s.close()
})

rmSync(dir, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
