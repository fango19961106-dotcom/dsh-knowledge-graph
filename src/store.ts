/**
 * Store: durable FTS5-backed knowledge store on node:sqlite (zero deps).
 * One row per memory: kind + title + body + tags + project + created_at.
 * Mirrors the agent-knowledge-graph L1-L3 layers (entries + BM25 recall)
 * in a single embedded database file.
 * @module dsh-knowledge-graph/store
 */

import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

export const KINDS = ['lesson', 'pattern', 'decision', 'field_note', 'false_positive'] as const
export type Kind = (typeof KINDS)[number]

export interface MemoryRow {
  id: number
  kind: Kind
  title: string
  body: string
  tags: string
  project: string
  created_at: string
}

export interface SearchHit extends MemoryRow {
  rank: number
  snippet: string
}

function defaultDbPath(): string {
  // Respect XDG when present; otherwise ~/.dsh-knowledge-graph/
  const xdg = process.env.XDG_DATA_HOME
  const base = xdg && xdg.startsWith('/') ? xdg : join(homedir(), '.local', 'share')
  return join(base, 'dsh-knowledge-graph', 'knowledge.db')
}

export class KnowledgeStore {
  private db: DatabaseSync

  constructor(dbPath: string = defaultDbPath()) {
    mkdirSync(dirname(dbPath), { recursive: true })
    this.db = new DatabaseSync(dbPath)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        tags TEXT NOT NULL DEFAULT '',
        project TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
        title, body, tags, project,
        content='memories', content_rowid='id', tokenize='porter unicode61'
      );
      CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
        INSERT INTO memories_fts(rowid, title, body, tags, project)
        VALUES (new.id, new.title, new.body, new.tags, new.project);
      END;
      CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, title, body, tags, project)
        VALUES ('delete', old.id, old.title, old.body, old.tags, old.project);
      END;
    `)
  }

  remember(kind: Kind, title: string, body: string, tags: string[] = [], project = ''): MemoryRow {
    if (!KINDS.includes(kind)) {
      throw new Error(`kind must be one of ${KINDS.join(', ')} (got: ${kind})`)
    }
    if (title.trim().length === 0) throw new Error('title must be non-empty')
    if (body.trim().length === 0) throw new Error('body must be non-empty')
    const tagStr = tags.map(t => t.trim()).filter(t => t.length > 0).join(' ')
    const res = this.db.prepare(
      'INSERT INTO memories (kind, title, body, tags, project) VALUES (?, ?, ?, ?, ?)',
    ).run(kind, title.trim(), body.trim(), tagStr, project.trim())
    return this.get(Number(res.lastInsertRowid))!
  }

  private get(id: number): MemoryRow | undefined {
    return this.db.prepare(
      'SELECT id, kind, title, body, tags, project, created_at FROM memories WHERE id = ?',
    ).get(id) as MemoryRow | undefined
  }

  /** FTS5 BM25 search with snippet; empty query returns most recent rows. */
  search(query: string, limit = 8): SearchHit[] {
    const cap = Math.min(Math.max(1, Math.floor(limit)), 25)
    if (query.trim().length === 0) {
      return this.db.prepare(
        `SELECT id, kind, title, body, tags, project, created_at, 0 AS rank,
                 substr(body, 1, 200) AS snippet
         FROM memories ORDER BY id DESC LIMIT ?`,
      ).all(cap) as SearchHit[]
    }
    // Sanitize: strip FTS operators from user/model-supplied query to avoid syntax errors
    const clean = query.replace(/["'()*:^]/g, ' ').trim().split(/\s+/).filter(Boolean)
    if (clean.length === 0) return this.search('', cap)
    const ftsQuery = clean.map(t => `"${t}"`).join(' ')
    try {
      return this.db.prepare(
        `SELECT m.id, m.kind, m.title, m.body, m.tags, m.project, m.created_at,
                bm25(memories_fts) AS rank,
                snippet(memories_fts, 1, '«', '»', '…', 24) AS snippet
         FROM memories_fts f JOIN memories m ON m.id = f.rowid
         WHERE memories_fts MATCH ?
         ORDER BY rank LIMIT ?`,
      ).all(ftsQuery, cap) as SearchHit[]
    } catch {
      // Malformed MATCH despite sanitizing: fall back to recent
      return this.search('', cap)
    }
  }

  count(): number {
    return Number((this.db.prepare('SELECT COUNT(*) AS n FROM memories').get() as { n: number }).n)
  }

  close(): void {
    this.db.close()
  }
}
