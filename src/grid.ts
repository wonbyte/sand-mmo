// Side length of one production chunk in cells (64 x 64 = 4,096 cells).
export const CHUNK_SIZE = 64;

// Total number of cells (and bytes, at 1 byte per cell) in a default 64x64 chunk.
export const GRID_CELLS = CHUNK_SIZE * CHUNK_SIZE;

// Compact 1-byte material IDs stored directly in the chunk's Uint8Array grid.
export const MATERIALS = {
	EMPTY: 0,
	SAND: 1,
	WATER: 2,
	STONE: 3,
} as const;

// Narrow TypeScript union type representing the exact set of valid material IDs (0 | 1 | 2 | 3).
export type Material = (typeof MATERIALS)[keyof typeof MATERIALS];

// Highest valid material ID; every cell byte must satisfy 0 <= cell <= MAX_MATERIAL (INV-BOUNDS).
export const MAX_MATERIAL: Material = MATERIALS.STONE;

/**
 * Validates that a grid side length is a safe positive integer.
 *
 * @requires size is any finite or non-finite number
 * @ensures returns true iff size is a safe integer >= 1
 */
export function isValidGridSize(size: number): boolean {
	// Reject non-integers, NaN, Infinity, zero, negatives, and values beyond safe integer precision.
	return Number.isSafeInteger(size) && size >= 1;
}

/**
 * Computes the total cell count (size * size) for a square grid of side length `size`.
 *
 * @requires isValidGridSize(size)
 * @ensures returns size * size as a safe positive integer
 */
export function gridCellCount(size: number = CHUNK_SIZE): number {
	// Fail fast if a caller passes an invalid grid dimension so no corrupted buffer is allocated.
	if (!isValidGridSize(size)) {
		throw new RangeError(`Invalid grid size: ${String(size)}`);
	}
	// Multiply side length by itself to get the exact flat array length.
	return size * size;
}

/**
 * Allocates a fresh zero-initialized (all EMPTY) square grid buffer of length size * size.
 *
 * @requires isValidGridSize(size)
 * @ensures returns a new Uint8Array of length size * size filled with MATERIALS.EMPTY (0)
 */
export function createGrid(size: number = CHUNK_SIZE): Uint8Array {
	// Validate size and allocate a contiguous 1-byte-per-cell typed array initialized to 0.
	return new Uint8Array(gridCellCount(size));
}

/**
 * Checks whether (x, y) lies strictly inside a square grid of side length `size` (INV-BOUNDS).
 *
 * @requires size defaults to CHUNK_SIZE (64)
 * @ensures returns true iff isValidGridSize(size) && x, y are integers with 0 <= x < size && 0 <= y < size
 */
export function isValidCell(
	x: number,
	y: number,
	size: number = CHUNK_SIZE,
): boolean {
	// Reject invalid grid sizes first so bounds checks are always well-defined.
	if (!isValidGridSize(size)) {
		return false;
	}
	// Require exact integer coordinates within [0, size - 1] on both axes.
	return (
		Number.isInteger(x) &&
		Number.isInteger(y) &&
		x >= 0 &&
		x < size &&
		y >= 0 &&
		y < size
	);
}

/**
 * Runtime type guard checking whether a number is a valid Material ID in [EMPTY, MAX_MATERIAL] (INV-BOUNDS).
 *
 * @requires material is any number (e.g., parsed from untrusted JSON or a raw byte)
 * @ensures returns true iff material is an integer in [MATERIALS.EMPTY, MAX_MATERIAL]
 */
export function isValidMaterial(material: number): material is Material {
	// Ensure the value is a whole number within the closed interval [0, MAX_MATERIAL].
	return (
		Number.isInteger(material) &&
		material >= MATERIALS.EMPTY &&
		material <= MAX_MATERIAL
	);
}

/**
 * Converts 2D cell coordinates (x, y) into a 1D row-major flat byte index: y * size + x.
 *
 * @requires isValidCell(x, y, size)
 * @ensures 0 <= returnValue < size * size and cellIndex is bijective on [0, size)^2
 */
export function cellIndex(
	x: number,
	y: number,
	size: number = CHUNK_SIZE,
): number {
	// Enforce INV-BOUNDS before computing the flat index so out-of-bounds coordinates never wrap rows.
	if (!isValidCell(x, y, size)) {
		throw new RangeError(
			`Cell (${String(x)}, ${String(y)}) is out of bounds for size ${String(size)}`,
		);
	}
	// Row-major formula: skip `y` full rows of `size` cells, then advance `x` columns.
	return y * size + x;
}

/**
 * Checks whether every byte in `grid` is a valid Material ID and its length equals size * size (INV-BOUNDS).
 *
 * @requires size defaults to CHUNK_SIZE (64)
 * @ensures returns true iff grid.byteLength === size * size and every byte is in [EMPTY, MAX_MATERIAL]
 */
export function isValidGrid(
	grid: Uint8Array,
	size: number = CHUNK_SIZE,
): boolean {
	// Reject invalid dimensions or buffers whose byte length does not match size * size.
	if (!isValidGridSize(size) || grid.byteLength !== size * size) {
		return false;
	}
	// Scan every cell byte to guarantee no out-of-domain material ID ever enters the simulation.
	for (let i = 0; i < grid.length; i += 1) {
		const cell = grid[i];
		// With noUncheckedIndexedAccess, guard against undefined and verify the byte is a valid material.
		if (cell === undefined || !isValidMaterial(cell)) {
			return false;
		}
	}
	// All length and domain checks passed.
	return true;
}

/**
 * Builds the deterministic Durable Object name for chunk coordinates (cx, cy).
 *
 * @requires cx and cy are safe integers (negative coordinates are allowed for an infinite world)
 * @ensures returns "chunk:${cx}:${cy}" uniquely identifying the owning ChunkDO
 */
export function chunkName(cx: number, cy: number): string {
	// Reject non-integer or NaN/Infinity chunk coordinates so two inputs can never alias one DO name.
	if (!Number.isSafeInteger(cx) || !Number.isSafeInteger(cy)) {
		throw new RangeError(
			`Invalid chunk coordinates: (${String(cx)}, ${String(cy)})`,
		);
	}
	// Format the canonical deterministic name used with env.CHUNK.idFromName(...).
	return `chunk:${cx}:${cy}`;
}

/**
 * Copies a Uint8Array into a brand-new standalone ArrayBuffer of the exact same byte length.
 * Prevents aliasing of internal mutable memory or oversized backing buffers (INV-BOUNDS).
 *
 * @requires bytes is any Uint8Array (possibly a sub-view into a larger ArrayBuffer)
 * @ensures returned ArrayBuffer has byteLength === bytes.byteLength, identical bytes, and shares no memory with `bytes`
 */
export function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
	// Allocate a fresh, exact-sized ArrayBuffer that cannot alias `bytes.buffer`.
	const copy = new ArrayBuffer(bytes.byteLength);
	// Create a temporary Uint8Array view over the fresh buffer and bulk-copy all bytes into it.
	new Uint8Array(copy).set(bytes);
	// Return the detached, owned ArrayBuffer (safe for HTTP Response bodies and SQLite BLOB writes).
	return copy;
}
