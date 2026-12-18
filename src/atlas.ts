import {
	CHUNK_SIZE,
	isValidGrid,
	MATERIALS,
	MAX_MATERIAL,
	type Material,
} from "./grid.ts";

// Downsampled minimap thumbnail side length per chunk (8x8 = 64 bytes per chunk).
export const ATLAS_THUMB_SIZE = 8;

// Summary record reported infrequently by a ChunkDO to WorldAtlasDO (outside the hot physics loop).
export interface ChunkSummary {
	readonly cx: number;
	readonly cy: number;
	// Number of non-empty cells in the chunk (0..size*size).
	readonly nonEmptyCells: number;
	// Dominant non-empty material (SAND/WATER/STONE), or EMPTY if the chunk is blank.
	readonly dominantMaterial: Material;
	// Compact 8x8 downsampled preview (64 bytes, 1 byte per bucket) for the global minimap.
	readonly thumb: Uint8Array;
	// Active player count currently connected to this chunk.
	readonly activePlayers: number;
	// Timestamp (ms) of when this summary was generated.
	readonly updatedMs: number;
}

// Adaptive tick-rate bounds (milliseconds per physics tick).
export const MIN_TICK_INTERVAL_MS = 50; // 20 Hz peak rate
export const MAX_TICK_INTERVAL_MS = 200; // 5 Hz under heavy load

/**
 * Downsamples a `size x size` chunk grid into a compact `thumbSize x thumbSize` (default 8x8 = 64 bytes)
 * summary + non-empty cell count + dominant material. Pure and deterministic.
 *
 * @requires isValidGrid(grid, size), thumbSize >= 1 integer dividing `size` (or <= size)
 * @ensures
 *   - `thumb.byteLength === thumbSize * thumbSize`
 *   - every byte in `thumb` is a valid Material in [0..MAX_MATERIAL] (INV-BOUNDS)
 *   - `nonEmptyCells` equals the exact count of non-EMPTY cells in `grid`
 */
export function summarizeChunkGrid(
	cx: number,
	cy: number,
	grid: Uint8Array,
	activePlayers: number,
	updatedMs: number,
	size: number = CHUNK_SIZE,
	thumbSize: number = ATLAS_THUMB_SIZE,
): ChunkSummary {
	if (!Number.isSafeInteger(cx) || !Number.isSafeInteger(cy)) {
		throw new RangeError(
			`Invalid chunk coords: (${String(cx)}, ${String(cy)})`,
		);
	}
	if (!isValidGrid(grid, size)) {
		throw new RangeError(`Invalid grid for size ${String(size)}`);
	}
	if (
		!Number.isInteger(thumbSize) ||
		thumbSize < 1 ||
		thumbSize > size ||
		!Number.isInteger(activePlayers) ||
		activePlayers < 0 ||
		!Number.isFinite(updatedMs)
	) {
		throw new RangeError("Invalid chunk summary parameters");
	}

	const thumb = new Uint8Array(thumbSize * thumbSize);
	const globalCounts = new Array<number>(MAX_MATERIAL + 1).fill(0);
	let nonEmptyCells = 0;

	// Compute each downsampled bucket `(tx, ty)` by picking the most frequent non-empty material in its block.
	for (let ty = 0; ty < thumbSize; ty += 1) {
		const yStart = Math.floor((ty * size) / thumbSize);
		const yEnd = Math.floor(((ty + 1) * size) / thumbSize);

		for (let tx = 0; tx < thumbSize; tx += 1) {
			const xStart = Math.floor((tx * size) / thumbSize);
			const xEnd = Math.floor(((tx + 1) * size) / thumbSize);

			const bucketCounts = new Array<number>(MAX_MATERIAL + 1).fill(0);

			for (let y = yStart; y < yEnd; y += 1) {
				for (let x = xStart; x < xEnd; x += 1) {
					const mat = grid[y * size + x];
					if (mat !== undefined) {
						bucketCounts[mat] = (bucketCounts[mat] ?? 0) + 1;
						globalCounts[mat] = (globalCounts[mat] ?? 0) + 1;
						if (mat !== MATERIALS.EMPTY) {
							nonEmptyCells += 1;
						}
					}
				}
			}

			// Choose the dominant non-empty material in this bucket (ties broken deterministically by lowest ID).
			let bestMat: Material = MATERIALS.EMPTY;
			let bestCount = 0;
			for (let m = 1; m <= MAX_MATERIAL; m += 1) {
				const count = bucketCounts[m] ?? 0;
				if (count > bestCount) {
					bestCount = count;
					bestMat = m as Material;
				}
			}
			thumb[ty * thumbSize + tx] = bestMat;
		}
	}

	// Choose overall dominant non-empty material across the whole chunk.
	let dominantMaterial: Material = MATERIALS.EMPTY;
	let maxGlobalCount = 0;
	for (let m = 1; m <= MAX_MATERIAL; m += 1) {
		const count = globalCounts[m] ?? 0;
		if (count > maxGlobalCount) {
			maxGlobalCount = count;
			dominantMaterial = m as Material;
		}
	}

	return {
		cx,
		cy,
		nonEmptyCells,
		dominantMaterial,
		thumb,
		activePlayers,
		updatedMs,
	};
}

/**
 * Pure frontier spawn selector: chooses a clean, interesting chunk coordinate for a new player
 * so players spawn near active builds rather than in an empty void or stacked inside one overcrowded tile.
 *
 * Strategy:
 * - If no populated chunks exist yet, spawn at the world origin `(0, 0)`.
 * - Otherwise find the populated chunk (`nonEmptyCells > 0`) closest to the active frontier
 *   (highest `cx`, tie-broken by `cy` closest to 0) and return the adjacent east frontier `(cx + 1, cy)`
 *   if that chunk is crowded (`activePlayers >= 4`), or `(cx, cy)` itself so players meet each other!
 *
 * @requires summaries is any list of ChunkSummary records
 * @ensures returns a deterministic integer `{ cx, cy }` spawn coordinate
 */
export function selectFrontierSpawn(summaries: readonly ChunkSummary[]): {
	readonly cx: number;
	readonly cy: number;
} {
	const populated = summaries.filter((s) => s.nonEmptyCells > 0);
	if (populated.length === 0) {
		return { cx: 0, cy: 0 };
	}

	// Sort deterministically: most recently active / easternmost frontier first.
	const sorted = [...populated].sort((a, b) => {
		if (b.cx !== a.cx) return b.cx - a.cx;
		if (Math.abs(a.cy) !== Math.abs(b.cy))
			return Math.abs(a.cy) - Math.abs(b.cy);
		return a.cy - b.cy;
	});

	const frontier = sorted[0];
	if (frontier === undefined) {
		return { cx: 0, cy: 0 };
	}

	// If the frontier chunk already has >= 4 active players, step one tile east to expand the frontier.
	if (frontier.activePlayers >= 4) {
		return { cx: frontier.cx + 1, cy: frontier.cy };
	}
	return { cx: frontier.cx, cy: frontier.cy };
}

/**
 * Pure adaptive tick-rate backpressure controller (INV-TERMINATION / bounded CPU).
 * Computes the next tick delay in milliseconds based on:
 * - `lastTickWorkMs`: measured wall-clock duration of the previous `stepChunk` call
 * - `inFlightSeams`: number of unresolved outbound seam RPCs
 * - `activePlayers`: number of connected WebSockets receiving broadcasts
 *
 * @requires all arguments finite and >= 0
 * @ensures returnValue is an integer strictly clamped to [MIN_TICK_INTERVAL_MS, MAX_TICK_INTERVAL_MS]
 */
export function computeAdaptiveTickMs(
	lastTickWorkMs: number,
	inFlightSeams: number,
	activePlayers: number,
): number {
	if (
		!Number.isFinite(lastTickWorkMs) ||
		lastTickWorkMs < 0 ||
		!Number.isInteger(inFlightSeams) ||
		inFlightSeams < 0 ||
		!Number.isInteger(activePlayers) ||
		activePlayers < 0
	) {
		throw new RangeError("Invalid adaptive tick parameters");
	}

	// Start from the 20 Hz baseline (50 ms).
	let intervalMs = MIN_TICK_INTERVAL_MS;

	// Back off proportionally if CPU work exceeded 8 ms (keep CPU duty cycle <= ~16%).
	if (lastTickWorkMs > 8) {
		intervalMs = Math.max(intervalMs, Math.round(lastTickWorkMs * 6));
	}

	// Add gentle backpressure when outbound seam RPCs are queued so neighbor DOs aren't flooded.
	if (inFlightSeams > 2) {
		intervalMs += (inFlightSeams - 2) * 15;
	}

	// Add mild broadcast smoothing when > 10 players watch the same chunk simultaneously.
	if (activePlayers > 10) {
		intervalMs += Math.min(50, (activePlayers - 10) * 5);
	}

	// Clamp strictly to [MIN_TICK_INTERVAL_MS, MAX_TICK_INTERVAL_MS].
	return Math.max(
		MIN_TICK_INTERVAL_MS,
		Math.min(MAX_TICK_INTERVAL_MS, Math.round(intervalMs)),
	);
}
