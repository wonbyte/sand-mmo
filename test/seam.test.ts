import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	cellIndex,
	chunkName,
	createGrid,
	MATERIALS,
	MAX_MATERIAL,
} from "../src/grid.ts";
import {
	type BorderBatch,
	type BorderParticle,
	type BorderReceipt,
	batchIdempotencyKey,
	extractEdgeStrip,
	type GhostBorders,
	ingestBorderBatchPure,
	oppositeEdge,
	reconcileRejectedParticles,
	type SeamDirection,
} from "../src/seam.ts";
import { countMaterials, stepChunk } from "../src/sim.ts";

/**
 * Deterministic Xorshift32 PRNG for repeatable fault injection in the network simulator.
 */
function makePrng(seed: number): () => number {
	let state = seed >>> 0;
	if (state === 0) state = 0x9e3779b1;
	return () => {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		return state >>> 0;
	};
}

/**
 * Sums total material mass across a set of chunks PLUS all in-flight RPC packets and receipts
 * PLUS any still-pending rejected particles. Used to prove global `INV-MASS`.
 */
function totalWorldMass(
	grids: readonly Uint8Array[],
	size: number,
	inFlightParticles: readonly BorderParticle[],
): number[] {
	const totals = new Array<number>(MAX_MATERIAL + 1).fill(0);
	for (const g of grids) {
		const counts = countMaterials(g, size);
		for (let m = 1; m <= MAX_MATERIAL; m += 1) {
			totals[m] = (totals[m] ?? 0) + (counts[m] ?? 0);
		}
	}
	for (const p of inFlightParticles) {
		totals[p.material] = (totals[p.material] ?? 0) + 1;
	}
	return totals;
}

describe("extractEdgeStrip and pure idempotent seam ingestion (INV-SEAM)", () => {
	it("extracts exact 1-cell border strips on N, S, E, W edges without aliasing grid memory", () => {
		const size = 3;
		const grid = new Uint8Array([1, 2, 3, 0, 1, 2, 3, 0, 1]);

		assert.deepEqual([...extractEdgeStrip(grid, "N", size)], [1, 2, 3]);
		assert.deepEqual([...extractEdgeStrip(grid, "S", size)], [3, 0, 1]);
		assert.deepEqual([...extractEdgeStrip(grid, "W", size)], [1, 0, 3]);
		assert.deepEqual([...extractEdgeStrip(grid, "E", size)], [3, 2, 1]);

		// Mutating an extracted strip must never mutate the source grid.
		const north = extractEdgeStrip(grid, "N", size);
		north[0] = 0;
		assert.equal(grid[0], 1);
	});

	it("guarantees idempotent duplicate delivery and blocked-cell rejection (INV-SEAM & INV-MASS)", () => {
		const size = 4;
		const receiver = createGrid(size);
		// Block cell (1, 0) with STONE so a particle aimed there must be rejected.
		receiver[cellIndex(1, 0, size)] = MATERIALS.STONE;

		const cache = new Map<string, BorderReceipt>();
		const batch: BorderBatch = {
			fromChunk: "chunk:0:0",
			batchSeq: 1,
			toCx: 0,
			toCy: 1,
			particles: [
				{ srcX: 0, srcY: 3, dstX: 0, dstY: 0, material: MATERIALS.SAND },
				{ srcX: 1, srcY: 3, dstX: 1, dstY: 0, material: MATERIALS.WATER },
			],
		};

		// First delivery: (0,0) accepted, (1,0) blocked -> rejected.
		const first = ingestBorderBatchPure(receiver, batch, "N", cache, size);
		assert.equal(first.deduplicated, false);
		assert.equal(first.receipt.acceptedCount, 1);
		assert.equal(first.receipt.rejected.length, 1);
		assert.equal(first.receipt.rejected[0]?.dstX, 1);
		assert.equal(first.nextGrid[cellIndex(0, 0, size)], MATERIALS.SAND);
		assert.equal(first.nextGrid[cellIndex(1, 0, size)], MATERIALS.STONE);
		assert.equal(
			first.receipt.acceptedCount + first.receipt.rejected.length,
			batch.particles.length,
		);

		// Commit to cache and receiver grid.
		cache.set(
			batchIdempotencyKey(batch.fromChunk, batch.batchSeq),
			first.receipt,
		);

		// Duplicate retry of the exact same (fromChunk, batchSeq): MUST be a pure no-op!
		const retry = ingestBorderBatchPure(
			first.nextGrid,
			batch,
			"N",
			cache,
			size,
		);
		assert.equal(retry.deduplicated, true);
		assert.deepEqual(retry.diffs, []);
		assert.deepEqual(retry.nextGrid, first.nextGrid);
		assert.deepEqual(retry.receipt, first.receipt);
	});

	it("prevents hibernation batchSeq=1 collisions when sender uses a fresh bootEpoch", () => {
		const size = 4;
		const receiver = createGrid(size);
		const cache = new Map<string, BorderReceipt>();

		// Sender boot #1 sends batchSeq = 1.
		const boot1Batch: BorderBatch = {
			fromChunk: "chunk:0:0:epochA",
			batchSeq: 1,
			toCx: 0,
			toCy: 1,
			particles: [
				{ srcX: 0, srcY: 3, dstX: 0, dstY: 0, material: MATERIALS.SAND },
			],
		};
		const r1 = ingestBorderBatchPure(receiver, boot1Batch, "N", cache, size);
		assert.equal(r1.deduplicated, false);
		assert.equal(r1.receipt.acceptedCount, 1);
		cache.set(
			batchIdempotencyKey(boot1Batch.fromChunk, boot1Batch.batchSeq),
			r1.receipt,
		);

		// Sender hibernates and wakes with a new bootEpoch, restarting at batchSeq = 1.
		const boot2Batch: BorderBatch = {
			fromChunk: "chunk:0:0:epochB",
			batchSeq: 1,
			toCx: 0,
			toCy: 1,
			particles: [
				{ srcX: 2, srcY: 3, dstX: 2, dstY: 0, material: MATERIALS.WATER },
			],
		};
		const r2 = ingestBorderBatchPure(r1.nextGrid, boot2Batch, "N", cache, size);
		assert.equal(r2.deduplicated, false);
		assert.equal(r2.receipt.acceptedCount, 1);
		assert.equal(r2.nextGrid[cellIndex(0, 0, size)], MATERIALS.SAND);
		assert.equal(r2.nextGrid[cellIndex(2, 0, size)], MATERIALS.WATER);
	});

	it("retains rejected particles in stillPending when sender grid is 100% full (INV-MASS)", () => {
		const size = 2;
		const fullGrid = new Uint8Array([
			MATERIALS.STONE,
			MATERIALS.STONE,
			MATERIALS.STONE,
			MATERIALS.STONE,
		]);
		const rejected: readonly BorderParticle[] = [
			{ srcX: 0, srcY: 1, dstX: 0, dstY: 0, material: MATERIALS.SAND },
		];

		const res = reconcileRejectedParticles(fullGrid, rejected, size);
		assert.deepEqual(res.diffs, []);
		assert.equal(res.stillPending.length, 1);
		assert.deepEqual(res.stillPending[0], rejected[0]);
	});
});

describe("2-chunk handoff state-machine model checker (all failure interleavings)", () => {
	it("preserves INV-MASS across normal delivery, blocked rejection, duplicate retry, drop-before-ack, and drop-after-ack", () => {
		const size = 3;

		// Test all 5 protocol failure modes deterministically on a vertical (top -> bottom) pair.
		const modes = [
			"normal",
			"blocked_cell",
			"duplicate_retry",
			"drop_before_delivery",
			"drop_after_delivery_then_retry",
		] as const;

		for (const mode of modes) {
			let top = createGrid(size);
			let bottom = createGrid(size);
			top[cellIndex(1, 2, size)] = MATERIALS.SAND;
			if (mode === "blocked_cell") {
				bottom[cellIndex(1, 0, size)] = MATERIALS.STONE;
			}

			const initialMass = totalWorldMass([top, bottom], size, []);
			const receiptCache = new Map<string, BorderReceipt>();

			// Top chunk sees an optimistic (possibly stale) EMPTY south ghost strip.
			const step = stepChunk(top, 0, size, { south: new Uint8Array(size) });
			top = step.nextGrid;
			assert.equal(step.outbound.south.length, 1);

			const batch: BorderBatch = {
				fromChunk: chunkName(0, 0),
				batchSeq: 1,
				toCx: 0,
				toCy: 1,
				particles: step.outbound.south,
			};

			// While batch is in flight, global mass = grids + in-flight particles.
			assert.deepEqual(
				totalWorldMass([top, bottom], size, batch.particles),
				initialMass,
			);

			if (mode === "drop_before_delivery") {
				// Network dropped the RPC before it reached `bottom`; sender restores all particles locally.
				const rec = reconcileRejectedParticles(top, batch.particles, size);
				top = rec.nextGrid;
				assert.equal(rec.stillPending.length, 0);
				assert.deepEqual(totalWorldMass([top, bottom], size, []), initialMass);
				assert.equal(top[cellIndex(1, 2, size)], MATERIALS.SAND);
				continue;
			}

			// Deliver batch to `bottom`.
			const ing1 = ingestBorderBatchPure(
				bottom,
				batch,
				"N",
				receiptCache,
				size,
			);
			bottom = ing1.nextGrid;
			receiptCache.set(
				batchIdempotencyKey(batch.fromChunk, batch.batchSeq),
				ing1.receipt,
			);

			if (
				mode === "duplicate_retry" ||
				mode === "drop_after_delivery_then_retry"
			) {
				// Simulate RPC reply lost after `bottom` applied it, so `top` retries the exact same batch.
				const ing2 = ingestBorderBatchPure(
					bottom,
					batch,
					"N",
					receiptCache,
					size,
				);
				assert.equal(ing2.deduplicated, true);
				assert.deepEqual(ing2.nextGrid, bottom);
				assert.deepEqual(ing2.receipt, ing1.receipt);

				// Sender reconciles using the idempotent retry receipt.
				const rec = reconcileRejectedParticles(
					top,
					ing2.receipt.rejected,
					size,
				);
				top = rec.nextGrid;
				assert.equal(rec.stillPending.length, 0);
			} else {
				// Normal or blocked_cell: sender reconciles using first receipt.
				const rec = reconcileRejectedParticles(
					top,
					ing1.receipt.rejected,
					size,
				);
				top = rec.nextGrid;
				assert.equal(rec.stillPending.length, 0);
			}

			// After protocol completes, exact global mass MUST equal initialMass!
			assert.deepEqual(totalWorldMass([top, bottom], size, []), initialMass);

			if (mode === "blocked_cell") {
				// Sand must have been restored on `top` and stone preserved on `bottom`.
				assert.equal(top[cellIndex(1, 2, size)], MATERIALS.SAND);
				assert.equal(bottom[cellIndex(1, 0, size)], MATERIALS.STONE);
			} else {
				// Sand must have transferred cleanly to `bottom` at (1, 0) with zero duplication.
				assert.equal(top[cellIndex(1, 2, size)], MATERIALS.EMPTY);
				assert.equal(bottom[cellIndex(1, 0, size)], MATERIALS.SAND);
			}
		}
	});
});

describe("fault-injecting 2x2 multi-chunk network simulator (INV-SEAM & INV-MASS)", () => {
	it("conserves 100% of mass under random RPC drops, duplicates, reorderings, and blocked borders", () => {
		const size = 4;
		const rand = makePrng(0x4e45_5457);

		// 2x2 closed world of chunks: (0,0), (1,0), (0,1), (1,1).
		interface SimNode {
			cx: number;
			cy: number;
			grid: Uint8Array;
			tick: number;
			nextSeq: number;
			ghostSouth?: Uint8Array;
			ghostWest?: Uint8Array;
			ghostEast?: Uint8Array;
			receipts: Map<string, BorderReceipt>;
			pending: BorderParticle[];
		}

		interface InFlightPacket {
			fromIdx: number;
			toIdx: number;
			dir: "S" | "W" | "E";
			batch: BorderBatch;
			deliverAtStep: number;
		}

		const nodes: SimNode[] = [
			{
				cx: 0,
				cy: 0,
				grid: createGrid(size),
				tick: 0,
				nextSeq: 1,
				ghostSouth: new Uint8Array(size),
				ghostEast: new Uint8Array(size),
				receipts: new Map(),
				pending: [],
			},
			{
				cx: 1,
				cy: 0,
				grid: createGrid(size),
				tick: 0,
				nextSeq: 1,
				ghostSouth: new Uint8Array(size),
				ghostWest: new Uint8Array(size),
				receipts: new Map(),
				pending: [],
			},
			{
				cx: 0,
				cy: 1,
				grid: createGrid(size),
				tick: 0,
				nextSeq: 1,
				ghostEast: new Uint8Array(size),
				receipts: new Map(),
				pending: [],
			},
			{
				cx: 1,
				cy: 1,
				grid: createGrid(size),
				tick: 0,
				nextSeq: 1,
				ghostWest: new Uint8Array(size),
				receipts: new Map(),
				pending: [],
			},
		];

		const findNodeIdx = (cx: number, cy: number): number =>
			nodes.findIndex((n) => n.cx === cx && n.cy === cy);

		// Seed top two chunks with sand and water, and bottom two chunks with partial stone obstacles.
		for (let i = 0; i < 2; i += 1) {
			const node = nodes[i];
			if (!node) continue;
			for (let idx = 0; idx < size * size; idx += 1) {
				const r = rand() % 5;
				node.grid[idx] =
					r === 0
						? MATERIALS.SAND
						: r === 1
							? MATERIALS.WATER
							: MATERIALS.EMPTY;
			}
		}
		// Place a few stone blockers on the bottom chunks' top rows to force seam rejections.
		const bottomLeft = nodes[2];
		const bottomRight = nodes[3];
		assert.ok(bottomLeft !== undefined && bottomRight !== undefined);
		bottomLeft.grid[cellIndex(1, 0, size)] = MATERIALS.STONE;
		bottomRight.grid[cellIndex(2, 0, size)] = MATERIALS.STONE;

		const initialMass = totalWorldMass(
			nodes.map((n) => n.grid),
			size,
			[],
		);

		const network: InFlightPacket[] = [];

		// Run 60 simulated distributed rounds with random delays, reorderings, drops, and duplicate retries.
		for (let step = 0; step < 60; step += 1) {
			// 1. Step every chunk independently (only for first 40 rounds; last 20 rounds drain the network).
			if (step < 40) {
				for (let ni = 0; ni < nodes.length; ni += 1) {
					const node = nodes[ni];
					if (!node) continue;

					const ghosts: GhostBorders = {
						...(node.ghostSouth !== undefined
							? { south: node.ghostSouth }
							: {}),
						...(node.ghostWest !== undefined ? { west: node.ghostWest } : {}),
						...(node.ghostEast !== undefined ? { east: node.ghostEast } : {}),
					};

					const res = stepChunk(node.grid, node.tick, size, ghosts);
					node.grid = res.nextGrid;
					node.tick += 1;

					const emit = (
						dir: "S" | "W" | "E",
						particles: readonly BorderParticle[],
					) => {
						if (particles.length === 0) return;
						const toCx =
							dir === "W" ? node.cx - 1 : dir === "E" ? node.cx + 1 : node.cx;
						const toCy = dir === "S" ? node.cy + 1 : node.cy;
						const toIdx = findNodeIdx(toCx, toCy);
						if (toIdx === -1) return;

						const seq = node.nextSeq;
						node.nextSeq += 1;
						const batch: BorderBatch = {
							fromChunk: chunkName(node.cx, node.cy),
							batchSeq: seq,
							toCx,
							toCy,
							particles,
						};
						// Inject random latency (0..3 steps) to cause arbitrary RPC reorderings.
						network.push({
							fromIdx: ni,
							toIdx,
							dir,
							batch,
							deliverAtStep: step + (rand() % 4),
						});
					};

					emit("S", res.outbound.south);
					emit("W", res.outbound.west);
					emit("E", res.outbound.east);
				}
			}

			// 2. Deliver packets due at this step, injecting drops (15%) and duplicate retries (25%).
			for (let pi = network.length - 1; pi >= 0; pi -= 1) {
				const pkt = network[pi];
				if (!pkt || pkt.deliverAtStep > step) continue;
				network.splice(pi, 1);

				const sender = nodes[pkt.fromIdx];
				const receiver = nodes[pkt.toIdx];
				if (!sender || !receiver) continue;

				const faultRoll = rand() % 100;
				if (faultRoll < 15) {
					// Simulate RPC drop before delivery -> sender catch() restores all particles locally.
					const rec = reconcileRejectedParticles(
						sender.grid,
						pkt.batch.particles,
						size,
					);
					sender.grid = rec.nextGrid;
					sender.pending.push(...rec.stillPending);
					continue;
				}

				const facing: SeamDirection = oppositeEdge(pkt.dir);
				const ing = ingestBorderBatchPure(
					receiver.grid,
					pkt.batch,
					facing,
					receiver.receipts,
					size,
				);
				receiver.grid = ing.nextGrid;
				receiver.receipts.set(
					batchIdempotencyKey(pkt.batch.fromChunk, pkt.batch.batchSeq),
					ing.receipt,
				);

				// 25% chance: simulate duplicate delivery of the exact same batch to prove idempotency.
				if (faultRoll >= 15 && faultRoll < 40) {
					const dup = ingestBorderBatchPure(
						receiver.grid,
						pkt.batch,
						facing,
						receiver.receipts,
						size,
					);
					assert.equal(dup.deduplicated, true);
					assert.deepEqual(dup.nextGrid, receiver.grid);
				}

				// Update sender's ghost strip and reconcile any rejected particles.
				if (pkt.dir === "S" && sender.ghostSouth)
					sender.ghostSouth.set(ing.receipt.neighborStrip);
				if (pkt.dir === "W" && sender.ghostWest)
					sender.ghostWest.set(ing.receipt.neighborStrip);
				if (pkt.dir === "E" && sender.ghostEast)
					sender.ghostEast.set(ing.receipt.neighborStrip);

				if (ing.receipt.rejected.length > 0) {
					const rec = reconcileRejectedParticles(
						sender.grid,
						ing.receipt.rejected,
						size,
					);
					sender.grid = rec.nextGrid;
					sender.pending.push(...rec.stillPending);
				}
			}

			// 3. Assert global INV-MASS at EVERY SINGLE STEP of the distributed simulation!
			const allInFlight = [
				...network.flatMap((p) => p.batch.particles),
				...nodes.flatMap((n) => n.pending),
			];
			assert.deepEqual(
				totalWorldMass(
					nodes.map((n) => n.grid),
					size,
					allInFlight,
				),
				initialMass,
			);
		}

		// After draining the network, zero packets should remain in flight and mass must be 100% conserved.
		assert.equal(network.length, 0);
		assert.deepEqual(
			totalWorldMass(
				nodes.map((n) => n.grid),
				size,
				nodes.flatMap((n) => n.pending),
			),
			initialMass,
		);
	});
});
