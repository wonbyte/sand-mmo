import { DurableObject } from "cloudflare:workers";
import {
	ATLAS_THUMB_SIZE,
	computeAdaptiveTickMs,
	MIN_TICK_INTERVAL_MS,
	summarizeChunkGrid,
} from "./atlas.ts";
import {
	CHUNK_SIZE,
	cellIndex,
	chunkName,
	createGrid,
	GRID_CELLS,
	isValidCell,
	isValidGrid,
	isValidMaterial,
	MATERIALS,
	toArrayBuffer,
} from "./grid.ts";
import {
	type CellDiff,
	encodeDiffsFrame,
	encodeSnapshotFrame,
	parseClientCommand,
} from "./protocol.ts";
import {
	type BorderBatch,
	type BorderParticle,
	type BorderReceipt,
	batchIdempotencyKey,
	extractEdgeStrip,
	type GhostBorders,
	ingestBorderBatchPure,
	isValidBorderBatch,
	oppositeEdge,
	reconcileRejectedParticles,
	type SeamDirection,
} from "./seam.ts";
import {
	DEFAULT_SETTLE_TICKS,
	nextSleepState,
	type SleepState,
	stepChunk,
} from "./sim.ts";

// Debounced SQLite checkpoint interval in milliseconds (persist at most once per 1,000 ms while active).
const CHECKPOINT_INTERVAL_MS = 1000;

// Minimum interval between WorldAtlasDO minimap summary pushes (3 seconds; never in the hot physics loop).
const ATLAS_REPORT_INTERVAL_MS = 3000;

// Maximum number of cached idempotent seam receipts kept in memory per ChunkDO.
const MAX_RECEIPT_CACHE_ENTRIES = 256;

// Metadata attached to each Hibernating WebSocket so player identity survives hibernation.
interface SocketAttachment {
	readonly playerId: string;
	readonly color: string;
}

// Distinct high-contrast player cursor colors assigned deterministically from playerId.
const CURSOR_COLORS = [
	"#ff6b6b",
	"#ffd166",
	"#06d6a0",
	"#4cc9f0",
	"#c77dff",
	"#ff9f1c",
] as const;

function colorForPlayer(playerId: string): string {
	let hash = 0;
	for (let i = 0; i < playerId.length; i += 1) {
		hash = (Math.imul(hash, 31) + playerId.charCodeAt(i)) | 0;
	}
	const idx = Math.abs(hash) % CURSOR_COLORS.length;
	return CURSOR_COLORS[idx] ?? "#4cc9f0";
}

// Shape of the single snapshot row returned by SQLite (`SELECT grid_blob, cx, cy FROM chunk_state WHERE id = 1`).
interface ChunkStateRow {
	grid_blob?: unknown;
	cx?: unknown;
	cy?: unknown;
}

/**
 * ChunkDO is the authoritative "referee" for a single 64x64 chunk of the world.
 * It is strictly a thin imperative shell around the verified pure core
 * (`grid.ts`, `sim.ts`, `protocol.ts`, `seam.ts`):
 * - Owns the hot 4,096-byte `Uint8Array` grid in isolate RAM
 * - Runs a fixed-timestep simulation loop while ACTIVE and stops it on settle (IDLE) to hibernate
 * - Broadcasts compact 3-byte binary cell diffs over Hibernating WebSockets (`ctx.acceptWebSocket`)
 * - Hands particles crossing chunk borders to neighboring `ChunkDO`s via batched Workers RPC
 *   (`ingestBorderBatch`) with 1-cell ghost strips, idempotency receipts, and rejection recovery.
 */
export class ChunkDO extends DurableObject<Env> {
	// Hot in-RAM 64x64 grid (4,096 bytes, 1 byte per cell); initialized to all EMPTY (0).
	private readonly grid: Uint8Array = createGrid(CHUNK_SIZE);

	// Own integer chunk coordinates `(cx, cy)` learned from the first routed request and persisted in SQLite.
	private coords: { cx: number; cy: number } | null = null;

	// Monotonic simulation tick counter passed into `stepChunk` for deterministic tie-breaking.
	private tickCount = 0;

	// Pure sleep-on-settle state tracking whether the chunk is ACTIVE or IDLE.
	private sleepState: SleepState = { status: "IDLE", quietTicks: 0 };

	// Handle for the active adaptive `setTimeout` loop, or `null` when hibernating/idle.
	private tickTimer: ReturnType<typeof setTimeout> | null = null;

	// Current adaptive tick delay in milliseconds (50..200 ms via computeAdaptiveTickMs).
	private currentTickMs = MIN_TICK_INTERVAL_MS;

	// Tracks whether `this.grid` has unpersisted edits since the last SQLite BLOB write.
	private dirty = false;

	// Wall-clock timestamp (ms) of the last SQLite checkpoint for debouncing active writes.
	private lastCheckpointMs = 0;

	// Wall-clock timestamp (ms) of the last WorldAtlasDO summary push.
	private lastAtlasReportMs = 0;

	// Cached 1-cell-thick ghost border strips from adjacent chunks (initialized to all EMPTY).
	private readonly ghostSouth: Uint8Array = new Uint8Array(CHUNK_SIZE);
	private readonly ghostWest: Uint8Array = new Uint8Array(CHUNK_SIZE);
	private readonly ghostEast: Uint8Array = new Uint8Array(CHUNK_SIZE);

	// Monotonic outbound batch sequence number scoped by a per-boot random epoch so hibernation/restarts
	// can never collide with a neighbor's cached `(fromChunk, batchSeq)` receipt key (INV-SEAM).
	private readonly bootEpoch: string = crypto.randomUUID().slice(0, 8);
	private nextBatchSeq = 1;

	// Bounded FIFO idempotency cache of recent receipts returned by `ingestBorderBatch` (INV-SEAM).
	private readonly receiptCache = new Map<string, BorderReceipt>();

	// Rejected particles that could not fit on a 100%-full grid yet; retried at the start of future ticks.
	private pendingRejected: BorderParticle[] = [];

	// Number of outbound seam RPCs currently in flight so we don't prematurely hibernate mid-handoff.
	private inFlightSeams = 0;

	constructor(ctx: DurableObjectState, env: Env) {
		// Pass the Durable Object context and Worker bindings to the base DurableObject class.
		super(ctx, env);

		// Block incoming HTTP/WebSocket/RPC traffic until SQLite schema creation and hydration finish.
		ctx.blockConcurrencyWhile(async () => {
			// Create the single-row snapshot table if this chunk is booting for the very first time.
			ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS chunk_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          grid_blob BLOB NOT NULL,
          updated_ms INTEGER NOT NULL
        )
      `);

			// Create a small metadata table for chunk coordinates (compatible with Step 1 databases).
			ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS chunk_meta (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          cx INTEGER NOT NULL,
          cy INTEGER NOT NULL
        )
      `);

			// Synchronously load any previously saved 4,096-byte snapshot from co-located SQLite.
			const cursor = ctx.storage.sql.exec(
				"SELECT grid_blob FROM chunk_state WHERE id = 1",
			);
			const firstRow = cursor.toArray()[0] as ChunkStateRow | undefined;
			const rawBlob = firstRow?.grid_blob;

			// Validate length and material domain (INV-BOUNDS) before copying into hot RAM.
			if (rawBlob instanceof ArrayBuffer && rawBlob.byteLength === GRID_CELLS) {
				const loaded = new Uint8Array(rawBlob);
				if (isValidGrid(loaded, CHUNK_SIZE)) {
					this.grid.set(loaded);
				}
			}

			// Restore persisted chunk coordinates `(cx, cy)` if already recorded.
			const metaCursor = ctx.storage.sql.exec(
				"SELECT cx, cy FROM chunk_meta WHERE id = 1",
			);
			const metaRow = metaCursor.toArray()[0] as ChunkStateRow | undefined;
			if (
				typeof metaRow?.cx === "number" &&
				typeof metaRow?.cy === "number" &&
				Number.isSafeInteger(metaRow.cx) &&
				Number.isSafeInteger(metaRow.cy)
			) {
				this.coords = { cx: metaRow.cx, cy: metaRow.cy };
			}
		});
	}

	/**
	 * Records this chunk's `(cx, cy)` coordinates once (in RAM and SQLite) so it can address
	 * adjacent neighbor ChunkDOs for seam handoffs.
	 */
	private rememberCoords(cx: number, cy: number): void {
		if (!Number.isSafeInteger(cx) || !Number.isSafeInteger(cy)) {
			return;
		}
		if (
			this.coords !== null &&
			this.coords.cx === cx &&
			this.coords.cy === cy
		) {
			return;
		}
		this.coords = { cx, cy };
		this.ctx.storage.sql.exec(
			`INSERT INTO chunk_meta (id, cx, cy)
       VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET cx = excluded.cx, cy = excluded.cy`,
			cx,
			cy,
		);
	}

	/**
	 * Handles incoming HTTP requests routed to this ChunkDO.
	 * Upgrades `Upgrade: websocket` requests into Hibernating WebSockets and learns `(cx, cy)` from URL.
	 */
	override async fetch(request: Request): Promise<Response> {
		const upgradeHeader = request.headers.get("Upgrade");
		if (upgradeHeader?.toLowerCase() !== "websocket") {
			return new Response("Expected WebSocket Upgrade", { status: 426 });
		}

		// Capture `(cx, cy)` from the query string with strict base-10 integer validation.
		const url = new URL(request.url);
		const rawCx = url.searchParams.get("cx") ?? "0";
		const rawCy = url.searchParams.get("cy") ?? "0";
		const intPattern = /^-?\d+$/;
		if (intPattern.test(rawCx) && intPattern.test(rawCy)) {
			const cx = Number(rawCx);
			const cy = Number(rawCy);
			if (Number.isSafeInteger(cx) && Number.isSafeInteger(cy)) {
				this.rememberCoords(cx, cy);
			}
		}

		// Create a linked WebSocket pair: `client` returns to the browser, `server` stays in the DO.
		const pair = new WebSocketPair();
		const client = pair[0];
		const server = pair[1];

		// Register `server` with the Hibernating WebSocket API so idle sockets keep zero isolate RAM alive.
		this.ctx.acceptWebSocket(server);

		// Attach a stable playerId + cursor color that survives DO hibernation.
		const rawPid = url.searchParams.get("pid") ?? "";
		const playerId =
			rawPid.length >= 2 && rawPid.length <= 24
				? rawPid
				: crypto.randomUUID().slice(0, 8);
		const attachment: SocketAttachment = {
			playerId,
			color: colorForPlayer(playerId),
		};
		server.serializeAttachment(attachment);

		// Immediately push the full 4,097-byte binary snapshot (`[0x01, ...grid]`) so the client starts in sync.
		const snapshotFrame = encodeSnapshotFrame(this.grid, CHUNK_SIZE);
		server.send(toArrayBuffer(snapshotFrame));

		return new Response(null, { status: 101, webSocket: client });
	}

	/**
	 * Hibernating WebSocket callback invoked automatically when a connected client sends a message.
	 */
	override async webSocketMessage(
		ws: WebSocket,
		message: string | ArrayBuffer,
	): Promise<void> {
		if (typeof message !== "string") {
			return;
		}

		const command = parseClientCommand(message, CHUNK_SIZE);
		if (command === null) {
			return;
		}

		if (command.type === "paint") {
			this.applyLocalPaint(command.x, command.y, command.material);
			return;
		}

		if (command.type === "clear") {
			this.applyLocalClear();
			return;
		}

		if (command.type === "cursor") {
			// Relay lightweight ephemeral cursor position to all OTHER sockets watching this chunk.
			const meta = ws.deserializeAttachment() as SocketAttachment | null;
			if (meta !== null) {
				this.broadcastCursor(ws, {
					type: "cursor",
					playerId: meta.playerId,
					color: meta.color,
					x: command.x,
					y: command.y,
					material: command.material,
				});
			}
		}
	}

	/**
	 * Hibernating WebSocket callback invoked when a client closes its socket.
	 */
	override async webSocketClose(
		ws: WebSocket,
		code: number,
		reason: string,
	): Promise<void> {
		const meta = ws.deserializeAttachment() as SocketAttachment | null;
		if (meta !== null) {
			this.broadcastCursor(ws, {
				type: "cursor_leave",
				playerId: meta.playerId,
			});
		}
		try {
			ws.close(code, reason);
		} catch {
			// Ignore if already closed.
		}
	}

	/**
	 * Hibernating WebSocket callback invoked on transport errors.
	 */
	override async webSocketError(ws: WebSocket): Promise<void> {
		try {
			ws.close(1011, "WebSocket error");
		} catch {
			// Ignore if already closed.
		}
	}

	/**
	 * Writes the current 4,096-byte RAM grid to SQLite as a single atomic BLOB upsert.
	 */
	private persistSnapshot(): void {
		const snapshot = toArrayBuffer(this.grid);
		const nowMs = Date.now();

		this.ctx.storage.sql.exec(
			`INSERT INTO chunk_state (id, grid_blob, updated_ms)
       VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         grid_blob = excluded.grid_blob,
         updated_ms = excluded.updated_ms`,
			snapshot,
			nowMs,
		);

		this.dirty = false;
		this.lastCheckpointMs = nowMs;
	}

	/**
	 * Persists to SQLite only if `this.dirty` is true and at least `CHECKPOINT_INTERVAL_MS` has elapsed.
	 */
	private maybeDebounceCheckpoint(): void {
		if (!this.dirty) {
			return;
		}
		const nowMs = Date.now();
		if (nowMs - this.lastCheckpointMs >= CHECKPOINT_INTERVAL_MS) {
			this.persistSnapshot();
		}
	}

	/**
	 * Broadcasts a binary buffer to every currently attached Hibernating WebSocket.
	 */
	private broadcastBinary(frame: Uint8Array): void {
		const sockets = this.ctx.getWebSockets();
		if (sockets.length === 0) {
			return;
		}
		const payload = toArrayBuffer(frame);
		for (const ws of sockets) {
			try {
				ws.send(payload);
			} catch {
				// Ignore sockets that disconnected mid-broadcast.
			}
		}
	}

	/**
	 * Broadcasts an ephemeral JSON cursor event to all connected sockets except the sender.
	 */
	private broadcastCursor(sender: WebSocket, payload: object): void {
		const sockets = this.ctx.getWebSockets();
		if (sockets.length <= 1) {
			return;
		}
		const encoded = JSON.stringify(payload);
		for (const ws of sockets) {
			if (ws === sender) continue;
			try {
				ws.send(encoded);
			} catch {
				// Ignore closed sockets.
			}
		}
	}

	/**
	 * Publishes a tiny 64-byte downsampled thumbnail summary to the global WorldAtlasDO
	 * outside the hot physics loop (throttled to at most once every 3 seconds, or on idle flush).
	 */
	private maybeReportAtlas(force = false): void {
		if (this.coords === null) {
			return;
		}
		const nowMs = Date.now();
		if (!force && nowMs - this.lastAtlasReportMs < ATLAS_REPORT_INTERVAL_MS) {
			return;
		}
		this.lastAtlasReportMs = nowMs;

		const summary = summarizeChunkGrid(
			this.coords.cx,
			this.coords.cy,
			this.grid,
			this.ctx.getWebSockets().length,
			nowMs,
			CHUNK_SIZE,
			ATLAS_THUMB_SIZE,
		);
		const atlasId = this.env.ATLAS.idFromName("global");
		const atlasStub = this.env.ATLAS.get(atlasId);
		void atlasStub.reportChunkSummary(summary).catch(() => {
			// Best-effort minimap telemetry; must never interfere with physics.
		});
	}

	/**
	 * Schedules the next adaptive simulation tick using `this.currentTickMs` (50..200 ms).
	 */
	private scheduleNextTick(): void {
		if (this.tickTimer !== null || this.sleepState.status !== "ACTIVE") {
			return;
		}
		this.tickTimer = setTimeout(() => {
			this.tickTimer = null;
			this.runSimulationTick();
		}, this.currentTickMs);
	}

	/**
	 * Wakes the simulation loop (if IDLE) so newly painted, disturbed, or ingested particles step.
	 */
	private wakeSimulation(): void {
		this.sleepState = { status: "ACTIVE", quietTicks: 0 };
		this.scheduleNextTick();
	}

	/**
	 * Stops the simulation timer and flushes any unsaved grid changes to SQLite so the DO can hibernate.
	 */
	private enterIdle(): void {
		if (this.tickTimer !== null) {
			clearTimeout(this.tickTimer);
			this.tickTimer = null;
		}
		if (this.dirty) {
			this.persistSnapshot();
		}
		this.maybeReportAtlas(true);
	}

	/**
	 * Dispatches a batched outbound seam handoff RPC to an adjacent neighbor ChunkDO,
	 * updates our cached ghost border strip from its receipt, and restores any rejected particles
	 * locally so Conservation of Mass (`INV-MASS`) holds across chunk boundaries.
	 */
	private dispatchSeamBatch(
		dir: "S" | "W" | "E",
		particles: readonly BorderParticle[],
	): void {
		if (particles.length === 0 || this.coords === null) {
			return;
		}

		// Compute the neighbor's integer chunk coordinates from our own coordinates.
		const toCx =
			dir === "W"
				? this.coords.cx - 1
				: dir === "E"
					? this.coords.cx + 1
					: this.coords.cx;
		const toCy = dir === "S" ? this.coords.cy + 1 : this.coords.cy;

		// Assign a strictly monotonic sequence number scoped by `bootEpoch` so restarts never reuse keys.
		const batchSeq = this.nextBatchSeq;
		this.nextBatchSeq += 1;

		const batch: BorderBatch = {
			fromChunk: `${chunkName(this.coords.cx, this.coords.cy)}:${this.bootEpoch}`,
			batchSeq,
			toCx,
			toCy,
			particles,
		};

		const neighborId = this.env.CHUNK.idFromName(chunkName(toCx, toCy));
		const neighborStub = this.env.CHUNK.get(neighborId);
		const facingEdge = oppositeEdge(dir);

		this.inFlightSeams += 1;
		// Execute the batched Workers RPC asynchronously so the local 20 Hz loop never blocks on network I/O.
		void neighborStub
			.ingestBorderBatch(batch, facingEdge)
			.then((receipt) => {
				// Refresh our local 1-cell ghost strip from the neighbor's authoritative reply.
				if (receipt.neighborStrip.byteLength === CHUNK_SIZE) {
					if (dir === "S") {
						this.ghostSouth.set(receipt.neighborStrip);
					} else if (dir === "W") {
						this.ghostWest.set(receipt.neighborStrip);
					} else {
						this.ghostEast.set(receipt.neighborStrip);
					}
				}

				// If any particles were blocked on the neighbor, restore them locally to preserve INV-MASS.
				if (receipt.rejected.length > 0) {
					this.restoreRejected(receipt.rejected);
				}
			})
			.catch(() => {
				// On RPC failure/drop, conservatively restore all particles in the batch so zero mass is lost.
				this.restoreRejected(particles);
			})
			.finally(() => {
				this.inFlightSeams = Math.max(0, this.inFlightSeams - 1);
			});
	}

	/**
	 * Restores rejected or failed-RPC seam particles back onto our own grid via the pure reconciler,
	 * retaining any overflow particles in `this.pendingRejected` if the chunk is 100% full (INV-MASS).
	 */
	private restoreRejected(rejected: readonly BorderParticle[]): void {
		const reconciled = reconcileRejectedParticles(
			this.grid,
			rejected,
			CHUNK_SIZE,
		);
		if (reconciled.diffs.length > 0) {
			this.grid.set(reconciled.nextGrid);
			this.dirty = true;
			this.broadcastBinary(encodeDiffsFrame(reconciled.diffs, CHUNK_SIZE));
			this.wakeSimulation();
		}
		if (reconciled.stillPending.length > 0) {
			this.pendingRejected.push(...reconciled.stillPending);
			this.wakeSimulation();
		}
	}

	/**
	 * Notifies adjacent chunks whenever one of our incoming seam edges (`N`, `W`, `E`) opens up
	 * (e.g. stone erased or chunk cleared) so neighbors refresh stale ghost strips and resume falling.
	 */
	private notifyNeighborEdgeOpened(edges: readonly ("N" | "W" | "E")[]): void {
		if (this.coords === null || edges.length === 0) {
			return;
		}
		for (const edge of edges) {
			const strip = extractEdgeStrip(this.grid, edge, CHUNK_SIZE);
			// Target the neighbor that looks at this edge:
			// - Our "N" top row is the north neighbor's (cx, cy - 1) `ghostSouth`
			// - Our "W" left col is the west neighbor's (cx - 1, cy) `ghostEast`
			// - Our "E" right col is the east neighbor's (cx + 1, cy) `ghostWest`
			const neighborCx =
				edge === "W"
					? this.coords.cx - 1
					: edge === "E"
						? this.coords.cx + 1
						: this.coords.cx;
			const neighborCy = edge === "N" ? this.coords.cy - 1 : this.coords.cy;
			const neighborGhostDir: "S" | "W" | "E" =
				edge === "N" ? "S" : edge === "W" ? "E" : "W";

			const neighborId = this.env.CHUNK.idFromName(
				chunkName(neighborCx, neighborCy),
			);
			const neighborStub = this.env.CHUNK.get(neighborId);
			void neighborStub.updateGhostStrip(neighborGhostDir, strip).catch(() => {
				// Best-effort wakeup; neighbor will also sync on its next seam RPC.
			});
		}
	}

	/**
	 * Executes one adaptive-timestep physics tick via the pure `stepChunk` engine, dispatches any
	 * cross-seam particle batches, broadcasts 3-byte diffs, and sleeps when settled.
	 */
	private runSimulationTick(): void {
		const startMs = Date.now();

		// Drain any previously overflowed rejected particles before stepping physics (INV-MASS).
		if (this.pendingRejected.length > 0) {
			const toRetry = this.pendingRejected;
			this.pendingRejected = [];
			this.restoreRejected(toRetry);
		}

		// Provide 1-cell ghost strips only when this chunk knows its own coordinates `(cx, cy)`.
		const ghosts: GhostBorders | undefined =
			this.coords !== null
				? {
						south: this.ghostSouth,
						west: this.ghostWest,
						east: this.ghostEast,
					}
				: undefined;

		const result = stepChunk(this.grid, this.tickCount, CHUNK_SIZE, ghosts);
		this.tickCount += 1;

		if (result.changedCells > 0) {
			// Detect whether any cell on our N, W, or E border just became EMPTY so neighbors can wake up.
			let openedN = false;
			let openedW = false;
			let openedE = false;
			for (const diff of result.diffs) {
				if (diff.material !== MATERIALS.EMPTY) continue;
				const y = Math.floor(diff.index / CHUNK_SIZE);
				const x = diff.index - y * CHUNK_SIZE;
				if (y === 0) openedN = true;
				if (x === 0) openedW = true;
				if (x === CHUNK_SIZE - 1) openedE = true;
			}

			this.grid.set(result.nextGrid);
			this.dirty = true;
			this.broadcastBinary(encodeDiffsFrame(result.diffs, CHUNK_SIZE));

			const openedEdges: ("N" | "W" | "E")[] = [];
			if (openedN) openedEdges.push("N");
			if (openedW) openedEdges.push("W");
			if (openedE) openedEdges.push("E");
			this.notifyNeighborEdgeOpened(openedEdges);
		}

		// Hand off any particles that crossed south, west, or east borders in batched RPC calls.
		this.dispatchSeamBatch("S", result.outbound.south);
		this.dispatchSeamBatch("W", result.outbound.west);
		this.dispatchSeamBatch("E", result.outbound.east);

		this.maybeDebounceCheckpoint();
		this.maybeReportAtlas(false);

		// Compute next adaptive tick delay based on CPU work, in-flight seams, and viewer count.
		const tickWorkMs = Math.max(0, Date.now() - startMs);
		const activePlayers = this.ctx.getWebSockets().length;
		this.currentTickMs = computeAdaptiveTickMs(
			tickWorkMs,
			this.inFlightSeams,
			activePlayers,
		);

		// Keep the loop active while seam RPCs or overflowed rejected particles remain pending.
		const effectiveChanges =
			result.changedCells +
			(this.inFlightSeams > 0 || this.pendingRejected.length > 0 ? 1 : 0);
		this.sleepState = nextSleepState(
			this.sleepState,
			effectiveChanges,
			activePlayers,
			DEFAULT_SETTLE_TICKS,
		);

		if (this.sleepState.status === "IDLE") {
			this.enterIdle();
		} else {
			this.scheduleNextTick();
		}
	}

	/**
	 * Applies a validated single-cell paint edit in RAM, broadcasts a 1-entry binary diff,
	 * notifies neighbors if a seam edge cell was erased, and wakes the simulation loop.
	 */
	private applyLocalPaint(x: number, y: number, material: number): boolean {
		if (!isValidCell(x, y, CHUNK_SIZE) || !isValidMaterial(material)) {
			return false;
		}

		const idx = cellIndex(x, y, CHUNK_SIZE);
		if (this.grid[idx] !== material) {
			this.grid[idx] = material;
			this.dirty = true;
			const diff: readonly CellDiff[] = [{ index: idx, material }];
			this.broadcastBinary(encodeDiffsFrame(diff, CHUNK_SIZE));

			// If a player erased a blocker on our N, W, or E seam edge, wake the adjacent chunk.
			if (material === MATERIALS.EMPTY) {
				const openedEdges: ("N" | "W" | "E")[] = [];
				if (y === 0) openedEdges.push("N");
				if (x === 0) openedEdges.push("W");
				if (x === CHUNK_SIZE - 1) openedEdges.push("E");
				this.notifyNeighborEdgeOpened(openedEdges);
			}
		}

		this.wakeSimulation();
		return true;
	}

	/**
	 * Clears all 4,096 cells to EMPTY, notifies neighbors that all borders opened,
	 * broadcasts a fresh snapshot, persists immediately, and idles.
	 */
	private applyLocalClear(): void {
		this.grid.fill(MATERIALS.EMPTY);
		this.pendingRejected = [];
		this.dirty = true;
		this.broadcastBinary(encodeSnapshotFrame(this.grid, CHUNK_SIZE));
		this.notifyNeighborEdgeOpened(["N", "W", "E"]);
		this.sleepState = { status: "IDLE", quietTicks: DEFAULT_SETTLE_TICKS };
		this.enterIdle();
	}

	/**
	 * RPC method: updates one of this chunk's cached 1-cell ghost strips when a neighbor's border
	 * opens up, and wakes physics if any movable particles are resting on that edge.
	 */
	updateGhostStrip(dir: "S" | "W" | "E", strip: Uint8Array): void {
		if (strip.byteLength !== CHUNK_SIZE) {
			return;
		}
		if (dir === "S") {
			this.ghostSouth.set(strip);
		} else if (dir === "W") {
			this.ghostWest.set(strip);
		} else {
			this.ghostEast.set(strip);
		}
		this.wakeSimulation();
	}

	/**
	 * RPC method: returns an isolated 4,096-byte snapshot copy of this chunk's grid (INV-BOUNDS).
	 */
	getGrid(): Uint8Array {
		return new Uint8Array(this.grid);
	}

	/**
	 * RPC method: returns a detached 1-cell border strip along `edge` for neighbor ghost syncing.
	 */
	getEdgeStrip(edge: SeamDirection): Uint8Array {
		return extractEdgeStrip(this.grid, edge, CHUNK_SIZE);
	}

	/**
	 * RPC method: idempotently ingests a batched border handoff from an adjacent ChunkDO (INV-SEAM).
	 * Returns a BorderReceipt containing acceptedCount, rejected[], and our fresh facing border strip.
	 */
	ingestBorderBatch(
		batch: BorderBatch,
		facingEdge: SeamDirection,
	): BorderReceipt {
		// Validate payload at the RPC boundary (INV-BOUNDS).
		if (!isValidBorderBatch(batch, CHUNK_SIZE)) {
			throw new RangeError("Invalid BorderBatch received via RPC");
		}

		// Learn our own coordinates `(toCx, toCy)` if we were cold-started by a neighbor's handoff!
		this.rememberCoords(batch.toCx, batch.toCy);

		// Run the pure idempotent ingestion core.
		const ingested = ingestBorderBatchPure(
			this.grid,
			batch,
			facingEdge,
			this.receiptCache,
			CHUNK_SIZE,
		);

		// On first delivery (non-duplicate), commit grid updates, cache receipt, broadcast diffs, and wake physics.
		if (!ingested.deduplicated) {
			const key = batchIdempotencyKey(batch.fromChunk, batch.batchSeq);
			this.receiptCache.set(key, ingested.receipt);
			// Evict oldest receipt if cache exceeds bounded capacity.
			if (this.receiptCache.size > MAX_RECEIPT_CACHE_ENTRIES) {
				const oldestKey = this.receiptCache.keys().next().value;
				if (oldestKey !== undefined) {
					this.receiptCache.delete(oldestKey);
				}
			}

			if (ingested.diffs.length > 0) {
				this.grid.set(ingested.nextGrid);
				this.dirty = true;
				this.broadcastBinary(encodeDiffsFrame(ingested.diffs, CHUNK_SIZE));
				this.wakeSimulation();
			}
		}

		return ingested.receipt;
	}

	/**
	 * RPC method: paints a single cell `(x, y)` with `material`, persists immediately (HTTP compatibility),
	 * broadcasts to any WebSocket listeners, and wakes physics.
	 */
	paintCell(
		x: number,
		y: number,
		material: number,
		cx?: number,
		cy?: number,
	): boolean {
		if (cx !== undefined && cy !== undefined) {
			this.rememberCoords(cx, cy);
		}
		const applied = this.applyLocalPaint(x, y, material);
		if (applied) {
			this.persistSnapshot();
		}
		return applied;
	}

	/**
	 * RPC method: resets every cell in this chunk to MATERIALS.EMPTY (0) and persists the cleared grid.
	 */
	clearGrid(): void {
		this.applyLocalClear();
	}
}
