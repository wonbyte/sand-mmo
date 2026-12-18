import {
	CHUNK_SIZE,
	cellIndex,
	isValidCell,
	isValidGrid,
	isValidGridSize,
	isValidMaterial,
	MATERIALS,
	type Material,
} from "./grid.ts";
import type { CellDiff } from "./protocol.ts";

// Cardinal neighbor directions along which particles can cross a chunk seam.
export type SeamDirection = "N" | "S" | "E" | "W";

// All four cardinal directions in canonical order.
export const SEAM_DIRECTIONS: readonly SeamDirection[] = ["N", "S", "E", "W"];

// 1-cell-thick ghost border strips observed from neighboring chunks (each length === size).
// `undefined` means the neighbor strip is unknown/solid-walled (no cross-seam flow on that edge).
export interface GhostBorders {
	// Top row (y = 0) of the chunk directly below `(cx, cy + 1)` — consulted when particles fall out the south edge.
	readonly south?: Uint8Array;
	// Rightmost column (x = size - 1) of the chunk to the west `(cx - 1, cy)` — consulted for west-edge water spread.
	readonly west?: Uint8Array;
	// Leftmost column (x = 0) of the chunk to the east `(cx + 1, cy)` — consulted for east-edge water spread.
	readonly east?: Uint8Array;
}

// A single particle crossing from a sender chunk into a neighbor chunk.
export interface BorderParticle {
	// Sender's local origin cell `(srcX, srcY)` so the sender can restore it if rejected.
	readonly srcX: number;
	readonly srcY: number;
	// Receiver's local destination cell `(dstX, dstY)` on the receiving chunk's border.
	readonly dstX: number;
	readonly dstY: number;
	// Non-empty movable material being handed off (SAND or WATER).
	readonly material: Material;
}

// Idempotent batched RPC payload sent from one ChunkDO to an adjacent ChunkDO.
export interface BorderBatch {
	// Canonical sender identifier (e.g. "chunk:0:0") for idempotency keying.
	readonly fromChunk: string;
	// Monotonic strictly positive sequence number assigned by the sender per neighbor.
	readonly batchSeq: number;
	// Target neighbor chunk coordinates.
	readonly toCx: number;
	readonly toCy: number;
	// Particles attempting to cross the seam in this batch.
	readonly particles: readonly BorderParticle[];
}

// Idempotent receipt returned by `ingestBorderBatch` so the sender can recover blocked particles.
export interface BorderReceipt {
	// Echoed sender identifier for verification.
	readonly fromChunk: string;
	// Echoed monotonic sequence number.
	readonly batchSeq: number;
	// Count of particles accepted and placed onto the receiver's grid.
	readonly acceptedCount: number;
	// Particles whose destination cell was blocked on the receiver and must be restored by the sender.
	readonly rejected: readonly BorderParticle[];
	// Receiver's freshly updated border strip facing back toward the sender (1 cell thick, length === size).
	readonly neighborStrip: Uint8Array;
}

// Result of pure `ingestBorderBatchPure` on the receiving chunk.
export interface IngestResult {
	// Brand-new Uint8Array grid for the receiver (never aliases input `grid`).
	readonly nextGrid: Uint8Array;
	// Minimal CellDiff list for broadcasting accepted particles to WebSocket clients.
	readonly diffs: readonly CellDiff[];
	// Idempotent receipt to cache and return to the sender.
	readonly receipt: BorderReceipt;
	// Whether this call was a duplicate retry served from the idempotency cache (true = pure no-op).
	readonly deduplicated: boolean;
}

// Result of pure `reconcileRejectedParticles` on the sending chunk.
export interface ReconcileResult {
	// Brand-new Uint8Array grid for the sender with rejected particles restored where possible.
	readonly nextGrid: Uint8Array;
	// Diffs for any cells restored onto the sender's grid.
	readonly diffs: readonly CellDiff[];
	// Any rejected particles whose original cell was already occupied and remain pending retry/fallback.
	readonly stillPending: readonly BorderParticle[];
}

/**
 * Extracts a 1-cell-thick edge strip (length === `size`) from `grid` along the requested side.
 * Returns a brand-new detached Uint8Array so callers cannot alias internal grid memory (INV-BOUNDS).
 *
 * @requires isValidGrid(grid, size)
 * @ensures returned Uint8Array has length === size and contains the exact border cells in canonical order
 */
export function extractEdgeStrip(
	grid: Uint8Array,
	edge: SeamDirection,
	size: number = CHUNK_SIZE,
): Uint8Array {
	if (!isValidGrid(grid, size)) {
		throw new RangeError(`Invalid grid for size ${String(size)}`);
	}

	// Allocate a fresh 1D strip of length `size`.
	const strip = new Uint8Array(size);

	if (edge === "N") {
		// Top row: y = 0, x = 0..size-1.
		for (let x = 0; x < size; x += 1) {
			strip[x] = grid[x] ?? MATERIALS.EMPTY;
		}
		return strip;
	}

	if (edge === "S") {
		// Bottom row: y = size - 1, x = 0..size-1.
		const rowStart = (size - 1) * size;
		for (let x = 0; x < size; x += 1) {
			strip[x] = grid[rowStart + x] ?? MATERIALS.EMPTY;
		}
		return strip;
	}

	if (edge === "W") {
		// Leftmost column: x = 0, y = 0..size-1.
		for (let y = 0; y < size; y += 1) {
			strip[y] = grid[y * size] ?? MATERIALS.EMPTY;
		}
		return strip;
	}

	// edge === "E": rightmost column: x = size - 1, y = 0..size-1.
	for (let y = 0; y < size; y += 1) {
		strip[y] = grid[y * size + (size - 1)] ?? MATERIALS.EMPTY;
	}
	return strip;
}

/**
 * Returns the opposite cardinal edge (e.g., if sender sends across "S", receiver's facing edge is "N").
 */
export function oppositeEdge(edge: SeamDirection): SeamDirection {
	switch (edge) {
		case "N":
			return "S";
		case "S":
			return "N";
		case "E":
			return "W";
		case "W":
			return "E";
	}
}

/**
 * Computes the canonical idempotency key for a `(fromChunk, batchSeq)` pair.
 *
 * @requires fromChunk is non-empty and batchSeq is a positive safe integer
 * @ensures returns "${fromChunk}#${batchSeq}"
 */
export function batchIdempotencyKey(
	fromChunk: string,
	batchSeq: number,
): string {
	if (
		fromChunk.length === 0 ||
		!Number.isSafeInteger(batchSeq) ||
		batchSeq < 1
	) {
		throw new RangeError(
			`Invalid batch idempotency key: (${fromChunk}, ${String(batchSeq)})`,
		);
	}
	return `${fromChunk}#${batchSeq}`;
}

/**
 * Runtime validation guard for an incoming BorderBatch over RPC (INV-BOUNDS).
 * Ensures every coordinate lies in `[0, size - 1]` and every material is a valid movable material.
 */
export function isValidBorderBatch(
	batch: BorderBatch,
	size: number = CHUNK_SIZE,
): boolean {
	if (
		!isValidGridSize(size) ||
		typeof batch.fromChunk !== "string" ||
		batch.fromChunk.length === 0 ||
		!Number.isSafeInteger(batch.batchSeq) ||
		batch.batchSeq < 1 ||
		!Number.isSafeInteger(batch.toCx) ||
		!Number.isSafeInteger(batch.toCy) ||
		!Array.isArray(batch.particles)
	) {
		return false;
	}

	for (const p of batch.particles) {
		if (
			!isValidCell(p.srcX, p.srcY, size) ||
			!isValidCell(p.dstX, p.dstY, size) ||
			!isValidMaterial(p.material) ||
			p.material === MATERIALS.EMPTY ||
			p.material === MATERIALS.STONE
		) {
			return false;
		}
	}
	return true;
}

/**
 * Pure receiver-side seam ingestion with idempotency cache (INV-SEAM & INV-MASS).
 *
 * - If `(fromChunk, batchSeq)` already exists in `receiptCache`, this is a pure no-op:
 *   the grid is untouched and the exact cached receipt (with fresh neighborStrip copy) is returned.
 * - Otherwise, for each particle in `batch.particles`:
 *   - If `nextGrid[dst]` is `EMPTY`, place `particle.material` there and record a `CellDiff`.
 *   - Otherwise (blocked by STONE, SAND, WATER, or an earlier particle in the same batch),
 *     push the particle into `rejected[]` so the sender restores it with zero mass loss.
 *
 * @requires isValidGrid(grid, size) and isValidBorderBatch(batch, size)
 * @ensures
 *   - `grid` is never mutated
 *   - Re-delivering the same `(fromChunk, batchSeq)` is a pure no-op returning identical receipt (INV-SEAM)
 *   - `acceptedCount + rejected.length === batch.particles.length` (INV-MASS)
 */
export function ingestBorderBatchPure(
	grid: Uint8Array,
	batch: BorderBatch,
	facingEdge: SeamDirection,
	receiptCache: ReadonlyMap<string, BorderReceipt>,
	size: number = CHUNK_SIZE,
): IngestResult {
	if (!isValidGrid(grid, size)) {
		throw new RangeError(`Invalid receiver grid for size ${String(size)}`);
	}
	if (!isValidBorderBatch(batch, size)) {
		throw new RangeError("Invalid BorderBatch payload");
	}

	const key = batchIdempotencyKey(batch.fromChunk, batch.batchSeq);
	const cached = receiptCache.get(key);

	// Idempotent duplicate retry: do not mutate grid or duplicate particles; return exact prior receipt.
	if (cached !== undefined) {
		return {
			nextGrid: new Uint8Array(grid),
			diffs: [],
			receipt: {
				...cached,
				neighborStrip: new Uint8Array(cached.neighborStrip),
			},
			deduplicated: true,
		};
	}

	// Clone receiver grid so input remains pure and isolated.
	const nextGrid = new Uint8Array(grid);
	const diffs: CellDiff[] = [];
	const rejected: BorderParticle[] = [];
	let acceptedCount = 0;

	for (const particle of batch.particles) {
		const dstIdx = cellIndex(particle.dstX, particle.dstY, size);
		// Accept only into an EMPTY cell so we never overwrite or destroy existing mass.
		if (nextGrid[dstIdx] === MATERIALS.EMPTY) {
			nextGrid[dstIdx] = particle.material;
			diffs.push({ index: dstIdx, material: particle.material });
			acceptedCount += 1;
		} else {
			// Destination is occupied: reject back to sender so INV-MASS holds unconditionally.
			rejected.push(particle);
		}
	}

	// Extract our updated border strip facing the sender so its ghost cache stays fresh.
	const neighborStrip = extractEdgeStrip(nextGrid, facingEdge, size);

	const receipt: BorderReceipt = {
		fromChunk: batch.fromChunk,
		batchSeq: batch.batchSeq,
		acceptedCount,
		rejected,
		neighborStrip,
	};

	return {
		nextGrid,
		diffs,
		receipt,
		deduplicated: false,
	};
}

/**
 * Pure sender-side recovery for rejected seam particles (INV-SEAM & INV-MASS).
 *
 * For each rejected particle:
 * 1. First attempts to restore it to its exact origin cell `(srcX, srcY)` if that cell is EMPTY.
 * 2. If `(srcX, srcY)` was concurrently filled while the RPC was in flight, searches nearby cells
 *    in the same chunk (upward / adjacent) for an EMPTY fallback cell so the particle is not lost.
 * 3. If the entire chunk is completely full (no EMPTY cell exists), returns it in `stillPending`
 *    so the caller retains explicit accounting of the particle (zero silent mass loss).
 *
 * @requires isValidGrid(grid, size)
 * @ensures
 *   - `grid` is never mutated
 *   - Every rejected particle is either restored onto `nextGrid` (1 cell gained) or kept in `stillPending`
 */
export function reconcileRejectedParticles(
	grid: Uint8Array,
	rejected: readonly BorderParticle[],
	size: number = CHUNK_SIZE,
): ReconcileResult {
	if (!isValidGrid(grid, size)) {
		throw new RangeError(`Invalid sender grid for size ${String(size)}`);
	}

	const nextGrid = new Uint8Array(grid);
	const diffs: CellDiff[] = [];
	const stillPending: BorderParticle[] = [];

	for (const particle of rejected) {
		if (
			!isValidCell(particle.srcX, particle.srcY, size) ||
			!isValidMaterial(particle.material)
		) {
			stillPending.push(particle);
			continue;
		}

		const srcIdx = cellIndex(particle.srcX, particle.srcY, size);
		if (nextGrid[srcIdx] === MATERIALS.EMPTY) {
			nextGrid[srcIdx] = particle.material;
			diffs.push({ index: srcIdx, material: particle.material });
			continue;
		}

		// Origin cell was concurrently filled; find the nearest EMPTY cell in the chunk so mass is conserved.
		let restoredIdx = -1;
		let bestDist = Number.POSITIVE_INFINITY;
		for (let y = 0; y < size; y += 1) {
			for (let x = 0; x < size; x += 1) {
				const idx = y * size + x;
				if (nextGrid[idx] === MATERIALS.EMPTY) {
					const dist =
						Math.abs(x - particle.srcX) + Math.abs(y - particle.srcY);
					if (dist < bestDist) {
						bestDist = dist;
						restoredIdx = idx;
					}
				}
			}
		}

		if (restoredIdx !== -1) {
			nextGrid[restoredIdx] = particle.material;
			diffs.push({ index: restoredIdx, material: particle.material });
		} else {
			stillPending.push(particle);
		}
	}

	return { nextGrid, diffs, stillPending };
}
