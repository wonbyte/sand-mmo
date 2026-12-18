import {
	CHUNK_SIZE,
	isValidGrid,
	MATERIALS,
	MAX_MATERIAL,
	type Material,
} from "./grid.ts";
import type { CellDiff } from "./protocol.ts";
import type { BorderParticle, GhostBorders } from "./seam.ts";

// Default number of consecutive zero-change ticks before an active chunk transitions to IDLE.
export const DEFAULT_SETTLE_TICKS = 10;

// Discrete lifecycle modes for a chunk's simulation loop (INV-TERMINATION).
export type ChunkSimStatus = "ACTIVE" | "IDLE";

// Immutable state tracked by the pure sleep-on-settle state machine.
export interface SleepState {
	// Whether the simulation timer should currently be running.
	readonly status: ChunkSimStatus;
	// Number of consecutive ticks that produced 0 changed cells.
	readonly quietTicks: number;
}

// Outbound particles that crossed out of this chunk's borders during one physics tick.
export interface OutboundSeamParticles {
	// Particles falling out of the bottom row (y = size - 1) into chunk (cx, cy + 1) at y = 0.
	readonly south: readonly BorderParticle[];
	// Particles spreading out of the left column (x = 0) into chunk (cx - 1, cy) at x = size - 1.
	readonly west: readonly BorderParticle[];
	// Particles spreading out of the right column (x = size - 1) into chunk (cx + 1, cy) at x = 0.
	readonly east: readonly BorderParticle[];
}

// Output of a single pure physics step.
export interface StepResult {
	// Brand-new Uint8Array representing the post-tick grid (never aliases the input grid).
	readonly nextGrid: Uint8Array;
	// Minimal list of cells whose material changed between `grid` and `nextGrid`.
	readonly diffs: readonly CellDiff[];
	// Exact count of changed cells (always equals diffs.length).
	readonly changedCells: number;
	// Outbound particles crossing into adjacent chunks (always empty when `ghosts` is omitted).
	readonly outbound: OutboundSeamParticles;
}

/**
 * Pure 32-bit deterministic hash mixing `(tick, x, y)` into a single boolean coin flip.
 * Used exclusively to break symmetric left-vs-right ties (sand sliding, water spreading)
 * without touching `Math.random()` or `Date.now()` (INV-DETERMINISM).
 *
 * @requires tick, x, y are integers
 * @ensures pure total function returning true or false deterministically for equal inputs
 */
export function deterministicDirBit(
	tick: number,
	x: number,
	y: number,
): boolean {
	// Mix tick, x, and y with distinct large odd constants (Murmur/SplitMix style avalanche).
	let h =
		Math.imul(tick | 0, 0x9e3779b1) ^
		Math.imul(x | 0, 0x85ebca6b) ^
		Math.imul(y | 0, 0xc2b2ae35);
	// Finalize bit mixing so adjacent cells/ticks do not correlate.
	h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
	h = Math.imul(h ^ (h >>> 15), 0x846ca68b);
	h = h ^ (h >>> 16);
	// Extract the least-significant bit as a clean boolean direction preference.
	return (h & 1) === 1;
}

/**
 * Counts how many cells in `grid` hold each material ID in `[0..MAX_MATERIAL]`.
 * Used to verify Conservation of Mass (`INV-MASS`) in tests and debug assertions.
 *
 * @requires isValidGrid(grid, size)
 * @ensures sum(counts) === size * size and counts[m] === number of cells equal to m
 */
export function countMaterials(
	grid: Uint8Array,
	size: number = CHUNK_SIZE,
): readonly number[] {
	if (!isValidGrid(grid, size)) {
		throw new RangeError(`Invalid grid for size ${String(size)}`);
	}
	// Allocate one counter per material ID (indices 0..MAX_MATERIAL).
	const counts = new Array<number>(MAX_MATERIAL + 1).fill(0);
	// Tally every cell byte in O(size^2) time.
	for (let i = 0; i < grid.length; i += 1) {
		const mat = grid[i];
		if (mat !== undefined) {
			const prev = counts[mat];
			if (prev !== undefined) {
				counts[mat] = prev + 1;
			}
		}
	}
	return counts;
}

/**
 * Swaps two cells in `next` and marks both indices as updated for the current tick.
 * Because every movement is strictly a swap between two indices, Conservation of Mass (INV-MASS)
 * holds by construction on every single move.
 */
function swapCells(
	next: Uint8Array,
	updated: Uint8Array,
	srcIdx: number,
	dstIdx: number,
): void {
	const srcMat = next[srcIdx];
	const dstMat = next[dstIdx];
	if (srcMat === undefined || dstMat === undefined) {
		return;
	}
	// Exchange the two bytes in place so total counts of every material remain invariant.
	next[srcIdx] = dstMat;
	next[dstIdx] = srcMat;
	// Lock both cells for the remainder of this tick so neither particle can teleport multiple cells.
	updated[srcIdx] = 1;
	updated[dstIdx] = 1;
}

/**
 * Advances a closed square chunk by exactly one deterministic physics tick.
 *
 * Physics rules (all moves are strictly pairwise swaps):
 * - STONE: immovable (`grid[i] === STONE => nextGrid[i] === STONE`).
 * - SAND:
 *   1. Falls straight down `(x, y + 1)` into EMPTY or WATER (sand sinks through water by swapping).
 *   2. Otherwise tries diagonal down-left / down-right `(x ± 1, y + 1)` in deterministic order into EMPTY or WATER.
 * - WATER:
 *   1. Falls straight down `(x, y + 1)` into EMPTY.
 *   2. Otherwise tries diagonal down-left / down-right `(x ± 1, y + 1)` in deterministic order into EMPTY.
 *   3. Otherwise tries horizontal left / right `(x ± 1, y)` in deterministic order into EMPTY.
 *
 * @requires isValidGrid(grid, size) and Number.isSafeInteger(tick)
 * @ensures
 *   - `grid` is never mutated (pure function)
 *   - INV-BOUNDS: `isValidGrid(nextGrid, size)`
 *   - INV-DETERMINISM: equal `(grid, tick, size)` yields byte-for-byte identical result
 *   - INV-MASS: `countMaterials(grid, size)` deep-equals `countMaterials(nextGrid, size)`
 *   - INV-SYNC: `applyDiffs(grid, diffs, size)` byte-for-byte equals `nextGrid`
 *   - INV-TERMINATION: strictly O(size^2) work and all STONE cells remain fixed
 */
export function stepChunk(
	grid: Uint8Array,
	tick: number,
	size: number = CHUNK_SIZE,
	ghosts?: GhostBorders,
): StepResult {
	// Enforce preconditions at the pure core boundary.
	if (!isValidGrid(grid, size)) {
		throw new RangeError(`Invalid grid for size ${String(size)}`);
	}
	if (!Number.isSafeInteger(tick)) {
		throw new RangeError(`Tick must be a safe integer, got ${String(tick)}`);
	}

	// Clone any provided 1-cell ghost strips so we can mark claimed neighbor cells locally
	// during this tick without mutating caller-owned ghost buffers.
	const southGhost =
		ghosts?.south !== undefined && ghosts.south.byteLength === size
			? new Uint8Array(ghosts.south)
			: null;
	const westGhost =
		ghosts?.west !== undefined && ghosts.west.byteLength === size
			? new Uint8Array(ghosts.west)
			: null;
	const eastGhost =
		ghosts?.east !== undefined && ghosts.east.byteLength === size
			? new Uint8Array(ghosts.east)
			: null;

	// Outbound particle lists collected per neighbor direction during this tick.
	const outboundSouth: BorderParticle[] = [];
	const outboundWest: BorderParticle[] = [];
	const outboundEast: BorderParticle[] = [];

	// Clone the input grid so `grid` is never mutated and `nextGrid` is completely isolated.
	const nextGrid = new Uint8Array(grid);
	// Per-tick 1-byte lock table: `updated[i] === 1` means cell `i` already participated in a swap this tick.
	const updated = new Uint8Array(size * size);

	// Scan bottom-to-top (y = size - 1 down to 0) so falling columns settle naturally in one pass.
	for (let y = size - 1; y >= 0; y -= 1) {
		// Alternate horizontal scan direction on even vs. odd ticks to avoid left-to-right drift bias.
		const leftToRight = (tick & 1) === 0;

		for (let stepX = 0; stepX < size; stepX += 1) {
			const x = leftToRight ? stepX : size - 1 - stepX;
			const idx = y * size + x;

			// Skip cells already moved during this tick (prevents multi-cell teleportation).
			if (updated[idx] === 1) {
				continue;
			}

			const mat = nextGrid[idx];
			// EMPTY and STONE never initiate movement; STONE is also never a valid swap target.
			if (
				mat === MATERIALS.EMPTY ||
				mat === MATERIALS.STONE ||
				mat === undefined
			) {
				continue;
			}

			// Deterministic coin flip for choosing left-first (-1) vs. right-first (+1) on symmetric moves.
			const firstDx = deterministicDirBit(tick, x, y) ? -1 : 1;
			const secondDx = -firstDx;

			if (mat === MATERIALS.SAND) {
				if (y + 1 < size) {
					// 1. Try straight down into EMPTY or WATER (denser sand sinks through water).
					const downIdx = (y + 1) * size + x;
					const downMat = nextGrid[downIdx];
					if (
						updated[downIdx] === 0 &&
						(downMat === MATERIALS.EMPTY || downMat === MATERIALS.WATER)
					) {
						swapCells(nextGrid, updated, idx, downIdx);
						continue;
					}

					// 2. Try first diagonal down-left or down-right into EMPTY or WATER.
					const diag1X = x + firstDx;
					if (diag1X >= 0 && diag1X < size) {
						const diag1Idx = (y + 1) * size + diag1X;
						const diag1Mat = nextGrid[diag1Idx];
						if (
							updated[diag1Idx] === 0 &&
							(diag1Mat === MATERIALS.EMPTY || diag1Mat === MATERIALS.WATER)
						) {
							swapCells(nextGrid, updated, idx, diag1Idx);
							continue;
						}
					}

					// 3. Try the opposite diagonal down into EMPTY or WATER.
					const diag2X = x + secondDx;
					if (diag2X >= 0 && diag2X < size) {
						const diag2Idx = (y + 1) * size + diag2X;
						const diag2Mat = nextGrid[diag2Idx];
						if (
							updated[diag2Idx] === 0 &&
							(diag2Mat === MATERIALS.EMPTY || diag2Mat === MATERIALS.WATER)
						) {
							swapCells(nextGrid, updated, idx, diag2Idx);
							continue;
						}
					}
				} else if (southGhost !== null) {
					// Bottom row of chunk: if the south neighbor's top cell is EMPTY, hand off across the south seam.
					if (southGhost[x] === MATERIALS.EMPTY) {
						nextGrid[idx] = MATERIALS.EMPTY;
						updated[idx] = 1;
						southGhost[x] = MATERIALS.SAND;
						outboundSouth.push({
							srcX: x,
							srcY: y,
							dstX: x,
							dstY: 0,
							material: MATERIALS.SAND,
						});
						continue;
					}

					// Try diagonal handoff into the south neighbor's top row if straight-down is blocked.
					const diag1X = x + firstDx;
					if (
						diag1X >= 0 &&
						diag1X < size &&
						southGhost[diag1X] === MATERIALS.EMPTY
					) {
						nextGrid[idx] = MATERIALS.EMPTY;
						updated[idx] = 1;
						southGhost[diag1X] = MATERIALS.SAND;
						outboundSouth.push({
							srcX: x,
							srcY: y,
							dstX: diag1X,
							dstY: 0,
							material: MATERIALS.SAND,
						});
						continue;
					}

					const diag2X = x + secondDx;
					if (
						diag2X >= 0 &&
						diag2X < size &&
						southGhost[diag2X] === MATERIALS.EMPTY
					) {
						nextGrid[idx] = MATERIALS.EMPTY;
						updated[idx] = 1;
						southGhost[diag2X] = MATERIALS.SAND;
						outboundSouth.push({
							srcX: x,
							srcY: y,
							dstX: diag2X,
							dstY: 0,
							material: MATERIALS.SAND,
						});
					}
				}
				continue;
			}

			if (mat === MATERIALS.WATER) {
				// 1 & 2. Try falling straight down or diagonally down into EMPTY.
				if (y + 1 < size) {
					const downIdx = (y + 1) * size + x;
					if (updated[downIdx] === 0 && nextGrid[downIdx] === MATERIALS.EMPTY) {
						swapCells(nextGrid, updated, idx, downIdx);
						continue;
					}

					const diag1X = x + firstDx;
					if (diag1X >= 0 && diag1X < size) {
						const diag1Idx = (y + 1) * size + diag1X;
						if (
							updated[diag1Idx] === 0 &&
							nextGrid[diag1Idx] === MATERIALS.EMPTY
						) {
							swapCells(nextGrid, updated, idx, diag1Idx);
							continue;
						}
					}

					const diag2X = x + secondDx;
					if (diag2X >= 0 && diag2X < size) {
						const diag2Idx = (y + 1) * size + diag2X;
						if (
							updated[diag2Idx] === 0 &&
							nextGrid[diag2Idx] === MATERIALS.EMPTY
						) {
							swapCells(nextGrid, updated, idx, diag2Idx);
							continue;
						}
					}
				} else if (southGhost !== null) {
					// Bottom row: hand off water across the south seam if the neighbor's top cell is EMPTY.
					if (southGhost[x] === MATERIALS.EMPTY) {
						nextGrid[idx] = MATERIALS.EMPTY;
						updated[idx] = 1;
						southGhost[x] = MATERIALS.WATER;
						outboundSouth.push({
							srcX: x,
							srcY: y,
							dstX: x,
							dstY: 0,
							material: MATERIALS.WATER,
						});
						continue;
					}

					const diag1X = x + firstDx;
					if (
						diag1X >= 0 &&
						diag1X < size &&
						southGhost[diag1X] === MATERIALS.EMPTY
					) {
						nextGrid[idx] = MATERIALS.EMPTY;
						updated[idx] = 1;
						southGhost[diag1X] = MATERIALS.WATER;
						outboundSouth.push({
							srcX: x,
							srcY: y,
							dstX: diag1X,
							dstY: 0,
							material: MATERIALS.WATER,
						});
						continue;
					}

					const diag2X = x + secondDx;
					if (
						diag2X >= 0 &&
						diag2X < size &&
						southGhost[diag2X] === MATERIALS.EMPTY
					) {
						nextGrid[idx] = MATERIALS.EMPTY;
						updated[idx] = 1;
						southGhost[diag2X] = MATERIALS.WATER;
						outboundSouth.push({
							srcX: x,
							srcY: y,
							dstX: diag2X,
							dstY: 0,
							material: MATERIALS.WATER,
						});
						continue;
					}
				}

				// 3. Otherwise spread horizontally left or right into EMPTY (or across W/E seams).
				let movedHoriz = false;
				for (const dx of [firstDx, secondDx]) {
					const sideX = x + dx;
					if (sideX >= 0 && sideX < size) {
						const sideIdx = y * size + sideX;
						if (
							updated[sideIdx] === 0 &&
							nextGrid[sideIdx] === MATERIALS.EMPTY
						) {
							swapCells(nextGrid, updated, idx, sideIdx);
							movedHoriz = true;
							break;
						}
					} else if (sideX < 0 && westGhost !== null) {
						// Crossing out the west border (x = 0) into west neighbor's rightmost column (x = size - 1).
						if (westGhost[y] === MATERIALS.EMPTY) {
							nextGrid[idx] = MATERIALS.EMPTY;
							updated[idx] = 1;
							westGhost[y] = MATERIALS.WATER;
							outboundWest.push({
								srcX: x,
								srcY: y,
								dstX: size - 1,
								dstY: y,
								material: MATERIALS.WATER,
							});
							movedHoriz = true;
							break;
						}
					} else if (sideX >= size && eastGhost !== null) {
						// Crossing out the east border (x = size - 1) into east neighbor's leftmost column (x = 0).
						if (eastGhost[y] === MATERIALS.EMPTY) {
							nextGrid[idx] = MATERIALS.EMPTY;
							updated[idx] = 1;
							eastGhost[y] = MATERIALS.WATER;
							outboundEast.push({
								srcX: x,
								srcY: y,
								dstX: 0,
								dstY: y,
								material: MATERIALS.WATER,
							});
							movedHoriz = true;
							break;
						}
					}
				}
				if (movedHoriz) {
				}
			}
		}
	}

	// Compute the minimal canonical diff list by comparing `grid` against `nextGrid` in index order.
	// Doing one final O(size^2) diff pass guarantees each changed index appears at most once
	// and that `applyDiffs(grid, diffs) === nextGrid` holds unconditionally (INV-SYNC).
	const diffs: CellDiff[] = [];
	for (let i = 0; i < nextGrid.length; i += 1) {
		const after = nextGrid[i];
		if (after !== undefined && after !== grid[i]) {
			diffs.push({ index: i, material: after as Material });
		}
	}

	return {
		nextGrid,
		diffs,
		changedCells: diffs.length,
		outbound: {
			south: outboundSouth,
			west: outboundWest,
			east: outboundEast,
		},
	};
}

/**
 * Pure sleep-on-settle state transition function (INV-TERMINATION).
 * Determines whether the chunk's tick loop should stay ACTIVE or transition to IDLE
 * (allowing the Durable Object to clear its timer and hibernate).
 *
 * Rules:
 * - Any tick with `changedCells > 0` resets `quietTicks = 0` and stays `ACTIVE`.
 * - A tick with `changedCells === 0` increments `quietTicks`.
 * - Once `quietTicks >= settleTicks`, the chunk transitions to `IDLE` so it stops burning CPU
 *   even if players are still connected and merely watching a settled scene (and also when
 *   `activePlayers === 0`). Any new paint/clear command wakes it back to `ACTIVE`.
 *
 * @requires changedCells >= 0, activePlayers >= 0, settleTicks >= 1
 * @ensures after `settleTicks` consecutive zero-change ticks, status deterministically becomes "IDLE"
 */
export function nextSleepState(
	prev: SleepState,
	changedCells: number,
	activePlayers: number,
	settleTicks: number = DEFAULT_SETTLE_TICKS,
): SleepState {
	// Validate arguments so the state machine stays total and predictable.
	if (
		!Number.isInteger(changedCells) ||
		changedCells < 0 ||
		!Number.isInteger(activePlayers) ||
		activePlayers < 0 ||
		!Number.isInteger(settleTicks) ||
		settleTicks < 1
	) {
		throw new RangeError("Invalid sleep-state transition arguments");
	}

	// Movement occurred this tick: remain ACTIVE and reset the consecutive-quiet counter.
	if (changedCells > 0) {
		return { status: "ACTIVE", quietTicks: 0 };
	}

	// No particles moved this tick: advance the quiet-tick counter.
	const quietTicks = prev.quietTicks + 1;

	// Once the settle window has elapsed with zero movement, transition to IDLE to stop the timer.
	if (quietTicks >= settleTicks) {
		return { status: "IDLE", quietTicks };
	}

	// Still inside the settle window: remain ACTIVE for one more tick to confirm quiescence.
	return { status: "ACTIVE", quietTicks };
}
