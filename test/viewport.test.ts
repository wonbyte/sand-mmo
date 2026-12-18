import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CHUNK_SIZE } from "../src/grid.ts";
import {
	type ChunkCoord,
	chunkKey,
	chunkLocalToWorldCell,
	computeVisibleChunks,
	diffChunkSubscriptions,
	worldCellToChunkLocal,
} from "../src/viewport.ts";

describe("worldCellToChunkLocal <-> chunkLocalToWorldCell bijection (INV-BOUNDS)", () => {
	it("tiles positive and negative world coordinates seamlessly with zero seam distortion", () => {
		for (const size of [3, 4, CHUNK_SIZE]) {
			for (let wy = -size * 2; wy <= size * 2; wy += 1) {
				for (let wx = -size * 2; wx <= size * 2; wx += 1) {
					const loc = worldCellToChunkLocal(wx, wy, size);
					assert.ok(loc.lx >= 0 && loc.lx < size);
					assert.ok(loc.ly >= 0 && loc.ly < size);
					const roundTrip = chunkLocalToWorldCell(
						loc.cx,
						loc.cy,
						loc.lx,
						loc.ly,
						size,
					);
					assert.deepEqual(roundTrip, { wx, wy });
				}
			}
		}
	});

	it("maps negative boundary cells (-1, -1) to chunk (-1, -1) at local (size-1, size-1)", () => {
		assert.deepEqual(worldCellToChunkLocal(-1, -1, 64), {
			cx: -1,
			cy: -1,
			lx: 63,
			ly: 63,
		});
		assert.deepEqual(worldCellToChunkLocal(-64, -64, 64), {
			cx: -1,
			cy: -1,
			lx: 0,
			ly: 0,
		});
		assert.deepEqual(worldCellToChunkLocal(-65, 0, 64), {
			cx: -2,
			cy: 0,
			lx: 63,
			ly: 0,
		});
	});

	it("floors fractional world coordinates cleanly before chunk decomposition", () => {
		assert.deepEqual(worldCellToChunkLocal(-0.1, 63.9, 64), {
			cx: -1,
			cy: 0,
			lx: 63,
			ly: 63,
		});
	});
});

describe("computeVisibleChunks exact rectangle coverage", () => {
	it("returns exactly one chunk when viewport matches [0, 64) x [0, 64)", () => {
		assert.deepEqual(computeVisibleChunks(0, 0, 64, 64, 64), [
			{ cx: 0, cy: 0 },
		]);
	});

	it("returns 2x2 chunks when viewport straddles the origin (-10, -10) with size 20x20", () => {
		assert.deepEqual(computeVisibleChunks(-10, -10, 20, 20, 64), [
			{ cx: -1, cy: -1 },
			{ cx: 0, cy: -1 },
			{ cx: -1, cy: 0 },
			{ cx: 0, cy: 0 },
		]);
	});

	it("supports optional marginChunks expansion around the viewport", () => {
		const chunks = computeVisibleChunks(0, 0, 4, 4, 4, 1);
		assert.equal(chunks.length, 9);
		assert.deepEqual(chunks[0], { cx: -1, cy: -1 });
		assert.deepEqual(chunks[8], { cx: 1, cy: 1 });
	});

	it("rejects non-positive or non-finite viewport sizes", () => {
		assert.throws(() => computeVisibleChunks(0, 0, 0, 64, 64), RangeError);
		assert.throws(() => computeVisibleChunks(0, 0, 64, -1, 64), RangeError);
		assert.throws(
			() => computeVisibleChunks(Number.NaN, 0, 64, 64, 64),
			RangeError,
		);
	});
});

describe("diffChunkSubscriptions exact set convergence", () => {
	it("computes minimal subscribe/unsubscribe deltas across a sequence of camera pans", () => {
		const active = new Map<string, ChunkCoord>();

		// Pan path covering positive, zero, and negative coordinates on a miniature 4x4 grid.
		const cameraPositions: readonly (readonly [number, number])[] = [
			[0, 0],
			[2, 0],
			[4, 2],
			[-5, -3],
			[-5, -3], // no-op pan should produce empty deltas
			[0, 0],
		];

		for (const [camX, camY] of cameraPositions) {
			const desired = computeVisibleChunks(camX, camY, 6, 5, 4);
			const delta = diffChunkSubscriptions(active, desired);

			// Unsubscribe leaving chunks; every unsubscribed key must have been active.
			for (const coord of delta.toUnsubscribe) {
				const key = chunkKey(coord.cx, coord.cy);
				assert.equal(active.has(key), true);
				active.delete(key);
			}

			// Subscribe entering chunks; none of them should already be active.
			for (const coord of delta.toSubscribe) {
				const key = chunkKey(coord.cx, coord.cy);
				assert.equal(active.has(key), false);
				active.set(key, coord);
			}

			// After applying the delta, `active` must equal `desired` exactly.
			assert.equal(active.size, desired.length);
			for (const coord of desired) {
				assert.deepEqual(active.get(chunkKey(coord.cx, coord.cy)), coord);
			}
		}
	});
});
