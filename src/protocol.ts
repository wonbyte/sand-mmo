import {
	CHUNK_SIZE,
	cellIndex,
	gridCellCount,
	isValidGrid,
	isValidGridSize,
	isValidMaterial,
	type Material,
} from "./grid.ts";

// Each binary cell diff occupies exactly 3 bytes: [idxHi, idxLo, material].
export const DIFF_BYTES_PER_ENTRY = 3;

// Maximum 16-bit cell index encodable in two big-endian bytes (0..65535; 64x64 only uses 0..4095).
export const MAX_ENCODABLE_CELL_INDEX = 0xffff;

// Wire message type prefixes for binary WebSocket frames sent from ChunkDO -> browser client.
export const WS_FRAME_TYPES = {
	// Full chunk snapshot: [0x01, ...gridBytes (size * size bytes)].
	SNAPSHOT: 1,
	// Incremental cell diffs: [0x02, ...3-byte diff tuples].
	DIFFS: 2,
} as const;

// A single cell mutation from one tick or player paint command.
export interface CellDiff {
	// Flat row-major index (y * size + x) in [0, size * size - 1].
	readonly index: number;
	// New material byte written at `index`.
	readonly material: Material;
}

// Validated client -> server JSON WebSocket command union.
export type ClientCommand =
	| {
			readonly type: "paint";
			readonly x: number;
			readonly y: number;
			readonly material: Material;
	  }
	| {
			readonly type: "clear";
	  }
	| {
			readonly type: "cursor";
			readonly x: number;
			readonly y: number;
			readonly material: Material;
	  };

/**
 * Encodes an array of CellDiff entries into a compact binary Uint8Array using 3 bytes per diff:
 *   byte 0: high 8 bits of index (index >> 8)
 *   byte 1: low  8 bits of index (index & 0xff)
 *   byte 2: material ID byte
 *
 * @requires every diff has integer index in [0, min(size * size - 1, 65535)] and valid Material
 * @ensures returns a new Uint8Array of length diffs.length * 3 with lossless round-trip via decodeDiffs (INV-SYNC)
 */
export function encodeDiffs(
	diffs: readonly CellDiff[],
	size: number = CHUNK_SIZE,
): Uint8Array {
	// Validate grid size and compute the exclusive upper bound on valid flat cell indices.
	const totalCells = gridCellCount(size);
	const maxIndex = Math.min(totalCells - 1, MAX_ENCODABLE_CELL_INDEX);

	// Allocate one contiguous buffer sized to exactly 3 bytes per diff entry.
	const out = new Uint8Array(diffs.length * DIFF_BYTES_PER_ENTRY);

	// Pack each diff into its 3-byte big-endian slot.
	for (let i = 0; i < diffs.length; i += 1) {
		const diff = diffs[i];
		if (diff === undefined) {
			throw new RangeError(`Missing diff entry at position ${String(i)}`);
		}

		// Enforce INV-BOUNDS so out-of-range indices or invalid material bytes can never hit the wire.
		if (
			!Number.isInteger(diff.index) ||
			diff.index < 0 ||
			diff.index > maxIndex
		) {
			throw new RangeError(
				`Diff index ${String(diff.index)} out of bounds [0, ${String(maxIndex)}]`,
			);
		}
		if (!isValidMaterial(diff.material)) {
			throw new RangeError(`Invalid diff material: ${String(diff.material)}`);
		}

		// Compute the starting byte offset for entry `i` (0, 3, 6, ...).
		const offset = i * DIFF_BYTES_PER_ENTRY;
		// Store the upper 8 bits of the 16-bit index in byte 0.
		out[offset] = (diff.index >>> 8) & 0xff;
		// Store the lower 8 bits of the 16-bit index in byte 1.
		out[offset + 1] = diff.index & 0xff;
		// Store the 1-byte material ID in byte 2.
		out[offset + 2] = diff.material;
	}

	// Return the freshly allocated packed diff buffer.
	return out;
}

/**
 * Decodes a 3-byte-per-entry binary diff buffer back into an array of validated CellDiff objects.
 *
 * @requires bytes.byteLength is a multiple of 3, every decoded index < size * size, and every material is valid
 * @ensures decodeDiffs(encodeDiffs(diffs, size), size) deep-equals diffs (INV-SYNC)
 */
export function decodeDiffs(
	bytes: Uint8Array,
	size: number = CHUNK_SIZE,
): CellDiff[] {
	// Validate grid size and compute total valid cell count.
	const totalCells = gridCellCount(size);

	// Reject truncated or misaligned buffers whose byte length is not a multiple of 3.
	if (bytes.byteLength % DIFF_BYTES_PER_ENTRY !== 0) {
		throw new RangeError(
			`Diff buffer length ${String(bytes.byteLength)} is not a multiple of ${String(DIFF_BYTES_PER_ENTRY)}`,
		);
	}

	// Calculate how many 3-byte diff records are packed into `bytes`.
	const count = bytes.byteLength / DIFF_BYTES_PER_ENTRY;
	const diffs: CellDiff[] = [];

	// Unpack each 3-byte big-endian record and validate against INV-BOUNDS.
	for (let i = 0; i < count; i += 1) {
		const offset = i * DIFF_BYTES_PER_ENTRY;
		const hi = bytes[offset];
		const lo = bytes[offset + 1];
		const rawMat = bytes[offset + 2];

		if (hi === undefined || lo === undefined || rawMat === undefined) {
			throw new RangeError(
				`Truncated diff entry at byte offset ${String(offset)}`,
			);
		}

		// Reconstruct the 16-bit cell index from [idxHi, idxLo].
		const index = (hi << 8) | lo;
		if (index < 0 || index >= totalCells) {
			throw new RangeError(
				`Decoded diff index ${String(index)} out of bounds for size ${String(size)}`,
			);
		}
		if (!isValidMaterial(rawMat)) {
			throw new RangeError(`Decoded invalid material byte: ${String(rawMat)}`);
		}

		// Append the validated diff record.
		diffs.push({ index, material: rawMat });
	}

	// Return the decoded diff list in wire order.
	return diffs;
}

/**
 * Purely applies a sequence of CellDiffs onto `prevGrid` and returns a brand-new Uint8Array.
 * Never mutates `prevGrid`.
 *
 * @requires isValidGrid(prevGrid, size) and all diffs satisfy INV-BOUNDS
 * @ensures returned Uint8Array equals prevGrid with each diff applied in order (INV-SYNC)
 */
export function applyDiffs(
	prevGrid: Uint8Array,
	diffs: readonly CellDiff[],
	size: number = CHUNK_SIZE,
): Uint8Array {
	// Validate the base grid before cloning so invariants are preserved end-to-end.
	if (!isValidGrid(prevGrid, size)) {
		throw new RangeError(`Invalid base grid for size ${String(size)}`);
	}

	// Clone the base grid into a fresh Uint8Array so `prevGrid` remains untouched.
	const next = new Uint8Array(prevGrid);

	// Apply each validated diff entry onto the cloned buffer.
	for (let i = 0; i < diffs.length; i += 1) {
		const diff = diffs[i];
		if (diff === undefined) {
			throw new RangeError(`Missing diff entry at position ${String(i)}`);
		}
		if (
			!Number.isInteger(diff.index) ||
			diff.index < 0 ||
			diff.index >= next.length
		) {
			throw new RangeError(
				`Diff index ${String(diff.index)} out of bounds [0, ${String(next.length - 1)}]`,
			);
		}
		if (!isValidMaterial(diff.material)) {
			throw new RangeError(`Invalid diff material: ${String(diff.material)}`);
		}

		next[diff.index] = diff.material;
	}

	// Return the new grid state.
	return next;
}

/**
 * Packs a full chunk snapshot WebSocket frame: [WS_FRAME_TYPES.SNAPSHOT, ...grid].
 *
 * @requires isValidGrid(grid, size)
 * @ensures returns a new Uint8Array of length 1 + size * size
 */
export function encodeSnapshotFrame(
	grid: Uint8Array,
	size: number = CHUNK_SIZE,
): Uint8Array {
	// Validate grid integrity before serializing it onto the WebSocket.
	if (!isValidGrid(grid, size)) {
		throw new RangeError(`Invalid snapshot grid for size ${String(size)}`);
	}
	// Allocate 1 header byte plus the full grid byte length.
	const frame = new Uint8Array(1 + grid.byteLength);
	// Byte 0 tags this binary message as a full snapshot.
	frame[0] = WS_FRAME_TYPES.SNAPSHOT;
	// Copy all grid bytes immediately after the 1-byte header.
	frame.set(grid, 1);
	return frame;
}

/**
 * Packs an incremental diff WebSocket frame: [WS_FRAME_TYPES.DIFFS, ...encodeDiffs(diffs)].
 *
 * @requires all diffs are valid for `size`
 * @ensures returns a new Uint8Array of length 1 + diffs.length * 3
 */
export function encodeDiffsFrame(
	diffs: readonly CellDiff[],
	size: number = CHUNK_SIZE,
): Uint8Array {
	// Encode the 3-byte diff payload first so all entries are validated.
	const payload = encodeDiffs(diffs, size);
	// Allocate 1 header byte plus the packed diff payload.
	const frame = new Uint8Array(1 + payload.byteLength);
	// Byte 0 tags this binary message as an incremental diff batch.
	frame[0] = WS_FRAME_TYPES.DIFFS;
	// Copy the 3-byte diff tuples immediately after the header byte.
	frame.set(payload, 1);
	return frame;
}

/**
 * Validates and parses an untrusted JSON command received from a browser WebSocket.
 * Returns `null` if the message is malformed or violates INV-BOUNDS.
 *
 * @requires rawText is any UTF-8 string received from a WebSocket message event
 * @ensures returns a strictly typed ClientCommand or null (never throws)
 */
export function parseClientCommand(
	rawText: string,
	size: number = CHUNK_SIZE,
): ClientCommand | null {
	// Guard against invalid size parameter.
	if (!isValidGridSize(size)) {
		return null;
	}

	// Safely parse JSON without letting malformed client payloads crash the DO.
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawText);
	} catch {
		return null;
	}

	// Require a non-null plain object envelope.
	if (typeof parsed !== "object" || parsed === null) {
		return null;
	}

	const record = parsed as Record<string, unknown>;
	const type = record.type;

	// Handle `{ type: "clear" }`.
	if (type === "clear") {
		return { type: "clear" };
	}

	// Handle `{ type: "paint" | "cursor", x, y, material }` with full INV-BOUNDS validation.
	if (type === "paint" || type === "cursor") {
		const x = record.x;
		const y = record.y;
		const material = record.material;

		if (
			typeof x !== "number" ||
			typeof y !== "number" ||
			typeof material !== "number"
		) {
			return null;
		}

		// Validate coordinates and material ID before constructing the typed command.
		if (
			!Number.isInteger(x) ||
			!Number.isInteger(y) ||
			x < 0 ||
			x >= size ||
			y < 0 ||
			y >= size ||
			!isValidMaterial(material)
		) {
			return null;
		}

		// Sanity-check index computation via cellIndex (always valid after the check above).
		cellIndex(x, y, size);
		return { type, x, y, material };
	}

	// Reject any unknown command type.
	return null;
}
