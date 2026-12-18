import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	ATLAS_THUMB_SIZE,
	type ChunkSummary,
	computeAdaptiveTickMs,
	MAX_TICK_INTERVAL_MS,
	MIN_TICK_INTERVAL_MS,
	selectFrontierSpawn,
	summarizeChunkGrid,
} from "../src/atlas.ts";
import {
	CHUNK_SIZE,
	cellIndex,
	createGrid,
	isValidMaterial,
	MATERIALS,
} from "../src/grid.ts";
import { parseClientCommand } from "../src/protocol.ts";

describe("summarizeChunkGrid downsampling (INV-BOUNDS & determinism)", () => {
	it("produces an exact 8x8 thumbnail and accurate non-empty & dominant material counts", () => {
		const grid = createGrid(CHUNK_SIZE);
		// Fill top-left 8x8 block (bucket 0,0) with SAND (64 cells).
		for (let y = 0; y < 8; y += 1) {
			for (let x = 0; x < 8; x += 1) {
				grid[cellIndex(x, y, CHUNK_SIZE)] = MATERIALS.SAND;
			}
		}
		// Fill bottom-right 8x8 block (bucket 7,7) with 30 WATER cells and 10 STONE cells.
		for (let y = 56; y < 64; y += 1) {
			for (let x = 56; x < 64; x += 1) {
				const offset = (y - 56) * 8 + (x - 56);
				if (offset < 30) {
					grid[cellIndex(x, y, CHUNK_SIZE)] = MATERIALS.WATER;
				} else if (offset < 40) {
					grid[cellIndex(x, y, CHUNK_SIZE)] = MATERIALS.STONE;
				}
			}
		}

		const s1 = summarizeChunkGrid(
			2,
			-1,
			grid,
			3,
			123456,
			CHUNK_SIZE,
			ATLAS_THUMB_SIZE,
		);
		const s2 = summarizeChunkGrid(
			2,
			-1,
			grid,
			3,
			123456,
			CHUNK_SIZE,
			ATLAS_THUMB_SIZE,
		);

		assert.deepEqual(s1, s2);
		assert.equal(s1.thumb.byteLength, 64);
		assert.equal(s1.nonEmptyCells, 104);
		assert.equal(s1.dominantMaterial, MATERIALS.SAND);
		assert.equal(s1.thumb[0], MATERIALS.SAND);
		assert.equal(s1.thumb[63], MATERIALS.WATER);
		assert.equal(s1.thumb[1], MATERIALS.EMPTY);

		for (const byte of s1.thumb) {
			assert.equal(isValidMaterial(byte), true);
		}
	});
});

describe("selectFrontierSpawn deterministic spawn policy", () => {
	const makeSummary = (
		cx: number,
		cy: number,
		nonEmptyCells: number,
		activePlayers: number,
	): ChunkSummary => ({
		cx,
		cy,
		nonEmptyCells,
		dominantMaterial: nonEmptyCells > 0 ? MATERIALS.SAND : MATERIALS.EMPTY,
		thumb: new Uint8Array(64),
		activePlayers,
		updatedMs: 1000,
	});

	it("returns origin (0, 0) when the world is empty", () => {
		assert.deepEqual(selectFrontierSpawn([]), { cx: 0, cy: 0 });
		assert.deepEqual(selectFrontierSpawn([makeSummary(5, 5, 0, 0)]), {
			cx: 0,
			cy: 0,
		});
	});

	it("spawns players at the easternmost active frontier when uncrowded, or steps east when crowded", () => {
		const summaries = [
			makeSummary(0, 0, 500, 1),
			makeSummary(3, 1, 200, 2),
			makeSummary(3, 0, 150, 1), // closer to cy=0 -> preferred frontier
		];
		assert.deepEqual(selectFrontierSpawn(summaries), { cx: 3, cy: 0 });

		// When the frontier chunk has >= 4 players, step one tile east to expand the frontier.
		const crowded = [makeSummary(3, 0, 150, 4)];
		assert.deepEqual(selectFrontierSpawn(crowded), { cx: 4, cy: 0 });
	});
});

describe("computeAdaptiveTickMs backpressure bounds (INV-TERMINATION)", () => {
	it("stays at 50ms baseline under normal load and smoothly backs off up to 200ms under heavy load", () => {
		assert.equal(computeAdaptiveTickMs(1, 0, 1), MIN_TICK_INTERVAL_MS);
		assert.equal(computeAdaptiveTickMs(5, 2, 10), MIN_TICK_INTERVAL_MS);

		// Heavy CPU work increases tick delay proportionally.
		const cpuBackoff = computeAdaptiveTickMs(15, 0, 1);
		assert.ok(
			cpuBackoff > MIN_TICK_INTERVAL_MS && cpuBackoff <= MAX_TICK_INTERVAL_MS,
		);

		// Extreme load is strictly clamped to MAX_TICK_INTERVAL_MS (200 ms).
		assert.equal(computeAdaptiveTickMs(100, 50, 200), MAX_TICK_INTERVAL_MS);
	});
});

describe("cursor command validation guard (INV-BOUNDS)", () => {
	it("accepts valid cursor commands and rejects out-of-bounds cursors", () => {
		assert.deepEqual(
			parseClientCommand('{"type":"cursor","x":12,"y":34,"material":2}', 64),
			{ type: "cursor", x: 12, y: 34, material: MATERIALS.WATER },
		);
		assert.equal(
			parseClientCommand('{"type":"cursor","x":64,"y":0,"material":1}', 64),
			null,
		);
	});
});
