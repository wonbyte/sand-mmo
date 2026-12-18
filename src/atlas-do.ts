import { DurableObject } from "cloudflare:workers";
import {
	ATLAS_THUMB_SIZE,
	type ChunkSummary,
	selectFrontierSpawn,
} from "./atlas.ts";
import {
	isValidMaterial,
	MATERIALS,
	type Material,
	toArrayBuffer,
} from "./grid.ts";

// Wire-friendly JSON representation of a chunk summary returned by GET /api/atlas.
export interface AtlasChunkDTO {
	readonly cx: number;
	readonly cy: number;
	readonly nonEmptyCells: number;
	readonly dominantMaterial: Material;
	readonly activePlayers: number;
	readonly updatedMs: number;
	// 64 integers (8x8 downsampled preview) for direct canvas rendering in the minimap.
	readonly thumb: readonly number[];
}

// SQLite row shape for `atlas_chunks`.
interface AtlasRow {
	cx?: unknown;
	cy?: unknown;
	non_empty?: unknown;
	dominant_mat?: unknown;
	thumb_blob?: unknown;
	active_players?: unknown;
	updated_ms?: unknown;
}

/**
 * WorldAtlasDO is the optional, low-traffic global minimap & frontier spawn coordinator.
 * It NEVER sits in the hot 20 Hz physics loop: individual ChunkDOs push tiny 64-byte
 * thumbnails here infrequently (on checkpoint / idle transition), and browsers poll
 * GET /api/atlas to draw the live world map and jump to active builds.
 */
export class WorldAtlasDO extends DurableObject<Env> {
	// In-RAM map of chunk summaries keyed by "${cx},${cy}".
	private readonly summaries = new Map<string, ChunkSummary>();

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);

		// Hydrate persisted chunk summaries from co-located SQLite before serving requests.
		ctx.blockConcurrencyWhile(async () => {
			ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS atlas_chunks (
          chunk_key TEXT PRIMARY KEY,
          cx INTEGER NOT NULL,
          cy INTEGER NOT NULL,
          non_empty INTEGER NOT NULL,
          dominant_mat INTEGER NOT NULL,
          thumb_blob BLOB NOT NULL,
          active_players INTEGER NOT NULL,
          updated_ms INTEGER NOT NULL
        )
      `);

			const rows = ctx.storage.sql
				.exec(
					"SELECT cx, cy, non_empty, dominant_mat, thumb_blob, active_players, updated_ms FROM atlas_chunks",
				)
				.toArray() as AtlasRow[];

			const expectedThumbBytes = ATLAS_THUMB_SIZE * ATLAS_THUMB_SIZE;
			for (const row of rows) {
				if (
					typeof row.cx === "number" &&
					typeof row.cy === "number" &&
					typeof row.non_empty === "number" &&
					typeof row.dominant_mat === "number" &&
					isValidMaterial(row.dominant_mat) &&
					row.thumb_blob instanceof ArrayBuffer &&
					row.thumb_blob.byteLength === expectedThumbBytes &&
					typeof row.active_players === "number" &&
					typeof row.updated_ms === "number"
				) {
					const key = `${row.cx},${row.cy}`;
					this.summaries.set(key, {
						cx: row.cx,
						cy: row.cy,
						nonEmptyCells: row.non_empty,
						dominantMaterial: row.dominant_mat,
						thumb: new Uint8Array(row.thumb_blob),
						activePlayers: row.active_players,
						updatedMs: row.updated_ms,
					});
				}
			}
		});
	}

	/**
	 * RPC method invoked infrequently by a ChunkDO to publish its latest 8x8 summary.
	 */
	reportChunkSummary(summary: ChunkSummary): void {
		const expectedThumbBytes = ATLAS_THUMB_SIZE * ATLAS_THUMB_SIZE;
		if (
			!Number.isSafeInteger(summary.cx) ||
			!Number.isSafeInteger(summary.cy) ||
			!Number.isInteger(summary.nonEmptyCells) ||
			summary.nonEmptyCells < 0 ||
			!isValidMaterial(summary.dominantMaterial) ||
			summary.thumb.byteLength !== expectedThumbBytes ||
			!Number.isInteger(summary.activePlayers) ||
			summary.activePlayers < 0
		) {
			return;
		}

		const key = `${summary.cx},${summary.cy}`;

		// Prune empty chunks with zero active players from RAM and SQLite so the atlas stays bounded.
		if (summary.nonEmptyCells === 0 && summary.activePlayers === 0) {
			this.summaries.delete(key);
			this.ctx.storage.sql.exec(
				"DELETE FROM atlas_chunks WHERE chunk_key = ?",
				key,
			);
			return;
		}

		const isolatedThumb = new Uint8Array(summary.thumb);
		const stored: ChunkSummary = {
			...summary,
			thumb: isolatedThumb,
		};
		this.summaries.set(key, stored);

		// Persist atomically to SQLite so the minimap survives restarts.
		this.ctx.storage.sql.exec(
			`INSERT INTO atlas_chunks (chunk_key, cx, cy, non_empty, dominant_mat, thumb_blob, active_players, updated_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(chunk_key) DO UPDATE SET
         non_empty = excluded.non_empty,
         dominant_mat = excluded.dominant_mat,
         thumb_blob = excluded.thumb_blob,
         active_players = excluded.active_players,
         updated_ms = excluded.updated_ms`,
			key,
			stored.cx,
			stored.cy,
			stored.nonEmptyCells,
			stored.dominantMaterial,
			toArrayBuffer(isolatedThumb),
			stored.activePlayers,
			stored.updatedMs,
		);
	}

	/**
	 * RPC method: returns all known chunk summaries plus the recommended frontier spawn coordinate.
	 */
	getAtlasSnapshot(): {
		readonly chunks: readonly AtlasChunkDTO[];
		readonly spawn: { readonly cx: number; readonly cy: number };
	} {
		const list = [...this.summaries.values()];
		const spawn = selectFrontierSpawn(list);

		const chunks: AtlasChunkDTO[] = list
			.filter((s) => s.nonEmptyCells > 0 || s.activePlayers > 0)
			.map((s) => ({
				cx: s.cx,
				cy: s.cy,
				nonEmptyCells: s.nonEmptyCells,
				dominantMaterial: s.dominantMaterial,
				activePlayers: s.activePlayers,
				updatedMs: s.updatedMs,
				thumb: [...s.thumb].map((b) =>
					isValidMaterial(b) ? b : MATERIALS.EMPTY,
				),
			}));

		return { chunks, spawn };
	}
}
