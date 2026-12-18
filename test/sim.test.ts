import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	CHUNK_SIZE,
	cellIndex,
	createGrid,
	isValidGrid,
	MATERIALS,
} from "../src/grid.ts";
import { applyDiffs, decodeDiffs, encodeDiffs } from "../src/protocol.ts";
import {
	countMaterials,
	DEFAULT_SETTLE_TICKS,
	nextSleepState,
	type SleepState,
	stepChunk,
} from "../src/sim.ts";

/**
 * Deterministic Xorshift32 PRNG used solely inside tests to generate repeatable
 * random grids for property-based testing without calling `Math.random()`.
 */
function makePrng(seed: number): () => number {
	let state = seed >>> 0;
	if (state === 0) {
		state = 0x6d2b79f5;
	}
	return () => {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		return state >>> 0;
	};
}

/**
 * Checks all core physics invariants on a single step transition:
 * - Input purity (input grid untouched)
 * - INV-BOUNDS (valid grid & material domain)
 * - INV-DETERMINISM (repeating stepChunk yields byte-for-byte identical output)
 * - INV-MASS (material counts identical before and after)
 * - INV-SYNC (applyDiffs(prev, decodeDiffs(encodeDiffs(diffs))) === nextGrid)
 * - INV-TERMINATION (every STONE cell remains fixed at its exact index)
 */
function assertStepInvariants(
	grid: Uint8Array,
	tick: number,
	size: number,
): Uint8Array {
	const beforeCopy = new Uint8Array(grid);
	const massBefore = countMaterials(grid, size);

	const res1 = stepChunk(grid, tick, size);
	const res2 = stepChunk(grid, tick, size);

	// Pure function check: input buffer must never be mutated.
	assert.deepEqual(grid, beforeCopy);

	// INV-BOUNDS: output grid has valid length and every cell is in [EMPTY..MAX_MATERIAL].
	assert.equal(isValidGrid(res1.nextGrid, size), true);
	assert.equal(res1.changedCells, res1.diffs.length);

	// INV-DETERMINISM: two invocations on equal inputs yield byte-for-byte identical results.
	assert.deepEqual(res1.nextGrid, res2.nextGrid);
	assert.deepEqual(res1.diffs, res2.diffs);
	assert.equal(res1.changedCells, res2.changedCells);

	// INV-MASS: exact conservation of every material (EMPTY, SAND, WATER, STONE).
	const massAfter = countMaterials(res1.nextGrid, size);
	assert.deepEqual(massAfter, massBefore);

	// INV-SYNC: 3-byte binary encode -> decode -> applyDiffs reproduces nextGrid byte-for-byte.
	const wire = encodeDiffs(res1.diffs, size);
	const decoded = decodeDiffs(wire, size);
	assert.deepEqual(decoded, res1.diffs);
	const reconstructed = applyDiffs(grid, decoded, size);
	assert.deepEqual(reconstructed, res1.nextGrid);

	// INV-TERMINATION (immovable stone): every STONE cell before stays STONE after (and vice versa).
	for (let i = 0; i < grid.length; i += 1) {
		if (grid[i] === MATERIALS.STONE) {
			assert.equal(res1.nextGrid[i], MATERIALS.STONE);
		}
	}

	return res1.nextGrid;
}

describe("targeted physics behaviors", () => {
	it("falls sand straight down onto the floor and settles", () => {
		const size = 4;
		let grid = createGrid(size);
		grid[cellIndex(1, 0, size)] = MATERIALS.SAND;

		// Tick 0: (1,0) -> (1,1)
		grid = assertStepInvariants(grid, 0, size);
		assert.equal(grid[cellIndex(1, 1, size)], MATERIALS.SAND);

		// Tick 1: (1,1) -> (1,2)
		grid = assertStepInvariants(grid, 1, size);
		assert.equal(grid[cellIndex(1, 2, size)], MATERIALS.SAND);

		// Tick 2: (1,2) -> (1,3) (bottom row)
		grid = assertStepInvariants(grid, 2, size);
		assert.equal(grid[cellIndex(1, 3, size)], MATERIALS.SAND);

		// Tick 3: settled on bottom row (0 changed cells)
		const settled = stepChunk(grid, 3, size);
		assert.equal(settled.changedCells, 0);
	});

	it("slides sand diagonally around a stone block and sinks through water by swapping", () => {
		const size = 3;
		let grid = createGrid(size);
		// Place sand at top-center (1, 0) above water at (1, 1) and stone at (1, 2).
		grid[cellIndex(1, 0, size)] = MATERIALS.SAND;
		grid[cellIndex(1, 1, size)] = MATERIALS.WATER;
		grid[cellIndex(1, 2, size)] = MATERIALS.STONE;

		// Tick 0: sand at (1,0) sinks through water at (1,1) (or water moves first, then sand falls).
		// Either way, mass is conserved and stone at (1,2) stays fixed.
		for (let t = 0; t < 6; t += 1) {
			grid = assertStepInvariants(grid, t, size);
		}
		assert.equal(grid[cellIndex(1, 2, size)], MATERIALS.STONE);
		// Sand must end up on the bottom row (either (0,2) or (2,2)) after sliding off stone.
		const bottomSand =
			(grid[cellIndex(0, 2, size)] === MATERIALS.SAND ? 1 : 0) +
			(grid[cellIndex(2, 2, size)] === MATERIALS.SAND ? 1 : 0);
		assert.equal(bottomSand, 1);
	});

	it("spreads water horizontally across a stone floor", () => {
		const size = 4;
		let grid = createGrid(size);
		// Stone floor across y = 3, two water cells stacked at x = 1 (y = 1, y = 2).
		for (let x = 0; x < size; x += 1) {
			grid[cellIndex(x, 3, size)] = MATERIALS.STONE;
		}
		grid[cellIndex(1, 1, size)] = MATERIALS.WATER;
		grid[cellIndex(1, 2, size)] = MATERIALS.WATER;

		for (let t = 0; t < 5; t += 1) {
			grid = assertStepInvariants(grid, t, size);
		}

		// Both water cells should now rest on row y = 2 (spread out horizontally).
		let waterOnRow2 = 0;
		for (let x = 0; x < size; x += 1) {
			if (grid[cellIndex(x, 2, size)] === MATERIALS.WATER) {
				waterOnRow2 += 1;
			}
		}
		assert.equal(waterOnRow2, 2);
	});
});

describe("exhaustive miniature-grid model checking (INV-BOUNDS, INV-DETERMINISM, INV-MASS, INV-SYNC, INV-TERMINATION)", () => {
	it("exhaustively checks all 4^4 = 256 states of a 2x2 grid across both tick parities", () => {
		const size = 2;
		const grid = createGrid(size);

		// Enumerate every possible 2x2 configuration in base 4 (4^4 = 256 states).
		for (let code = 0; code < 256; code += 1) {
			let n = code;
			for (let i = 0; i < 4; i += 1) {
				grid[i] = n & 3;
				n >>>= 2;
			}
			assertStepInvariants(grid, 0, size);
			assertStepInvariants(grid, 1, size);
		}
	});

	it("model-checks 2,000 deterministic 3x3 reachable trajectories (5 ticks each = 10,000 transitions)", () => {
		const size = 3;
		const rand = makePrng(0x2026_0003);

		for (let trial = 0; trial < 2000; trial += 1) {
			let grid = createGrid(size);
			for (let i = 0; i < grid.length; i += 1) {
				grid[i] = rand() % 4;
			}
			for (let tick = 0; tick < 5; tick += 1) {
				grid = assertStepInvariants(grid, tick, size);
			}
		}
	});
});

describe("seeded property-based testing on production 64x64 chunks", () => {
	it("proves all invariants over 30 consecutive ticks on multiple dense 64x64 chunks", () => {
		const rand = makePrng(0x5a4d_0064);

		for (let trial = 0; trial < 5; trial += 1) {
			let grid = createGrid(CHUNK_SIZE);
			for (let i = 0; i < grid.length; i += 1) {
				// Weighted mix: 50% empty, 20% sand, 20% water, 10% stone
				const r = rand() % 10;
				if (r < 5) {
					grid[i] = MATERIALS.EMPTY;
				} else if (r < 7) {
					grid[i] = MATERIALS.SAND;
				} else if (r < 9) {
					grid[i] = MATERIALS.WATER;
				} else {
					grid[i] = MATERIALS.STONE;
				}
			}

			for (let tick = 0; tick < 30; tick += 1) {
				grid = assertStepInvariants(grid, tick, CHUNK_SIZE);
			}
		}
	});
});

describe("sleep-on-settle state machine (INV-TERMINATION)", () => {
	it("transitions deterministically to IDLE after exactly settleTicks consecutive zero-change ticks", () => {
		let state: SleepState = { status: "ACTIVE", quietTicks: 0 };

		// Movement resets quietTicks to 0 and keeps status ACTIVE.
		state = nextSleepState(state, 5, 1, DEFAULT_SETTLE_TICKS);
		assert.deepEqual(state, { status: "ACTIVE", quietTicks: 0 });

		// For DEFAULT_SETTLE_TICKS - 1 quiet ticks, stay ACTIVE.
		for (let i = 1; i < DEFAULT_SETTLE_TICKS; i += 1) {
			state = nextSleepState(state, 0, 0, DEFAULT_SETTLE_TICKS);
			assert.equal(state.status, "ACTIVE");
			assert.equal(state.quietTicks, i);
		}

		// On the DEFAULT_SETTLE_TICKS-th quiet tick, transition to IDLE.
		state = nextSleepState(state, 0, 0, DEFAULT_SETTLE_TICKS);
		assert.equal(state.status, "IDLE");
		assert.equal(state.quietTicks, DEFAULT_SETTLE_TICKS);

		// Any subsequent movement wakes it back to ACTIVE with quietTicks = 0.
		state = nextSleepState(state, 1, 2, DEFAULT_SETTLE_TICKS);
		assert.deepEqual(state, { status: "ACTIVE", quietTicks: 0 });
	});

	it("resets quietTicks when movement interrupts a partial settle window", () => {
		let state: SleepState = { status: "ACTIVE", quietTicks: 0 };
		state = nextSleepState(state, 0, 1, 4);
		state = nextSleepState(state, 0, 1, 4);
		state = nextSleepState(state, 0, 1, 4);
		assert.deepEqual(state, { status: "ACTIVE", quietTicks: 3 });

		// One moving particle resets the countdown.
		state = nextSleepState(state, 2, 1, 4);
		assert.deepEqual(state, { status: "ACTIVE", quietTicks: 0 });
	});
});
