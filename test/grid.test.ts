import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	CHUNK_SIZE,
	cellIndex,
	chunkName,
	createGrid,
	GRID_CELLS,
	gridCellCount,
	isValidCell,
	isValidGrid,
	isValidGridSize,
	isValidMaterial,
	MATERIALS,
	MAX_MATERIAL,
	toArrayBuffer,
} from "../src/grid.ts";

describe("grid constants and sizing (INV-BOUNDS)", () => {
	it("defines a 64x64 default chunk with 4,096 cells and contiguous material IDs", () => {
		assert.equal(CHUNK_SIZE, 64);
		assert.equal(GRID_CELLS, 4096);
		assert.equal(gridCellCount(), 4096);
		assert.equal(MATERIALS.EMPTY, 0);
		assert.equal(MAX_MATERIAL, MATERIALS.STONE);
	});

	it("validates grid sizes and allocates zero-initialized buffers for parameterized sizes", () => {
		for (const size of [1, 2, 3, 4, 8, CHUNK_SIZE]) {
			assert.equal(isValidGridSize(size), true);
			const grid = createGrid(size);
			assert.equal(grid.byteLength, size * size);
			assert.equal(isValidGrid(grid, size), true);
			for (const byte of grid) {
				assert.equal(byte, MATERIALS.EMPTY);
			}
		}

		for (const badSize of [
			0,
			-1,
			-64,
			1.5,
			Number.NaN,
			Number.POSITIVE_INFINITY,
		]) {
			assert.equal(isValidGridSize(badSize), false);
			assert.throws(() => gridCellCount(badSize), RangeError);
			assert.throws(() => createGrid(badSize), RangeError);
		}
	});
});

describe("isValidCell and cellIndex bijection (INV-BOUNDS)", () => {
	it("proves cellIndex is a bijection on [0, size)^2 -> [0, size^2) for miniature and default grids", () => {
		for (const size of [1, 3, 4, 8, CHUNK_SIZE]) {
			const seen = new Set<number>();
			for (let y = 0; y < size; y += 1) {
				for (let x = 0; x < size; x += 1) {
					assert.equal(isValidCell(x, y, size), true);
					const idx = cellIndex(x, y, size);
					assert.equal(idx, y * size + x);
					assert.ok(idx >= 0 && idx < size * size);
					assert.equal(seen.has(idx), false);
					seen.add(idx);
				}
			}
			assert.equal(seen.size, size * size);
		}
	});

	it("rejects out-of-bounds, negative, fractional, and non-finite coordinates", () => {
		const invalidCoords: ReadonlyArray<readonly [number, number]> = [
			[-1, 0],
			[0, -1],
			[4, 0],
			[0, 4],
			[4, 4],
			[1.5, 0],
			[0, 2.25],
			[Number.NaN, 0],
			[0, Number.POSITIVE_INFINITY],
		];

		for (const [x, y] of invalidCoords) {
			assert.equal(isValidCell(x, y, 4), false);
			assert.throws(() => cellIndex(x, y, 4), RangeError);
		}

		// Default size = 64 boundary checks
		assert.equal(isValidCell(0, 0), true);
		assert.equal(isValidCell(63, 63), true);
		assert.equal(isValidCell(64, 0), false);
		assert.equal(isValidCell(0, 64), false);
	});
});

describe("isValidMaterial and isValidGrid domain checks (INV-BOUNDS)", () => {
	it("accepts only integer material IDs in [EMPTY, MAX_MATERIAL]", () => {
		for (let m = MATERIALS.EMPTY; m <= MAX_MATERIAL; m += 1) {
			assert.equal(isValidMaterial(m), true);
		}

		for (const invalid of [
			-1,
			MAX_MATERIAL + 1,
			255,
			0.5,
			Number.NaN,
			Number.POSITIVE_INFINITY,
		]) {
			assert.equal(isValidMaterial(invalid), false);
		}
	});

	it("rejects grids with wrong length or out-of-domain bytes", () => {
		const valid = createGrid(3);
		valid[0] = MATERIALS.SAND;
		valid[4] = MATERIALS.WATER;
		valid[8] = MATERIALS.STONE;
		assert.equal(isValidGrid(valid, 3), true);
		assert.equal(isValidGrid(valid, 4), false);

		const corrupted = new Uint8Array(valid);
		corrupted[5] = MAX_MATERIAL + 1;
		assert.equal(isValidGrid(corrupted, 3), false);
	});
});

describe("chunkName determinism and validation", () => {
	it("formats deterministic names including negative and zero coordinates", () => {
		assert.equal(chunkName(0, 0), "chunk:0:0");
		assert.equal(chunkName(-3, 12), "chunk:-3:12");
		assert.equal(chunkName(42, -99), "chunk:42:-99");
	});

	it("rejects non-integer or unsafe chunk coordinates", () => {
		for (const [cx, cy] of [
			[1.2, 0],
			[0, Number.NaN],
			[Number.POSITIVE_INFINITY, 0],
			[Number.MAX_SAFE_INTEGER + 1, 0],
		] as const) {
			assert.throws(() => chunkName(cx, cy), RangeError);
		}
	});
});

describe("toArrayBuffer memory isolation (INV-BOUNDS)", () => {
	it("copies exact bytes into a detached ArrayBuffer that does not alias the source", () => {
		// Create a sub-view into a larger buffer to verify byteOffset/byteLength handling.
		const backing = new Uint8Array([9, 1, 2, 3, 0, 8]);
		const subview = backing.subarray(1, 5); // [1, 2, 3, 0]

		const copyBuf = toArrayBuffer(subview);
		assert.equal(copyBuf.byteLength, 4);
		assert.notEqual(copyBuf, backing.buffer);

		const copyView = new Uint8Array(copyBuf);
		assert.deepEqual([...copyView], [1, 2, 3, 0]);

		// Mutating the original subview must not affect the returned copy.
		subview[0] = 0;
		assert.equal(copyView[0], 1);

		// Mutating the returned copy must not affect the original backing buffer.
		copyView[1] = 3;
		assert.equal(backing[2], 2);
	});
});
