# Sand MMO — Sharded Infinite Falling-Sand MMO on Cloudflare Durable Objects

A zero-dependency, formally verified **Sharded Infinite Multiplayer Falling-Sand MMO** built from scratch on **Cloudflare Workers**, **Durable Objects**, **co-located SQLite**, and **Hibernating WebSockets**.

![Sand MMO Live Multi-Chunk Physics Demo](assets/demo.gif)

*Captured directly from the deterministic `stepChunk` + `ingestBorderBatchPure` engine across a 2×2 chunk topology `(0,0) → (0,1) → (1,1)` with live multiplayer cursors and the `WorldAtlasDO` minimap.*

---

## Architecture

1. **Gate Worker (`src/index.ts`) — Stateless Edge Router:**
   - Serves the vanilla HTML5 infinite-camera multi-chunk canvas client at `GET /`.
   - Routes HTTP APIs (`/api/chunk`, `/api/chunk/paint`, `/api/chunk/clear`, `/api/atlas`) and WebSocket upgrades (`/ws/chunk?cx=...&cy=...`) deterministically via `chunk:${cx}:${cy}`.
2. **Chunk Referee (`src/chunk.ts`, `ChunkDO`) — One Durable Object per 64×64 Tile:**
   - Holds a hot **4,096-byte `Uint8Array`** grid in isolate RAM (1 byte per cell: `EMPTY`, `SAND`, `WATER`, `STONE`).
   - Runs an adaptive-rate simulation loop (`50–200 ms`) while active, broadcasts **3-byte binary cell diffs** (`[idxHi, idxLo, material]`) over **Hibernating WebSockets** (`ctx.acceptWebSocket`), debounces SQLite `BLOB` snapshots, and sleeps on settle (`IDLE`) to hibernate at zero CPU/RAM cost.
   - Hands particles crossing chunk borders to neighboring `ChunkDO`s via batched Workers RPC (`ingestBorderBatch`) with 1-cell ghost border strips, per-boot epoch idempotency keys, rejection recovery, and edge-open wakeups.
3. **Global Minimap (`src/atlas-do.ts`, `WorldAtlasDO`) — Low-Traffic Coordinator:**
   - Receives infrequent **64-byte (`8×8`)** downsampled chunk thumbnails outside the hot physics loop, powers the clickable **World Atlas** minimap, and selects **Frontier Spawn** coordinates for new players.

---

## Formal Verification & Invariants

All grid math, physics transitions, binary codecs, viewport math, seam handoffs, and atlas summaries live in a **pure functional core** (`src/grid.ts`, `src/sim.ts`, `src/protocol.ts`, `src/seam.ts`, `src/viewport.ts`, `src/atlas.ts`) with zero runtime dependencies and parameterized grid sizes for exhaustive model checking:

- **`INV-BOUNDS`:** Strict `0 <= x, y < size`, material domain `[0..3]`, and detached `ArrayBuffer` memory isolation (`toArrayBuffer`).
- **`INV-DETERMINISM`:** Zero `Math.random()` or `Date.now()` in physics; symmetric ties broken by pure 32-bit hash `deterministicDirBit(tick, x, y)`.
- **`INV-MASS`:** Pairwise swap-only physics + rejection recovery + fault-injecting 2×2 multi-chunk network simulator proving 100% conservation of mass across RPC drops, delays, reorderings, duplicates, and blocked borders.
- **`INV-SYNC`:** Lossless 3-byte binary diff bijection (`applyDiffs(prev, decodeDiffs(encodeDiffs(diffs))) === nextGrid`).
- **`INV-SEAM`:** Idempotent `(fromChunk:bootEpoch, batchSeq)` receipts proven across all 5 distributed failure modes.
- **`INV-TERMINATION`:** Strictly $O(\text{size}^2)$ work per tick, immovable `STONE`, adaptive backpressure clamping (`50–200 ms`), and deterministic sleep-on-settle transition to `IDLE`.

---

## Quick Start

```fish
npm install
npx wrangler types
npx wrangler dev
```

Open `http://localhost:8787` (try opening two browser tabs side by side to see live multiplayer cursors, cross-chunk sand/water seams, and the World Atlas minimap).

### Controls
- **Left-click / drag:** Paint selected material (`1` Sand, `2` Water, `3` Stone, `0` Eraser)
- **Pan infinite world:** `WASD` / Arrow keys, Right-drag, Middle-drag, or `Space + Left-drag`
- **World Atlas minimap (bottom-right):** Click any chunk to jump camera, or click **Frontier Spawn**

---

## Verification Gate

```fish
npx wrangler types; and npx biome check --write src test; and npx tsc --noEmit; and node --test test/*.test.ts
```

Runs **43 tests across 22 suites** including exhaustive 2×2 state-space checking ($4^4 = 256$ states), 10,000 miniature 3×3 transitions, seeded 64×64 property tests, and the fault-injecting 2×2 seam network simulator.
