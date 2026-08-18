/**
 * dsh-knowledge-graph: durable knowledge tools for DeepSeek Harness agents.
 * @module dsh-knowledge-graph
 */
import { KnowledgeStore, KINDS, type Kind } from './store.ts'

interface ToolsRegistry {
  register(tool: {
    name: string
    description: string
    parameters: Record<string, unknown>
    output: {
      schema: Record<string, unknown>
      render: (args: unknown, value: any) => Array<{ type: 'text'; text: string }>
    }
    execute: (args: any, exec: unknown) => Promise<unknown>
    isConcurrencySafe?: (args: unknown) => boolean
  }): unknown
}

interface HostContext {
  tools: ToolsRegistry
  effect(callback: () => () => void, label?: string): void
}

export const name = 'dsh-knowledge-graph'
export const inject = ['tools']

export interface Config {
  dbPath?: string
  searchLimit?: number
}

function tags(t: unknown): string[] {
  return Array.isArray(t) ? t.filter((x): x is string => typeof x === 'string') : []
}

export function apply(ctx: HostContext, config: Config = {}): void {
  const store = new KnowledgeStore(config.dbPath)
  const searchLimit = Math.min(Math.max(1, config.searchLimit ?? 8), 25)
  ctx.effect(() => () => store.close(), 'kg-store-close')

  ctx.tools.register({
    name: 'kg_remember',
    description: 'Persist a durable piece of knowledge for ALL future sessions — lessons, patterns, decisions, field notes, false positives.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        kind: { type: 'string', required: true, enum: [...KINDS] },
        title: { type: 'string', required: true },
        body: { type: 'string', required: true },
        tags: { type: 'array', required: false, items: { type: 'string' } },
        project: { type: 'string', required: false },
      },
    },
    output: {
      schema: { type: 'object', properties: { id: { type: 'integer' }, kind: { type: 'string' }, title: { type: 'string' }, total: { type: 'integer' } } },
      render: (_a, v) => [{ type: 'text', text: `Remembered #${v.id} [${v.kind}] ${v.title} (store: ${v.total} memories)` }],
    },
    async execute(args) {
      const row = store.remember(args.kind as Kind, args.title, args.body, tags(args.tags), args.project ?? '')
      return { id: row.id, kind: row.kind, title: row.title, total: store.count() }
    },
    isConcurrencySafe: () => false,
  })

  ctx.tools.register({
    name: 'kg_search',
    description: 'Search the durable knowledge base (BM25 full-text).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', required: false },
        limit: { type: 'integer', required: false },
      },
    },
    output: {
      schema: { type: 'object', properties: { total: { type: 'integer' }, hits: { type: 'array' } } },
      render: (_a, v) => [{
        type: 'text',
        text: v.total === 0 ? 'No prior knowledge matches.' : `Knowledge base (${v.total} hits):\n` + v.hits.map((h: any) => `#${h.id} [${h.kind}] ${h.title}\n  ${h.snippet}`).join('\n'),
      }],
    },
    async execute(args) {
      const limit = typeof args.limit === 'number' ? Math.min(args.limit, searchLimit) : searchLimit
      const hits = store.search(typeof args.query === 'string' ? args.query : '', limit)
      return { total: hits.length, hits: hits.map(h => ({ id: h.id, kind: h.kind, title: h.title, snippet: h.snippet, tags: h.tags, created_at: h.created_at })) }
    },
    isConcurrencySafe: () => true,
  })

  ctx.tools.register({
    name: 'kg_recent',
    description: 'List the most recently remembered knowledge entries.',
    parameters: { type: 'object', additionalProperties: false, properties: { limit: { type: 'integer', required: false } } },
    output: {
      schema: { type: 'object', properties: { total: { type: 'integer' }, hits: { type: 'array' } } },
      render: (_a, v) => [{
        type: 'text',
        text: v.total === 0 ? 'Knowledge base is empty.' : `Recent knowledge:\n` + v.hits.map((h: any) => `#${h.id} [${h.kind}] ${h.title} (${h.created_at})`).join('\n'),
      }],
    },
    async execute(args) {
      const limit = typeof args.limit === 'number' ? Math.min(Math.max(1, args.limit), searchLimit) : 5
      const hits = store.search('', limit)
      return { total: hits.length, hits: hits.map(h => ({ id: h.id, kind: h.kind, title: h.title, created_at: h.created_at })) }
    },
    isConcurrencySafe: () => true,
  })
}
