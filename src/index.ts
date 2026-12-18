import { WorldAtlasDO } from "./atlas-do.ts";
import { ChunkDO } from "./chunk.ts";
import {
	CHUNK_SIZE,
	chunkName,
	isValidCell,
	isValidMaterial,
	toArrayBuffer,
} from "./grid.ts";

// Re-export Durable Object classes from the Worker entrypoint so Wrangler can bind them.
export { ChunkDO, WorldAtlasDO };

// Validated chunk coordinate pair parsed from URL query parameters (?cx=0&cy=0).
interface ChunkCoords {
	cx: number;
	cy: number;
}

// Validated paint command parsed from POST /api/chunk/paint JSON body.
interface PaintPayload {
	x: number;
	y: number;
	material: number;
}

/**
 * Parses and validates integer chunk coordinates from query parameters `cx` and `cy`.
 * Defaults to `(0, 0)` if omitted; returns `null` if either parameter is not a safe base-10 integer.
 */
function parseChunkCoords(url: URL): ChunkCoords | null {
	// Read optional query parameters, defaulting to "0" when the caller omits them.
	const rawCx = url.searchParams.get("cx") ?? "0";
	const rawCy = url.searchParams.get("cy") ?? "0";

	// Reject whitespace, decimals, hex strings, or trailing junk by matching strict signed base-10 integers.
	const intPattern = /^-?\d+$/;
	if (!intPattern.test(rawCx) || !intPattern.test(rawCy)) {
		return null;
	}

	// Convert validated integer strings into JavaScript numbers.
	const cx = Number(rawCx);
	const cy = Number(rawCy);

	// Reject huge numbers outside Number.isSafeInteger so chunk names never lose precision.
	if (!Number.isSafeInteger(cx) || !Number.isSafeInteger(cy)) {
		return null;
	}

	// Return the validated coordinate pair.
	return { cx, cy };
}

/**
 * Runtime validation guard for the JSON body of POST /api/chunk/paint.
 * Returns a validated PaintPayload or `null` if any field is missing, wrong type, or out of bounds.
 */
function parsePaintPayload(raw: unknown): PaintPayload | null {
	// Ensure the parsed JSON value is a non-null plain object before reading properties.
	if (typeof raw !== "object" || raw === null) {
		return null;
	}

	// Narrow to a key-value record of unknown values so we can safely inspect each field.
	const record = raw as Record<string, unknown>;
	const x = record.x;
	const y = record.y;
	const material = record.material;

	// Require all three fields to be numbers before passing them to domain guards.
	if (
		typeof x !== "number" ||
		typeof y !== "number" ||
		typeof material !== "number"
	) {
		return null;
	}

	// Enforce INV-BOUNDS at the HTTP boundary so invalid writes fail cleanly with HTTP 400.
	if (!isValidCell(x, y, CHUNK_SIZE) || !isValidMaterial(material)) {
		return null;
	}

	// Return the validated payload.
	return { x, y, material };
}

/**
 * Resolves the deterministic Durable Object stub for chunk coordinates `(cx, cy)`.
 */
function getChunkStub(
	env: Env,
	coords: ChunkCoords,
): DurableObjectStub<ChunkDO> {
	// Map (cx, cy) to its canonical unique name (e.g. "chunk:0:0") and hash it to a DurableObjectId.
	const id = env.CHUNK.idFromName(chunkName(coords.cx, coords.cy));
	// Return the typed RPC stub that routes calls directly to that ChunkDO instance.
	return env.CHUNK.get(id);
}

// Self-contained vanilla HTML5 infinite-camera multi-chunk canvas client served at GET /.
const INDEX_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Sand MMO — Step 5 Multiplayer Cursors, Global Atlas & Adaptive Backpressure</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      height: 100vh;
      display: flex;
      flex-direction: column;
      background: #0d1016;
      color: #e6e9ef;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      overflow: hidden;
    }
    .topbar {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
      padding: 8px 12px;
      background: #1a1e26;
      border-bottom: 1px solid #2d3442;
      z-index: 2;
    }
    button {
      background: #252b37;
      color: #e6e9ef;
      border: 1px solid #3c4659;
      border-radius: 4px;
      padding: 5px 9px;
      font: inherit;
      font-size: 13px;
      cursor: pointer;
    }
    button.active {
      border-color: #f4d35e;
      background: #333c4d;
    }
    .hud {
      margin-left: auto;
      font-size: 12px;
      color: #9aa5b8;
    }
    .stage {
      position: relative;
      flex: 1;
      overflow: hidden;
    }
    canvas {
      display: block;
      width: 100%;
      height: 100%;
      image-rendering: pixelated;
      cursor: crosshair;
      touch-action: none;
    }
    canvas.panning {
      cursor: grabbing;
    }
    .minimap-box {
      position: absolute;
      right: 12px;
      bottom: 12px;
      padding: 8px;
      background: rgba(20, 24, 32, 0.9);
      border: 1px solid #3c4659;
      border-radius: 6px;
      display: flex;
      flex-direction: column;
      gap: 4px;
      z-index: 3;
    }
    .minimap-title {
      font-size: 11px;
      color: #9aa5b8;
      display: flex;
      justify-content: space-between;
      gap: 8px;
    }
    #minimapCanvas {
      width: 176px;
      height: 176px;
      border: 1px solid #2d3442;
      background: #090b10;
      cursor: pointer;
    }
  </style>
</head>
<body>
  <div class="topbar">
    <button data-mat="1" class="active">1: Sand</button>
    <button data-mat="2">2: Water</button>
    <button data-mat="3">3: Stone</button>
    <button data-mat="0">0: Eraser</button>
    <button id="gridBtn" type="button" class="active">Chunk Grid</button>
    <button id="frontierBtn" type="button">Frontier Spawn</button>
    <button id="homeBtn" type="button">Origin (0,0)</button>
    <button id="clearBtn" type="button">Clear Center Chunk</button>
    <div class="hud" id="hud">Initializing viewport...</div>
  </div>
  <div class="stage">
    <canvas id="worldCanvas"></canvas>
    <div class="minimap-box">
      <div class="minimap-title">
        <span>World Atlas</span>
        <span id="atlasCount">0 chunks</span>
      </div>
      <canvas id="minimapCanvas" width="176" height="176"></canvas>
    </div>
  </div>
  <script>
    const CHUNK_SIZE = 64;
    const CELL_PX = 6;
    const FRAME_SNAPSHOT = 1;
    const FRAME_DIFFS = 2;

    // RGBA colors indexed by material ID: 0=EMPTY, 1=SAND, 2=WATER, 3=STONE.
    const PALETTE_RGBA = [
      [13, 16, 22, 255],
      [235, 198, 92, 255],
      [66, 158, 245, 255],
      [132, 140, 152, 255],
    ];

    const canvas = document.getElementById("worldCanvas");
    const ctx = canvas.getContext("2d");
    const hudEl = document.getElementById("hud");
    const minimapCanvas = document.getElementById("minimapCanvas");
    const minimapCtx = minimapCanvas.getContext("2d");
    const atlasCountEl = document.getElementById("atlasCount");

    // Stable per-tab player ID used for multiplayer cursor badges across chunks.
    const playerId = "p" + Math.random().toString(36).slice(2, 7);

    // Remote player cursors keyed by playerId: { playerId, color, wx, wy, material, seenMs }.
    const remoteCursors = new Map();
    let lastCursorSentMs = 0;

    // Latest WorldAtlasDO snapshot for the global minimap & frontier spawning.
    let atlasChunks = [];
    let frontierSpawn = { cx: 0, cy: 0 };
    let minimapTransform = { minCx: -2, minCy: -2, tilePx: 24, offsetX: 0, offsetY: 0 };

    // Camera top-left position in world-cell coordinates (starts centered near chunk (0, 0)).
    let cameraX = -32;
    let cameraY = -16;
    let selectedMaterial = 1;
    let showChunkGrid = true;

    // Active chunk subscriptions keyed by "cx,cy".
    // Each entry holds: { cx, cy, key, grid, offscreen, offCtx, imageData, dirty, ws, status, reconnectTimer }.
    const chunks = new Map();

    // Pointer interaction state: left-click paints; Space+drag, right-drag, or middle-drag pans.
    let mode = "idle"; // "idle" | "paint" | "pan"
    let spaceHeld = false;
    let lastPanClientX = 0;
    let lastPanClientY = 0;
    let lastPaintedKey = "";
    const keysHeld = new Set();

    function chunkKey(cx, cy) {
      return \`\${cx},\${cy}\`;
    }

    function worldCellToChunkLocal(wx, wy) {
      const cellX = Math.floor(wx);
      const cellY = Math.floor(wy);
      const cx = Math.floor(cellX / CHUNK_SIZE);
      const cy = Math.floor(cellY / CHUNK_SIZE);
      return { cx, cy, lx: cellX - cx * CHUNK_SIZE, ly: cellY - cy * CHUNK_SIZE };
    }

    function computeVisibleChunks(camX, camY, viewCellsW, viewCellsH) {
      const minCx = Math.floor(camX / CHUNK_SIZE);
      const minCy = Math.floor(camY / CHUNK_SIZE);
      const maxCx = Math.ceil((camX + viewCellsW) / CHUNK_SIZE) - 1;
      const maxCy = Math.ceil((camY + viewCellsH) / CHUNK_SIZE) - 1;
      const list = [];
      for (let cy = minCy; cy <= maxCy; cy += 1) {
        for (let cx = minCx; cx <= maxCx; cx += 1) {
          list.push({ cx, cy });
        }
      }
      return list;
    }

    function repaintChunkOffscreen(entry) {
      const pixels = entry.imageData.data;
      const grid = entry.grid;
      for (let i = 0; i < grid.length; i += 1) {
        const rgba = PALETTE_RGBA[grid[i]] ?? PALETTE_RGBA[0];
        const offset = i * 4;
        pixels[offset] = rgba[0];
        pixels[offset + 1] = rgba[1];
        pixels[offset + 2] = rgba[2];
        pixels[offset + 3] = rgba[3];
      }
      entry.offCtx.putImageData(entry.imageData, 0, 0);
      entry.dirty = false;
    }

    function applyBinaryFrame(entry, buffer) {
      const bytes = new Uint8Array(buffer);
      if (bytes.byteLength < 1) return;

      const frameType = bytes[0];
      if (frameType === FRAME_SNAPSHOT && bytes.byteLength === 1 + CHUNK_SIZE * CHUNK_SIZE) {
        entry.grid.set(bytes.subarray(1));
        entry.dirty = true;
        return;
      }

      if (frameType === FRAME_DIFFS && (bytes.byteLength - 1) % 3 === 0) {
        for (let offset = 1; offset < bytes.byteLength; offset += 3) {
          const idx = (bytes[offset] << 8) | bytes[offset + 1];
          const mat = bytes[offset + 2];
          if (idx >= 0 && idx < entry.grid.length && mat <= 3) {
            entry.grid[idx] = mat;
          }
        }
        entry.dirty = true;
      }
    }

    function openChunkSocket(entry) {
      if (entry.closed) return;
      const proto = location.protocol === "https:" ? "wss:" : "ws:";
      const wsUrl = \`\${proto}//\${location.host}/ws/chunk?cx=\${entry.cx}&cy=\${entry.cy}&pid=\${encodeURIComponent(playerId)}\`;
      const ws = new WebSocket(wsUrl);
      ws.binaryType = "arraybuffer";
      entry.ws = ws;
      entry.status = "connecting";

      ws.addEventListener("open", () => {
        if (entry.ws !== ws || entry.closed) return;
        entry.status = "open";
        updateHud();
      });

      ws.addEventListener("message", (event) => {
        if (entry.ws !== ws || entry.closed) return;
        if (event.data instanceof ArrayBuffer) {
          applyBinaryFrame(entry, event.data);
          return;
        }
        if (typeof event.data === "string") {
          try {
            const msg = JSON.parse(event.data);
            if (msg.type === "cursor" && typeof msg.playerId === "string" && msg.playerId !== playerId) {
              remoteCursors.set(msg.playerId, {
                playerId: msg.playerId,
                color: msg.color || "#4cc9f0",
                wx: entry.cx * CHUNK_SIZE + msg.x,
                wy: entry.cy * CHUNK_SIZE + msg.y,
                material: msg.material,
                seenMs: performance.now(),
              });
            } else if (msg.type === "cursor_leave" && typeof msg.playerId === "string") {
              remoteCursors.delete(msg.playerId);
            }
          } catch {
            // Ignore malformed telemetry.
          }
        }
      });

      ws.addEventListener("close", () => {
        if (entry.ws !== ws || entry.closed) return;
        entry.status = "closed";
        entry.reconnectTimer = setTimeout(() => openChunkSocket(entry), 1000);
        updateHud();
      });
    }

    function subscribeChunk(cx, cy) {
      const key = chunkKey(cx, cy);
      if (chunks.has(key)) return;

      const offscreen = document.createElement("canvas");
      offscreen.width = CHUNK_SIZE;
      offscreen.height = CHUNK_SIZE;
      const offCtx = offscreen.getContext("2d");
      const imageData = offCtx.createImageData(CHUNK_SIZE, CHUNK_SIZE);

      const entry = {
        cx,
        cy,
        key,
        grid: new Uint8Array(CHUNK_SIZE * CHUNK_SIZE),
        offscreen,
        offCtx,
        imageData,
        dirty: true,
        ws: null,
        status: "connecting",
        closed: false,
        reconnectTimer: null,
      };
      chunks.set(key, entry);
      openChunkSocket(entry);
    }

    function unsubscribeChunk(key) {
      const entry = chunks.get(key);
      if (!entry) return;
      entry.closed = true;
      if (entry.reconnectTimer !== null) {
        clearTimeout(entry.reconnectTimer);
      }
      if (entry.ws) {
        entry.ws.close(1000, "Left viewport");
      }
      chunks.delete(key);
    }

    function syncSubscriptions() {
      const viewCellsW = Math.max(1, canvas.width / CELL_PX);
      const viewCellsH = Math.max(1, canvas.height / CELL_PX);
      const desired = computeVisibleChunks(cameraX, cameraY, viewCellsW, viewCellsH);
      const desiredKeys = new Set(desired.map((c) => chunkKey(c.cx, c.cy)));

      for (const key of chunks.keys()) {
        if (!desiredKeys.has(key)) {
          unsubscribeChunk(key);
        }
      }
      for (const c of desired) {
        const key = chunkKey(c.cx, c.cy);
        if (!chunks.has(key)) {
          subscribeChunk(c.cx, c.cy);
        }
      }
      updateHud();
    }

    function updateHud() {
      let openCount = 0;
      for (const entry of chunks.values()) {
        if (entry.status === "open") openCount += 1;
      }
      const centerWx = Math.floor(cameraX + canvas.width / (2 * CELL_PX));
      const centerWy = Math.floor(cameraY + canvas.height / (2 * CELL_PX));
      const centerLoc = worldCellToChunkLocal(centerWx, centerWy);
      hudEl.textContent =
        \`Center chunk (\${centerLoc.cx}, \${centerLoc.cy}) | Active WS: \${openCount}/\${chunks.size} | Pan: WASD / Arrows / Right-drag / Space+drag\`;
    }

    function resizeCanvas() {
      const rect = canvas.parentElement.getBoundingClientRect();
      canvas.width = Math.max(1, Math.floor(rect.width));
      canvas.height = Math.max(1, Math.floor(rect.height));
      ctx.imageSmoothingEnabled = false;
      syncSubscriptions();
    }

    function paintAtClient(clientX, clientY) {
      const rect = canvas.getBoundingClientRect();
      const wx = cameraX + (clientX - rect.left) / CELL_PX;
      const wy = cameraY + (clientY - rect.top) / CELL_PX;
      const loc = worldCellToChunkLocal(wx, wy);

      const paintKey = \`\${loc.cx},\${loc.cy},\${loc.lx},\${loc.ly},\${selectedMaterial}\`;
      if (paintKey === lastPaintedKey) return;
      lastPaintedKey = paintKey;

      const entry = chunks.get(chunkKey(loc.cx, loc.cy));
      if (!entry) return;

      // Optimistic local write for instant feedback while the WebSocket command flies to the DO.
      entry.grid[loc.ly * CHUNK_SIZE + loc.lx] = selectedMaterial;
      entry.dirty = true;

      if (entry.ws && entry.ws.readyState === WebSocket.OPEN) {
        entry.ws.send(JSON.stringify({
          type: "paint",
          x: loc.lx,
          y: loc.ly,
          material: selectedMaterial,
        }));
      }
    }

    canvas.addEventListener("contextmenu", (e) => e.preventDefault());

    canvas.addEventListener("pointerdown", (event) => {
      canvas.setPointerCapture(event.pointerId);
      const wantsPan = event.button === 1 || event.button === 2 || spaceHeld;
      if (wantsPan) {
        mode = "pan";
        lastPanClientX = event.clientX;
        lastPanClientY = event.clientY;
        canvas.classList.add("panning");
      } else if (event.button === 0) {
        mode = "paint";
        lastPaintedKey = "";
        paintAtClient(event.clientX, event.clientY);
      }
    });

    function sendCursorAtClient(clientX, clientY) {
      const now = performance.now();
      if (now - lastCursorSentMs < 50) return;
      lastCursorSentMs = now;

      const rect = canvas.getBoundingClientRect();
      const wx = cameraX + (clientX - rect.left) / CELL_PX;
      const wy = cameraY + (clientY - rect.top) / CELL_PX;
      const loc = worldCellToChunkLocal(wx, wy);
      const entry = chunks.get(chunkKey(loc.cx, loc.cy));
      if (entry && entry.ws && entry.ws.readyState === WebSocket.OPEN) {
        entry.ws.send(JSON.stringify({
          type: "cursor",
          x: loc.lx,
          y: loc.ly,
          material: selectedMaterial,
        }));
      }
    }

    canvas.addEventListener("pointermove", (event) => {
      if (mode === "pan") {
        const dxPx = event.clientX - lastPanClientX;
        const dyPx = event.clientY - lastPanClientY;
        lastPanClientX = event.clientX;
        lastPanClientY = event.clientY;
        cameraX -= dxPx / CELL_PX;
        cameraY -= dyPx / CELL_PX;
        syncSubscriptions();
      } else if (mode === "paint") {
        paintAtClient(event.clientX, event.clientY);
        sendCursorAtClient(event.clientX, event.clientY);
      } else {
        sendCursorAtClient(event.clientX, event.clientY);
      }
    });

    const stopPointer = () => {
      mode = "idle";
      lastPaintedKey = "";
      canvas.classList.remove("panning");
    };
    canvas.addEventListener("pointerup", stopPointer);
    canvas.addEventListener("pointercancel", stopPointer);

    window.addEventListener("keydown", (event) => {
      if (event.code === "Space") {
        spaceHeld = true;
        return;
      }
      if (event.key >= "0" && event.key <= "3") {
        selectedMaterial = Number(event.key);
        document.querySelectorAll("button[data-mat]").forEach((btn) => {
          btn.classList.toggle("active", Number(btn.dataset.mat) === selectedMaterial);
        });
        return;
      }
      keysHeld.add(event.code);
    });

    window.addEventListener("keyup", (event) => {
      if (event.code === "Space") {
        spaceHeld = false;
      }
      keysHeld.delete(event.code);
    });

    document.querySelectorAll("button[data-mat]").forEach((btn) => {
      btn.addEventListener("click", () => {
        selectedMaterial = Number(btn.dataset.mat);
        document.querySelectorAll("button[data-mat]").forEach((other) => {
          other.classList.toggle("active", other === btn);
        });
      });
    });

    document.getElementById("gridBtn").addEventListener("click", (event) => {
      showChunkGrid = !showChunkGrid;
      event.currentTarget.classList.toggle("active", showChunkGrid);
    });

    function jumpToChunk(cx, cy) {
      const viewCellsW = canvas.width / CELL_PX;
      const viewCellsH = canvas.height / CELL_PX;
      cameraX = cx * CHUNK_SIZE + CHUNK_SIZE / 2 - viewCellsW / 2;
      cameraY = cy * CHUNK_SIZE + CHUNK_SIZE / 2 - viewCellsH / 2;
      syncSubscriptions();
    }

    document.getElementById("frontierBtn").addEventListener("click", () => {
      jumpToChunk(frontierSpawn.cx, frontierSpawn.cy);
    });

    document.getElementById("homeBtn").addEventListener("click", () => {
      jumpToChunk(0, 0);
    });

    document.getElementById("clearBtn").addEventListener("click", () => {
      const centerWx = Math.floor(cameraX + canvas.width / (2 * CELL_PX));
      const centerWy = Math.floor(cameraY + canvas.height / (2 * CELL_PX));
      const loc = worldCellToChunkLocal(centerWx, centerWy);
      const entry = chunks.get(chunkKey(loc.cx, loc.cy));
      if (entry && entry.ws && entry.ws.readyState === WebSocket.OPEN) {
        entry.ws.send(JSON.stringify({ type: "clear" }));
      }
    });

    function renderLoop() {
      // Smooth keyboard panning via WASD or Arrow keys.
      const panSpeedCells = 2.5;
      let moved = false;
      if (keysHeld.has("ArrowLeft") || keysHeld.has("KeyA")) { cameraX -= panSpeedCells; moved = true; }
      if (keysHeld.has("ArrowRight") || keysHeld.has("KeyD")) { cameraX += panSpeedCells; moved = true; }
      if (keysHeld.has("ArrowUp") || keysHeld.has("KeyW")) { cameraY -= panSpeedCells; moved = true; }
      if (keysHeld.has("ArrowDown") || keysHeld.has("KeyS")) { cameraY += panSpeedCells; moved = true; }
      if (moved) {
        syncSubscriptions();
      }

      ctx.fillStyle = "#090b10";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.imageSmoothingEnabled = false;

      const chunkPx = CHUNK_SIZE * CELL_PX;
      for (const entry of chunks.values()) {
        if (entry.dirty) {
          repaintChunkOffscreen(entry);
        }
        const screenX = Math.floor((entry.cx * CHUNK_SIZE - cameraX) * CELL_PX);
        const screenY = Math.floor((entry.cy * CHUNK_SIZE - cameraY) * CELL_PX);
        ctx.drawImage(entry.offscreen, screenX, screenY, chunkPx, chunkPx);

        if (showChunkGrid) {
          ctx.strokeStyle = entry.status === "open" ? "rgba(120, 140, 175, 0.25)" : "rgba(244, 211, 94, 0.45)";
          ctx.lineWidth = 1;
          ctx.strokeRect(screenX + 0.5, screenY + 0.5, chunkPx, chunkPx);
          ctx.fillStyle = "rgba(180, 195, 220, 0.65)";
          ctx.font = "11px ui-monospace, monospace";
          ctx.fillText(\`(\${entry.cx}, \${entry.cy})\`, screenX + 6, screenY + 14);
        }
      }

      // Draw live multiplayer cursors (expire stale cursors after 6 seconds).
      const now = performance.now();
      for (const [pid, cur] of remoteCursors.entries()) {
        if (now - cur.seenMs > 6000) {
          remoteCursors.delete(pid);
          continue;
        }
        const sx = Math.floor((cur.wx - cameraX) * CELL_PX);
        const sy = Math.floor((cur.wy - cameraY) * CELL_PX);
        ctx.strokeStyle = cur.color;
        ctx.lineWidth = 2;
        ctx.strokeRect(sx - 1, sy - 1, CELL_PX + 2, CELL_PX + 2);
        ctx.fillStyle = cur.color;
        ctx.font = "10px ui-monospace, monospace";
        ctx.fillText(cur.playerId, sx + CELL_PX + 4, sy + CELL_PX);
      }

      renderMinimap();
      requestAnimationFrame(renderLoop);
    }

    function renderMinimap() {
      const w = minimapCanvas.width;
      const h = minimapCanvas.height;
      minimapCtx.fillStyle = "#090b10";
      minimapCtx.fillRect(0, 0, w, h);

      // Compute bounding box covering both atlas chunks and the current viewport.
      const viewMinCx = Math.floor(cameraX / CHUNK_SIZE);
      const viewMinCy = Math.floor(cameraY / CHUNK_SIZE);
      const viewMaxCx = Math.ceil((cameraX + canvas.width / CELL_PX) / CHUNK_SIZE) - 1;
      const viewMaxCy = Math.ceil((cameraY + canvas.height / CELL_PX) / CHUNK_SIZE) - 1;

      let minCx = viewMinCx - 1;
      let maxCx = viewMaxCx + 1;
      let minCy = viewMinCy - 1;
      let maxCy = viewMaxCy + 1;

      for (const c of atlasChunks) {
        if (c.cx < minCx) minCx = c.cx;
        if (c.cx > maxCx) maxCx = c.cx;
        if (c.cy < minCy) minCy = c.cy;
        if (c.cy > maxCy) maxCy = c.cy;
      }

      const spanX = Math.max(4, maxCx - minCx + 1);
      const spanY = Math.max(4, maxCy - minCy + 1);
      const tilePx = Math.max(8, Math.floor(Math.min(w / spanX, h / spanY)));
      const offsetX = Math.floor((w - spanX * tilePx) / 2);
      const offsetY = Math.floor((h - spanY * tilePx) / 2);
      minimapTransform = { minCx, minCy, tilePx, offsetX, offsetY };

      // Render each populated chunk's 8x8 thumbnail.
      const subPx = tilePx / 8;
      for (const c of atlasChunks) {
        const bx = offsetX + (c.cx - minCx) * tilePx;
        const by = offsetY + (c.cy - minCy) * tilePx;
        for (let ty = 0; ty < 8; ty += 1) {
          for (let tx = 0; tx < 8; tx += 1) {
            const mat = c.thumb[ty * 8 + tx] ?? 0;
            if (mat === 0) continue;
            const rgba = PALETTE_RGBA[mat] ?? PALETTE_RGBA[0];
            minimapCtx.fillStyle = \`rgb(\${rgba[0]}, \${rgba[1]}, \${rgba[2]})\`;
            minimapCtx.fillRect(
              bx + tx * subPx,
              by + ty * subPx,
              Math.ceil(subPx),
              Math.ceil(subPx),
            );
          }
        }
        minimapCtx.strokeStyle = "rgba(120, 140, 175, 0.35)";
        minimapCtx.strokeRect(bx + 0.5, by + 0.5, tilePx, tilePx);
      }

      // Highlight current camera viewport on the minimap.
      const vx = offsetX + (cameraX / CHUNK_SIZE - minCx) * tilePx;
      const vy = offsetY + (cameraY / CHUNK_SIZE - minCy) * tilePx;
      const vw = (canvas.width / CELL_PX / CHUNK_SIZE) * tilePx;
      const vh = (canvas.height / CELL_PX / CHUNK_SIZE) * tilePx;
      minimapCtx.strokeStyle = "#f4d35e";
      minimapCtx.lineWidth = 1.5;
      minimapCtx.strokeRect(vx, vy, vw, vh);
    }

    minimapCanvas.addEventListener("click", (event) => {
      const rect = minimapCanvas.getBoundingClientRect();
      const mx = event.clientX - rect.left;
      const my = event.clientY - rect.top;
      const cx = Math.floor((mx - minimapTransform.offsetX) / minimapTransform.tilePx) + minimapTransform.minCx;
      const cy = Math.floor((my - minimapTransform.offsetY) / minimapTransform.tilePx) + minimapTransform.minCy;
      jumpToChunk(cx, cy);
    });

    async function pollAtlas(initial = false) {
      try {
        const res = await fetch("/api/atlas");
        if (!res.ok) return;
        const data = await res.json();
        atlasChunks = Array.isArray(data.chunks) ? data.chunks : [];
        if (data.spawn && Number.isInteger(data.spawn.cx) && Number.isInteger(data.spawn.cy)) {
          frontierSpawn = data.spawn;
        }
        atlasCountEl.textContent = \`\${atlasChunks.length} chunks\`;
        if (initial && atlasChunks.length > 0) {
          jumpToChunk(frontierSpawn.cx, frontierSpawn.cy);
        }
      } catch {
        // Ignore transient network errors during minimap polling.
      }
    }

    window.addEventListener("resize", resizeCanvas);
    resizeCanvas();
    void pollAtlas(true);
    setInterval(() => { void pollAtlas(false); }, 4000);
    requestAnimationFrame(renderLoop);
  </script>
</body>
</html>
`;

/**
 * Stateless Gate Worker entrypoint:
 * - Serves the vanilla HTML5 canvas UI at GET /
 * - Routes /api/chunk* requests to the deterministic owning ChunkDO via Workers RPC.
 */
export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		// Parse the incoming request URL once so we can inspect pathname and query parameters.
		const url = new URL(request.url);

		// Serve the self-contained HTML5 painter UI at the root path.
		if (request.method === "GET" && url.pathname === "/") {
			return new Response(INDEX_HTML, {
				headers: { "content-type": "text/html; charset=utf-8" },
			});
		}

		// Handle GET /api/atlas — returns global minimap thumbnails and frontier spawn coordinate.
		if (request.method === "GET" && url.pathname === "/api/atlas") {
			const atlasId = env.ATLAS.idFromName("global");
			const atlasStub = env.ATLAS.get(atlasId);
			const snapshot = await atlasStub.getAtlasSnapshot();
			return Response.json(snapshot, {
				headers: { "cache-control": "no-store" },
			});
		}

		// Handle GET /ws/chunk?cx=0&cy=0 — upgrade WebSocket and route to the owning ChunkDO.
		if (request.method === "GET" && url.pathname === "/ws/chunk") {
			// Validate chunk coordinates before resolving a Durable Object stub.
			const coords = parseChunkCoords(url);
			if (coords === null) {
				return Response.json(
					{ error: "Invalid cx or cy query parameter" },
					{ status: 400 },
				);
			}

			// Forward the WebSocket upgrade request to the owning ChunkDO's fetch() handler.
			const stub = getChunkStub(env, coords);
			return stub.fetch(request);
		}

		// Handle GET /api/chunk?cx=0&cy=0 — returns the raw 4,096-byte binary grid.
		if (request.method === "GET" && url.pathname === "/api/chunk") {
			// Validate chunk coordinates before resolving a Durable Object stub.
			const coords = parseChunkCoords(url);
			if (coords === null) {
				return Response.json(
					{ error: "Invalid cx or cy query parameter" },
					{ status: 400 },
				);
			}

			// Fetch the isolated 4,096-byte grid snapshot from the owning ChunkDO over RPC.
			const stub = getChunkStub(env, coords);
			const grid = await stub.getGrid();

			// Copy into an exact-length standalone ArrayBuffer for the HTTP binary response body.
			return new Response(toArrayBuffer(grid), {
				headers: {
					"content-type": "application/octet-stream",
					"cache-control": "no-store",
				},
			});
		}

		// Handle POST /api/chunk/paint?cx=0&cy=0 — paints a single cell and persists to SQLite.
		if (request.method === "POST" && url.pathname === "/api/chunk/paint") {
			// Validate chunk coordinates before routing.
			const coords = parseChunkCoords(url);
			if (coords === null) {
				return Response.json(
					{ error: "Invalid cx or cy query parameter" },
					{ status: 400 },
				);
			}

			// Safely parse the JSON request body, returning HTTP 400 on malformed JSON.
			let rawBody: unknown;
			try {
				rawBody = await request.json();
			} catch {
				return Response.json({ error: "Invalid JSON body" }, { status: 400 });
			}

			// Validate { x, y, material } against INV-BOUNDS before calling the Durable Object.
			const payload = parsePaintPayload(rawBody);
			if (payload === null) {
				return Response.json(
					{ error: "Invalid paint payload; expected valid { x, y, material }" },
					{ status: 400 },
				);
			}

			// Forward the validated paint command (plus chunk coords for seam routing) via Workers RPC.
			const stub = getChunkStub(env, coords);
			const applied = await stub.paintCell(
				payload.x,
				payload.y,
				payload.material,
				coords.cx,
				coords.cy,
			);

			// Return HTTP 400 if the DO rejected the command, or 200 OK if persisted.
			if (!applied) {
				return Response.json(
					{ error: "Paint command rejected" },
					{ status: 400 },
				);
			}

			return Response.json({ ok: true });
		}

		// Handle POST /api/chunk/clear?cx=0&cy=0 — resets the chunk to all EMPTY (0).
		if (request.method === "POST" && url.pathname === "/api/chunk/clear") {
			// Validate chunk coordinates before routing.
			const coords = parseChunkCoords(url);
			if (coords === null) {
				return Response.json(
					{ error: "Invalid cx or cy query parameter" },
					{ status: 400 },
				);
			}

			// Ask the owning ChunkDO to zero its RAM grid and persist the empty snapshot.
			const stub = getChunkStub(env, coords);
			await stub.clearGrid();
			return Response.json({ ok: true });
		}

		// Any unmatched route or HTTP method receives a clean 404 Not Found.
		return new Response("Not Found", { status: 404 });
	},
} satisfies ExportedHandler<Env>;
