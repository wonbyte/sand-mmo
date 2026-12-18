import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	CHUNK_SIZE,
	createGrid,
	MATERIALS,
	MAX_MATERIAL,
} from "../src/grid.ts";
import {
	applyDiffs,
	type CellDiff,
	DIFF_BYTES_PER_ENTRY,
	decodeDiffs,
	encodeDiffs,
	encodeDiffsFrame,
	encodeSnapshotFrame,
	parseClientCommand,
	WS_FRAME_TYPES,
} from "../src/protocol.ts";

describe("3-byte binary diff codec bijection (INV-SYNC)", () => {
	it("round-trips empty, boundary, and multi-entry diff arrays losslessly", () => {
		const cases: readonly (readonly CellDiff[])[] = [
			[],
			[{ index: 0, material: MATERIALS.EMPTY }],
			[{ index: 4095, material: MATERIALS.STONE }],
			[
				{ index: 0, material: MATERIALS.SAND },
				{ index: 255, material: MATERIALS.WATER },
				{ index: 256, material: MATERIALS.STONE },
				{ index: 1290, material: MATERIALS.SAND },
				{ index: 4095, material: MATERIALS.EMPTY },
			],
		];

		for (const diffs of cases) {
			const encoded = encodeDiffs(diffs, CHUNK_SIZE);
			assert.equal(encoded.byteLength, diffs.length * DIFF_BYTES_PER_ENTRY);
			const decoded = decodeDiffs(encoded, CHUNK_SIZE);
			assert.deepEqual(decoded, diffs);
		}
	});

	it("exhaustively verifies encodeDiffs/decodeDiffs over every (index, material) pair on a 4x4 grid", () => {
		const size = 4;
		const allPairs: CellDiff[] = [];
		for (let idx = 0; idx < size * size; idx += 1) {
			for (let m = MATERIALS.EMPTY; m <= MAX_MATERIAL; m += 1) {
				allPairs.push({ index: idx, material: m });
			}
		}

		const encoded = encodeDiffs(allPairs, size);
		assert.equal(encoded.byteLength, allPairs.length * 3);
		const decoded = decodeDiffs(encoded, size);
		assert.deepEqual(decoded, allPairs);
	});

	it("rejects misaligned, out-of-bounds, and invalid-material wire buffers (INV-BOUNDS)", () => {
		// Non-multiple of 3
		assert.throws(() => decodeDiffs(new Uint8Array([0, 1]), 4), RangeError);
		assert.throws(
			() => decodeDiffs(new Uint8Array([0, 1, 2, 0]), 4),
			RangeError,
		);

		// Index 16 is out of bounds for a 4x4 grid (valid indices 0..15)
		assert.throws(() => decodeDiffs(new Uint8Array([0, 16, 1]), 4), RangeError);

		// Material 4 exceeds MAX_MATERIAL (3)
		assert.throws(() => decodeDiffs(new Uint8Array([0, 0, 4]), 4), RangeError);

		// Encoding out-of-bounds index throws
		assert.throws(
			() => encodeDiffs([{ index: 16, material: MATERIALS.SAND }], 4),
			RangeError,
		);
	});
});

describe("applyDiffs purity and WebSocket frame envelopes (INV-SYNC)", () => {
	it("applies decoded diffs without mutating prevGrid", () => {
		const prev = createGrid(4);
		prev[0] = MATERIALS.STONE;
		const prevSnapshot = new Uint8Array(prev);

		const diffs: readonly CellDiff[] = [
			{ index: 1, material: MATERIALS.SAND },
			{ index: 15, material: MATERIALS.WATER },
		];
		const wire = encodeDiffs(diffs, 4);
		const next = applyDiffs(prev, decodeDiffs(wire, 4), 4);

		// Input grid must remain completely untouched.
		assert.deepEqual(prev, prevSnapshot);
		assert.equal(next[0], MATERIALS.STONE);
		assert.equal(next[1], MATERIALS.SAND);
		assert.equal(next[15], MATERIALS.WATER);
	});

	it("tags snapshot and diff WebSocket frames with the correct 1-byte header", () => {
		const grid = createGrid(3);
		grid[4] = MATERIALS.SAND;

		const snap = encodeSnapshotFrame(grid, 3);
		assert.equal(snap.byteLength, 1 + 9);
		assert.equal(snap[0], WS_FRAME_TYPES.SNAPSHOT);
		assert.deepEqual(snap.subarray(1), grid);

		const diffs: readonly CellDiff[] = [
			{ index: 4, material: MATERIALS.WATER },
		];
		const diffFrame = encodeDiffsFrame(diffs, 3);
		assert.equal(diffFrame.byteLength, 1 + 3);
		assert.equal(diffFrame[0], WS_FRAME_TYPES.DIFFS);
		assert.deepEqual(decodeDiffs(diffFrame.subarray(1), 3), diffs);
	});
});

describe("parseClientCommand validation guard (INV-BOUNDS)", () => {
	it("accepts valid paint and clear JSON commands", () => {
		assert.deepEqual(
			parseClientCommand('{"type":"paint","x":3,"y":2,"material":1}', 4),
			{ type: "paint", x: 3, y: 2, material: MATERIALS.SAND },
		);
		assert.deepEqual(parseClientCommand('{"type":"clear"}', 4), {
			type: "clear",
		});
	});

	it("rejects malformed JSON, unknown types, and out-of-bounds coordinates/materials", () => {
		const invalidInputs = [
			"not json",
			"null",
			"[]",
			"{}",
			'{"type":"unknown"}',
			'{"type":"paint","x":-1,"y":0,"material":1}',
			'{"type":"paint","x":4,"y":0,"material":1}',
			'{"type":"paint","x":0,"y":1.5,"material":1}',
			'{"type":"paint","x":0,"y":0,"material":4}',
			'{"type":"paint","x":"0","y":0,"material":1}',
		];

		for (const raw of invalidInputs) {
			assert.equal(
				parseClientCommand(raw, 4),
				null,
				`Expected null for: ${raw}`,
			);
		}
	});
});
