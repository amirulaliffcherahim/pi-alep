/**
 * Native SQLite (node:sqlite) FTS5 + Content-Addressed CCR store for built-in memory.
 *
 * Implements:
 * - 3-layer progressive disclosure: `searchIndex` -> `timeline` -> `getByIds`
 * - Hybrid score fusion (normalized FTS5 BM25 + recency decay + project boost)
 * - Near-duplicate suppression on episodic observations
 * - Fail-closed SHA-256 content-addressed CCR blob store (`putBlob` / `getBlob`)
 */

import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	estimateTokens,
	extractLinks,
	extractTags,
	jaccardSimilarity,
	stripPrivateTags,
	tokenizeForSimilarity,
} from "./privacy.ts";

export type MemoryKind = "decision" | "fact" | "lesson" | "preference" | "bug" | "observation" | "handoff" | "note";

export interface MemoryEntryInput {
	kind: MemoryKind;
	title: string;
	content: string;
	project?: string;
	sourceFile?: string;
	tags?: string[];
	links?: string[];
	createdAt?: number;
}

export interface MemoryIndexRow {
	id: number;
	kind: MemoryKind;
	title: string;
	project: string;
	sourceFile: string;
	tags: string[];
	tokenEst: number;
	createdAt: number;
	snippet: string;
	score: number;
}

export interface MemoryEntry {
	id: number;
	kind: MemoryKind;
	title: string;
	content: string;
	project: string;
	sourceFile: string;
	tags: string[];
	links: string[];
	tokenEst: number;
	createdAt: number;
}

export interface MemorySearchOptions {
	query: string;
	kind?: MemoryKind;
	project?: string;
	tag?: string;
	sinceMs?: number;
	limit?: number;
}

export interface CcrBlobRecord {
	hash: string;
	label: string;
	content: string;
	bytes: number;
	createdAt: number;
}

export interface MemoryStoreStats {
	totalEntries: number;
	observations: number;
	curatedEntries: number;
	ccrBlobs: number;
	ccrBytes: number;
}

interface RawEntryRow {
	id: number;
	kind: string;
	title: string;
	content: string;
	project: string;
	source_file: string;
	tags: string;
	links: string;
	token_est: number;
	created_at: number;
}

interface RawSearchRow extends RawEntryRow {
	bm25_rank: number;
	snippet: string;
}

const NEAR_DUP_THRESHOLD = 0.85;
const NEAR_DUP_WINDOW_MS = 24 * 60 * 60 * 1000;
const HALF_LIFE_MS = 30 * 24 * 60 * 60 * 1000;

function sha256Short(text: string): string {
	return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function buildFtsQuery(raw: string): string {
	const cleaned = raw
		.replace(/[^\p{L}\p{N}_./-]+/gu, " ")
		.trim()
		.split(/\s+/)
		.filter((t) => t.length >= 2)
		.slice(0, 12);
	if (cleaned.length === 0) return "";
	return cleaned.map((t) => `"${t.replaceAll('"', '""')}"*`).join(" OR ");
}

function parseCsvList(value: string): string[] {
	if (!value) return [];
	return value
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
}

function rowToEntry(row: RawEntryRow): MemoryEntry {
	return {
		id: Number(row.id),
		kind: row.kind as MemoryKind,
		title: row.title,
		content: row.content,
		project: row.project,
		sourceFile: row.source_file,
		tags: parseCsvList(row.tags),
		links: parseCsvList(row.links),
		tokenEst: Number(row.token_est),
		createdAt: Number(row.created_at),
	};
}

export class MemoryStore {
	private readonly db: DatabaseSync;
	private closed = false;

	constructor(dbPath: string) {
		if (dbPath !== ":memory:") {
			mkdirSync(dirname(dbPath), { recursive: true });
		}
		this.db = new DatabaseSync(dbPath);
		this.db.exec("PRAGMA journal_mode = WAL;");
		this.db.exec("PRAGMA busy_timeout = 3000;");
		this.db.exec("PRAGMA synchronous = NORMAL;");
		this.initSchema();
	}

	private initSchema(): void {
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS entries (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				kind TEXT NOT NULL,
				title TEXT NOT NULL,
				content TEXT NOT NULL,
				project TEXT NOT NULL DEFAULT '',
				source_file TEXT NOT NULL DEFAULT '',
				tags TEXT NOT NULL DEFAULT '',
				links TEXT NOT NULL DEFAULT '',
				content_hash TEXT NOT NULL,
				token_est INTEGER NOT NULL,
				created_at INTEGER NOT NULL
			);

			CREATE INDEX IF NOT EXISTS idx_entries_project_created ON entries(project, created_at DESC);
			CREATE INDEX IF NOT EXISTS idx_entries_kind_created ON entries(kind, created_at DESC);
			CREATE INDEX IF NOT EXISTS idx_entries_source_file ON entries(source_file);
			CREATE INDEX IF NOT EXISTS idx_entries_hash ON entries(content_hash);

			CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(
				title,
				content,
				tags,
				links,
				project,
				content='entries',
				content_rowid='id',
				tokenize='porter unicode61'
			);

			CREATE TRIGGER IF NOT EXISTS entries_ai AFTER INSERT ON entries BEGIN
				INSERT INTO entries_fts(rowid, title, content, tags, links, project)
				VALUES (new.id, new.title, new.content, new.tags, new.links, new.project);
			END;

			CREATE TRIGGER IF NOT EXISTS entries_ad AFTER DELETE ON entries BEGIN
				INSERT INTO entries_fts(entries_fts, rowid, title, content, tags, links, project)
				VALUES ('delete', old.id, old.title, old.content, old.tags, old.links, old.project);
			END;

			CREATE TRIGGER IF NOT EXISTS entries_au AFTER UPDATE ON entries BEGIN
				INSERT INTO entries_fts(entries_fts, rowid, title, content, tags, links, project)
				VALUES ('delete', old.id, old.title, old.content, old.tags, old.links, old.project);
				INSERT INTO entries_fts(rowid, title, content, tags, links, project)
				VALUES (new.id, new.title, new.content, new.tags, new.links, new.project);
			END;

			CREATE TABLE IF NOT EXISTS ccr_blobs (
				hash TEXT PRIMARY KEY,
				label TEXT NOT NULL DEFAULT '',
				content TEXT NOT NULL,
				bytes INTEGER NOT NULL,
				created_at INTEGER NOT NULL
			);
		`);
	}

	/**
	 * Add a memory entry after stripping `<private>` spans and checking exact +
	 * near-duplicate suppression (for observations). Returns the inserted or
	 * existing entry ID, or `null` if stripped content is empty.
	 */
	addEntry(input: MemoryEntryInput): { id: number; deduplicated: boolean } | null {
		const cleanTitle = stripPrivateTags(input.title).replace(/\s+/g, " ").trim().slice(0, 160);
		const cleanContent = stripPrivateTags(input.content).trim();
		if (!cleanContent) return null;

		const title = cleanTitle || cleanContent.split("\n")[0].slice(0, 120);
		const project = (input.project ?? "").trim();
		const sourceFile = (input.sourceFile ?? "").trim();
		const tags = [...new Set([...(input.tags ?? []), ...extractTags(`${title} ${cleanContent}`)])];
		const links = [...new Set([...(input.links ?? []), ...extractLinks(`${title} ${cleanContent}`)])];
		const createdAt = input.createdAt ?? Date.now();
		const contentHash = sha256Short(`${input.kind}|${project}|${title}|${cleanContent}`);

		const existing = this.db.prepare("SELECT id FROM entries WHERE content_hash = ? LIMIT 1").get(contentHash) as
			| { id: number }
			| undefined;
		if (existing) {
			return { id: Number(existing.id), deduplicated: true };
		}

		// Near-duplicate suppression for rapid/repeated episodic observations.
		if (input.kind === "observation") {
			const recent = this.db
				.prepare(
					`SELECT id, title, content FROM entries
					 WHERE kind = 'observation' AND project = ? AND created_at >= ?
					 ORDER BY created_at DESC LIMIT 20`,
				)
				.all(project, createdAt - NEAR_DUP_WINDOW_MS) as Array<{ id: number; title: string; content: string }>;
			const incomingTokens = tokenizeForSimilarity(`${title} ${cleanContent}`);
			for (const row of recent) {
				const sim = jaccardSimilarity(incomingTokens, tokenizeForSimilarity(`${row.title} ${row.content}`));
				if (sim >= NEAR_DUP_THRESHOLD) {
					return { id: Number(row.id), deduplicated: true };
				}
			}
		}

		const result = this.db
			.prepare(
				`INSERT INTO entries (kind, title, content, project, source_file, tags, links, content_hash, token_est, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				input.kind,
				title,
				cleanContent,
				project,
				sourceFile,
				tags.join(","),
				links.join(","),
				contentHash,
				estimateTokens(cleanContent),
				createdAt,
			);

		return { id: Number(result.lastInsertRowid), deduplicated: false };
	}

	/**
	 * Replace all indexed rows belonging to a synced Markdown source file
	 * (`MEMORY.md`, `SCRATCHPAD.md`, `daily/YYYY-MM-DD.md`).
	 */
	replaceSourceFileEntries(sourceFile: string, items: MemoryEntryInput[]): number {
		this.db.exec("BEGIN");
		try {
			this.db.prepare("DELETE FROM entries WHERE source_file = ?").run(sourceFile);
			let inserted = 0;
			for (const item of items) {
				const res = this.addEntry({ ...item, sourceFile });
				if (res && !res.deduplicated) inserted += 1;
			}
			this.db.exec("COMMIT");
			return inserted;
		} catch (err) {
			this.db.exec("ROLLBACK");
			throw err;
		}
	}

	/**
	 * Layer 1 progressive disclosure: compact index rows only (never full bodies).
	 * Combines FTS5 BM25 with recency decay and optional project boost.
	 */
	searchIndex(opts: MemorySearchOptions): MemoryIndexRow[] {
		const limit = Math.max(1, Math.min(opts.limit ?? 12, 50));
		const ftsQuery = buildFtsQuery(opts.query);
		const now = Date.now();

		const filters: string[] = [];
		const params: Array<string | number> = [];

		if (opts.kind) {
			filters.push("e.kind = ?");
			params.push(opts.kind);
		}
		if (opts.tag) {
			filters.push("(',' || e.tags || ',') LIKE ?");
			params.push(`%,${opts.tag.toLowerCase().replace(/^#/, "")},%`);
		}
		if (opts.sinceMs) {
			filters.push("e.created_at >= ?");
			params.push(opts.sinceMs);
		}

		// If query is empty or has no searchable tokens, return recent entries.
		if (!ftsQuery) {
			if (opts.project) {
				filters.push("e.project = ?");
				params.push(opts.project);
			}
			const where = filters.length > 0 ? `WHERE ${filters.join(" AND ")}` : "";
			const rows = this.db
				.prepare(`SELECT e.* FROM entries e ${where} ORDER BY e.created_at DESC LIMIT ?`)
				.all(...params, limit) as unknown as RawEntryRow[];

			return rows.map((row) => ({
				id: Number(row.id),
				kind: row.kind as MemoryKind,
				title: row.title,
				project: row.project,
				sourceFile: row.source_file,
				tags: parseCsvList(row.tags),
				tokenEst: Number(row.token_est),
				createdAt: Number(row.created_at),
				snippet: row.content.replace(/\s+/g, " ").slice(0, 140),
				score: 1,
			}));
		}

		const whereExtra = filters.length > 0 ? `AND ${filters.join(" AND ")}` : "";
		const candidateLimit = Math.min(limit * 4, 120);
		const rows = this.db
			.prepare(
				`SELECT e.*,
				        bm25(entries_fts, 4.0, 1.5, 3.0, 2.0, 1.0) AS bm25_rank,
				        snippet(entries_fts, 1, '[', ']', '...', 18) AS snippet
				 FROM entries_fts
				 JOIN entries e ON entries_fts.rowid = e.id
				 WHERE entries_fts MATCH ? ${whereExtra}
				 ORDER BY bm25_rank ASC
				 LIMIT ?`,
			)
			.all(ftsQuery, ...params, candidateLimit) as unknown as RawSearchRow[];

		if (rows.length === 0) return [];

		// Normalize BM25 (more negative = better in SQLite FTS5) into [0, 1].
		const rawStrengths = rows.map((r) => Math.max(0, -Number(r.bm25_rank)));
		const maxStrength = Math.max(...rawStrengths, 0.0001);

		const scored: MemoryIndexRow[] = rows.map((row, idx) => {
			const lexical = rawStrengths[idx] / maxStrength;
			const ageMs = Math.max(0, now - Number(row.created_at));
			const recency = Math.exp((-Math.LN2 * ageMs) / HALF_LIFE_MS);
			const projectBoost = opts.project && row.project === opts.project ? 0.15 : 0;
			const score = Number((lexical * 0.75 + recency * 0.15 + projectBoost).toFixed(3));
			return {
				id: Number(row.id),
				kind: row.kind as MemoryKind,
				title: row.title,
				project: row.project,
				sourceFile: row.source_file,
				tags: parseCsvList(row.tags),
				tokenEst: Number(row.token_est),
				createdAt: Number(row.created_at),
				snippet: (row.snippet || row.content.slice(0, 140)).replace(/\s+/g, " ").trim(),
				score,
			};
		});

		scored.sort((a, b) => b.score - a.score || b.createdAt - a.createdAt);
		return scored.slice(0, limit);
	}

	/**
	 * Layer 2 progressive disclosure: chronological neighborhood around an anchor ID.
	 */
	timeline(anchorId: number, before = 3, after = 3): MemoryIndexRow[] {
		const anchor = this.db.prepare("SELECT * FROM entries WHERE id = ?").get(anchorId) as RawEntryRow | undefined;
		if (!anchor) return [];

		const b = Math.max(0, Math.min(before, 20));
		const a = Math.max(0, Math.min(after, 20));

		const earlier = this.db
			.prepare(
				`SELECT * FROM entries
				 WHERE created_at < ? OR (created_at = ? AND id < ?)
				 ORDER BY created_at DESC, id DESC LIMIT ?`,
			)
			.all(anchor.created_at, anchor.created_at, anchor.id, b) as unknown as RawEntryRow[];

		const later = this.db
			.prepare(
				`SELECT * FROM entries
				 WHERE created_at > ? OR (created_at = ? AND id > ?)
				 ORDER BY created_at ASC, id ASC LIMIT ?`,
			)
			.all(anchor.created_at, anchor.created_at, anchor.id, a) as unknown as RawEntryRow[];

		const ordered = [...earlier.reverse(), anchor, ...later];
		return ordered.map((row) => ({
			id: Number(row.id),
			kind: row.kind as MemoryKind,
			title: row.title,
			project: row.project,
			sourceFile: row.source_file,
			tags: parseCsvList(row.tags),
			tokenEst: Number(row.token_est),
			createdAt: Number(row.created_at),
			snippet: row.content.replace(/\s+/g, " ").slice(0, 140),
			score: Number(row.id) === anchorId ? 1 : 0.5,
		}));
	}

	/**
	 * Layer 3 progressive disclosure: fetch full bodies for explicitly selected IDs only.
	 */
	getByIds(ids: number[]): MemoryEntry[] {
		const uniqueIds = [...new Set(ids.filter((id) => Number.isInteger(id) && id > 0))].slice(0, 25);
		if (uniqueIds.length === 0) return [];
		const placeholders = uniqueIds.map(() => "?").join(", ");
		const rows = this.db
			.prepare(`SELECT * FROM entries WHERE id IN (${placeholders})`)
			.all(...uniqueIds) as unknown as RawEntryRow[];
		const byId = new Map<number, MemoryEntry>();
		for (const row of rows) {
			const entry = rowToEntry(row);
			byId.set(entry.id, entry);
		}
		return uniqueIds.map((id) => byId.get(id)).filter((e): e is MemoryEntry => e !== undefined);
	}

	/**
	 * Store raw bytes in the content-addressed CCR store (after `<private>` stripping).
	 */
	putBlob(content: string, label = ""): { hash: string; bytes: number } | null {
		const clean = stripPrivateTags(content);
		if (!clean) return null;
		const hash = sha256Short(clean);
		const bytes = Buffer.byteLength(clean, "utf8");
		this.db
			.prepare(
				`INSERT OR IGNORE INTO ccr_blobs (hash, label, content, bytes, created_at)
				 VALUES (?, ?, ?, ?, ?)`,
			)
			.run(hash, label.slice(0, 120), clean, bytes, Date.now());
		return { hash, bytes };
	}

	/**
	 * Retrieve a previously compacted payload by its CCR hash.
	 */
	getBlob(hash: string): CcrBlobRecord | null {
		const normalized = hash.trim().toLowerCase();
		if (!normalized) return null;
		const row = this.db
			.prepare("SELECT hash, label, content, bytes, created_at FROM ccr_blobs WHERE hash = ? LIMIT 1")
			.get(normalized) as
			| { hash: string; label: string; content: string; bytes: number; created_at: number }
			| undefined;
		if (!row) return null;
		return {
			hash: row.hash,
			label: row.label,
			content: row.content,
			bytes: Number(row.bytes),
			createdAt: Number(row.created_at),
		};
	}

	/**
	 * Prune old auto-captured observations and CCR blobs older than `keepDays`.
	 * Curated Markdown entries are never pruned.
	 */
	pruneOld(keepDays: number): { prunedObservations: number; prunedBlobs: number } {
		const cutoff = Date.now() - Math.max(1, keepDays) * 24 * 60 * 60 * 1000;
		const obs = this.db
			.prepare("DELETE FROM entries WHERE kind = 'observation' AND source_file = '' AND created_at < ?")
			.run(cutoff);
		const blobs = this.db.prepare("DELETE FROM ccr_blobs WHERE created_at < ?").run(cutoff);
		return {
			prunedObservations: Number(obs.changes),
			prunedBlobs: Number(blobs.changes),
		};
	}

	stats(): MemoryStoreStats {
		const entryCounts = this.db
			.prepare(
				`SELECT
					COUNT(*) AS total,
					SUM(CASE WHEN kind = 'observation' THEN 1 ELSE 0 END) AS obs
				 FROM entries`,
			)
			.get() as { total: number; obs: number | null };
		const blobCounts = this.db
			.prepare("SELECT COUNT(*) AS count, COALESCE(SUM(bytes), 0) AS bytes FROM ccr_blobs")
			.get() as { count: number; bytes: number };
		const totalEntries = Number(entryCounts.total ?? 0);
		const observations = Number(entryCounts.obs ?? 0);
		return {
			totalEntries,
			observations,
			curatedEntries: totalEntries - observations,
			ccrBlobs: Number(blobCounts.count ?? 0),
			ccrBytes: Number(blobCounts.bytes ?? 0),
		};
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.db.close();
	}
}
