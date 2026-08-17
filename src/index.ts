/**
 * dsh-knowledge-graph: durable knowledge tools for DeepSeek Harness agents.
 *
 * Registers three model-facing tools on the host `tools` registry:
 *  - kg_remember  — persist a lesson / pattern / decision / field note / false positive
 *  - kg_search    — BM25 full-text recall across everything remembered
 *  - kg_recent    — newest memories (context refresh at session start)
 *
 * Zero npm dependencies: storage is node:sqlite (FTS5), Node >= 22.5.
 * The store lives in one file under XDG data home, so every session of every
 * preset in the profile shares the same durable knowledge — the point of the
 * plugin: knowledge that survives session ends and preset switches.
 * @module dsh-knowledge-graph
 */

import { KnowledgeStore, KINDS, type Kind } from './store.ts'

/** Minimal structural typing for the Cordis context surface this plugin uses. */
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

/** Only the tools registry is required. */
export const inject = ['tools']

/** Plugin configuration. */
export interface Config {
  /** Override the sqlite file location (default: XDG data home). */
  dbPath?: string
  /** Maximum results returned by one kg_search call. */
  searchLimit?: number
}

function tags(t: unknown): string[] {
  return Array.isArray(t) ? t.filter((x): x is string => typeof x === 'string') : []
}

export function apply(ctx: HostContext, config: Config = {}): void {
  const store = new KnowledgeStore(config.dbPath)
  const searchLimit = Math.min(Math.max(1, config.searchLimit ?? 8), 25)

  // Close the DB when the plugin unloads — registrations are effects that unwind
  ctx.effect(() => () => store.close(), 'kg-store-close')

  ctx.tools.register({
    name: 'kg_remember',
    description:
      'Persist a durable piece of knowledge for ALL future sessions — lessons learned, '
      + 'recurring patterns, architectural decisions, field observations, or false-positive '
      + 'callouts. Use it whenever you discover something worth recalling later (the '
      + 'equivalent of writing into a lab notebook). Write a self-contained title and a '
      + 'body with enough context to be useful without this conversation. Kinds: '
      + `${KINDS.join(', ')}.`,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        kind: { type: 'string', required: true, enum: [...KINDS], description: 'Category of knowledge.' },
        title: { type: 'string', required: true, description: 'One-line imperative summary, e.g. "Always pin action SHAs in workflows".' },
        body: { type: 'string', required: true, description: 'Full self-contained note: what happened, the rule, the evidence.' },
        tags: { type: 'array', required: false, items: { type: 'string' }, description: 'Short lowercase keywords for filtering.' },
        project: { type: 'string', required: false, description: 'Project/engagement this belongs to (optional).' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'integer', required: true },
          kind: { type: 'string', required: true },
          title: { type: 'string', required: true },
          total: { type: 'integer', required: true },
        },
      },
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
    description:
      'Search the durable knowledge base (BM25 full-text) across lessons, patterns, '
      + 'decisions, field notes and false positives from ALL past sessions. Call it '
      + 'before repeating investigative work — someone may have already learned the '
      + 'answer. Multiple terms are ANDed. Omit query to list newest memories.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', required: false, description: 'Free-text terms, e.g. "FTS5 injection sandbox escape".' },
        limit: { type: 'integer', required: false, description: `Max results (1-${searchLimit}, default 8).` },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          total: { type: 'integer', required: true },
          hits: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'integer', required: true },
                kind: { type: 'string', required: true },
                title: { type: 'string', required: true },
                snippet: { type: 'string', required: true },
                tags: { type: 'string', required: true },
                created_at: { type: 'string', required: true },
              },
            },
          },
        },
      },
      render: (_a, v) => [{
        type: 'text',
        text: v.total === 0
          ? 'No prior knowledge matches — this looks unexplored.'
          : `Knowledge base (${v.total} hits):\n` + v.hits.map((h: any) =>
              `#${h.id} [${h.kind}] ${h.title} (${h.created_at})\n  ${h.snippet}`).join('\n'),
      }],
    },
    async execute(args) {
      const limit = typeof args.limit === 'number' ? Math.min(args.limit, searchLimit) : searchLimit
      const hits = store.search(typeof args.query === 'string' ? args.query : '', limit)
      return {
        total: hits.length,
        hits: hits.map(h => ({
          id: h.id, kind: h.kind, title: h.title, snippet: h.snippet, tags: h.tags, created_at: h.created_at,
        })),
      }
    },
    isConcurrencySafe: () => true,
  })

  ctx.tools.register({
    name: 'kg_recent',
    description:
      'List the most recently remembered knowledge entries. Use at session start to '
      + 'refresh context on what was recently learned (cheaper than a full search).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        limit: { type: 'integer', required: false, description: `Max entries (1-${searchLimit}, default 5).` },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          total: { type: 'integer', required: true },
          hits: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'integer', required: true },
                kind: { type: 'string', required: true },
                title: { type: 'string', required: true },
                created_at: { type: 'string', required: true },
              },
            },
          },
        },
      },
      render: (_a, v) => [{
        type: 'text',
        text: v.total === 0
          ? 'Knowledge base is empty — remember the first lesson with kg_remember.'
          : `Recent knowledge:\n` + v.hits.map((h: any) => `#${h.id} [${h.kind}] ${h.title} (${h.created_at})`).join('\n'),
      }],
    },
    async execute(args) {
      const limit = typeof args.limit === 'number' ? Math.min(Math.max(1, args.limit), searchLimit) : 5
      const hits = store.search('', limit)
      return {
        total: hits.length,
        hits: hits.map(h => ({ id: h.id, kind: h.kind, title: h.title, created_at: h.created_at })),
      }
    },
    isConcurrencySafe: () => true,
  })
}
