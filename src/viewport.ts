import { CHUNK_SIZE, isValidGridSize } from "./grid.ts";

// Integer chunk coordinate pair identifying one tile in the infinite world.
export interface ChunkCoord {
	readonly cx: number;
	readonly cy: number;
}

// Result of decomposing a world cell (wx, wy) into its owning chunk (cx, cy) and local cell (lx, ly).
export interface WorldCellLocation {
	readonly cx: number;
	readonly cy: number;
	readonly lx: number;
	readonly ly: number;
}

// Pure subscription diff returned when the camera pans or resizes.
export interface SubscriptionDelta {
	// Chunks newly entering the visible rectangle that need a WebSocket opened.
	readonly toSubscribe: readonly ChunkCoord[];
	// Chunks that left the visible rectangle whose WebSockets should be closed.
	readonly toUnsubscribe: readonly ChunkCoord[];
}

/**
 * Formats a canonical Map/Set lookup key for chunk coordinates `(cx, cy)`.
 *
 * @requires Number.isSafeInteger(cx) && Number.isSafeInteger(cy)
 * @ensures returns "${cx},${cy}", bijective over integer coordinate pairs
 */
export function chunkKey(cx: number, cy: number): string {
	if (!Number.isSafeInteger(cx) || !Number.isSafeInteger(cy)) {
		throw new RangeError(
			`Invalid chunk coordinates: (${String(cx)}, ${String(cy)})`,
		);
	}
	return `${cx},${cy}`;
}

/**
 * Converts a continuous or integer world cell coordinate `(wx, wy)` into its owning
 * chunk `(cx, cy)` and strictly non-negative local cell `(lx, ly)` in `[0, size - 1]`.
 *
 * Uses mathematical floor division (`Math.floor`) so negative world coordinates tile
 * seamlessly without a double-zero seam at 0 (e.g., wx = -1 maps to cx = -1, lx = size - 1).
 *
 * @requires Number.isFinite(wx), Number.isFinite(wy), isValidGridSize(size)
 * @ensures
 *   - cx = Math.floor(Math.floor(wx) / size), cy = Math.floor(Math.floor(wy) / size)
 *   - 0 <= lx < size and 0 <= ly < size (INV-BOUNDS)
 *   - cx * size + lx === Math.floor(wx) and cy * size + ly === Math.floor(wy)
 */
export function worldCellToChunkLocal(
	wx: number,
	wy: number,
	size: number = CHUNK_SIZE,
): WorldCellLocation {
	if (!Number.isFinite(wx) || !Number.isFinite(wy)) {
		throw new RangeError(
			`World coordinates must be finite: (${String(wx)}, ${String(wy)})`,
		);
	}
	if (!isValidGridSize(size)) {
		throw new RangeError(`Invalid grid size: ${String(size)}`);
	}

	// Snap continuous coordinates to integer cell indices via floor (handles negatives cleanly).
	const cellX = Math.floor(wx);
	const cellY = Math.floor(wy);

	// Euclidean floor division gives the owning chunk index even for negative cells.
	const cx = Math.floor(cellX / size);
	const cy = Math.floor(cellY / size);

	// Remainder `cell - chunk * size` is guaranteed to lie in [0, size - 1].
	const lx = cellX - cx * size;
	const ly = cellY - cy * size;

	return { cx, cy, lx, ly };
}

/**
 * Inverse of `worldCellToChunkLocal`: maps `(cx, cy, lx, ly)` back to global integer `(wx, wy)`.
 *
 * @requires cx, cy are safe integers; 0 <= lx < size; 0 <= ly < size; isValidGridSize(size)
 * @ensures worldCellToChunkLocal(wx, wy, size) equals { cx, cy, lx, ly }
 */
export function chunkLocalToWorldCell(
	cx: number,
	cy: number,
	lx: number,
	ly: number,
	size: number = CHUNK_SIZE,
): { readonly wx: number; readonly wy: number } {
	if (
		!Number.isSafeInteger(cx) ||
		!Number.isSafeInteger(cy) ||
		!isValidGridSize(size) ||
		!Number.isInteger(lx) ||
		!Number.isInteger(ly) ||
		lx < 0 ||
		lx >= size ||
		ly < 0 ||
		ly >= size
	) {
		throw new RangeError("Invalid chunk/local coordinates");
	}
	return {
		wx: cx * size + lx,
		wy: cy * size + ly,
	};
}

/**
 * Computes the exact set of chunks overlapping a viewport rectangle in world-cell space:
 * `[cameraX, cameraX + viewCellsW)` horizontally and `[cameraY, cameraY + viewCellsH)` vertically,
 * optionally expanded by `marginChunks` tiles in every direction for smooth panning prefetch.
 *
 * @requires all inputs finite, viewCellsW > 0, viewCellsH > 0, marginChunks >= 0 integer, isValidGridSize(size)
 * @ensures returned list has no duplicates, sorted deterministically by (cy asc, cx asc)
 */
export function computeVisibleChunks(
	cameraX: number,
	cameraY: number,
	viewCellsW: number,
	viewCellsH: number,
	size: number = CHUNK_SIZE,
	marginChunks = 0,
): ChunkCoord[] {
	if (
		!Number.isFinite(cameraX) ||
		!Number.isFinite(cameraY) ||
		!Number.isFinite(viewCellsW) ||
		!Number.isFinite(viewCellsH) ||
		viewCellsW <= 0 ||
		viewCellsH <= 0 ||
		!isValidGridSize(size) ||
		!Number.isInteger(marginChunks) ||
		marginChunks < 0
	) {
		throw new RangeError("Invalid viewport parameters");
	}

	// Inclusive start chunk index: the tile containing the top-left corner of the viewport.
	const minCx = Math.floor(cameraX / size) - marginChunks;
	const minCy = Math.floor(cameraY / size) - marginChunks;

	// Inclusive end chunk index: use `Math.ceil(...) - 1` so an exact chunk boundary
	// (e.g. cameraX = 0, viewCellsW = 64 -> right edge = 64) does NOT pull in chunk cx = 1.
	const maxCx = Math.ceil((cameraX + viewCellsW) / size) - 1 + marginChunks;
	const maxCy = Math.ceil((cameraY + viewCellsH) / size) - 1 + marginChunks;

	const chunks: ChunkCoord[] = [];
	for (let cy = minCy; cy <= maxCy; cy += 1) {
		for (let cx = minCx; cx <= maxCx; cx += 1) {
			chunks.push({ cx, cy });
		}
	}
	return chunks;
}

/**
 * Computes the exact set difference between the currently subscribed chunk map and the
 * newly desired visible chunk list.
 *
 * @requires `current` maps `chunkKey(cx, cy)` -> `ChunkCoord`; `desired` has unique coords
 * @ensures
 *   - `toSubscribe` contains every coord in `desired` absent from `current`
 *   - `toUnsubscribe` contains every coord in `current` absent from `desired`
 *   - Applying `toSubscribe` and `toUnsubscribe` to `current` yields the exact `desired` set
 */
export function diffChunkSubscriptions(
	current: ReadonlyMap<string, ChunkCoord>,
	desired: readonly ChunkCoord[],
): SubscriptionDelta {
	// Build a fast lookup set of desired chunk keys.
	const desiredKeys = new Set<string>();
	const toSubscribe: ChunkCoord[] = [];

	for (const coord of desired) {
		const key = chunkKey(coord.cx, coord.cy);
		desiredKeys.add(key);
		// Any desired chunk not yet subscribed must be opened.
		if (!current.has(key)) {
			toSubscribe.push(coord);
		}
	}

	const toUnsubscribe: ChunkCoord[] = [];
	for (const [key, coord] of current.entries()) {
		// Any currently subscribed chunk no longer visible must be closed.
		if (!desiredKeys.has(key)) {
			toUnsubscribe.push(coord);
		}
	}

	return { toSubscribe, toUnsubscribe };
}
