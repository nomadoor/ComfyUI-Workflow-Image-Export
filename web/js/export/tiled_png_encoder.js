import { toUint32, concatUint8, crc32 } from "../core/utils.js";
import { TILE_SIZE } from "./limits.js";

function createPngChunk(type, data) {
  const typeBytes = new TextEncoder().encode(type);
  const lengthBytes = toUint32(data.length);
  const crcBytes = toUint32(crc32(concatUint8(typeBytes, data)));
  return concatUint8(lengthBytes, typeBytes, data, crcBytes);
}

export async function encodePngFromTiles(width, height, renderTile, onProgress, perfLog) {
  const signature = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = new Uint8Array(13);
  ihdr.set(toUint32(width), 0);
  ihdr.set(toUint32(height), 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const ihdrChunk = createPngChunk("IHDR", ihdr);

  const tilesX = Math.ceil(width / TILE_SIZE);
  const tilesY = Math.ceil(height / TILE_SIZE);
  const totalTiles = Math.max(1, tilesX * tilesY);
  perfLog?.("tile.encode.start", {
    width,
    height,
    tilesX,
    tilesY,
    totalTiles,
  });
  let completedTiles = 0;

  const rawStream = new ReadableStream({
    start(controller) {
      (async () => {
        for (let tileY = 0; tileY < height; tileY += TILE_SIZE) {
          const tileH = Math.min(TILE_SIZE, height - tileY);
          const rowTiles = [];
          for (let tileX = 0; tileX < width; tileX += TILE_SIZE) {
            const tileW = Math.min(TILE_SIZE, width - tileX);
            const tileCanvas = await renderTile(tileX, tileY, tileW, tileH);
            const tileCtx = tileCanvas.getContext("2d", { alpha: true });
            if (!tileCtx) {
              controller.error(new Error("tile context unavailable"));
              return;
            }
            const data = tileCtx.getImageData(0, 0, tileW, tileH).data;
            rowTiles.push({ tileW, data });
            completedTiles += 1;
            if (onProgress) {
              onProgress(completedTiles / totalTiles);
            }
          }
          for (let row = 0; row < tileH; row += 1) {
            const line = new Uint8Array(1 + width * 4);
            line[0] = 0;
            let offset = 1;
            for (const tile of rowTiles) {
              const start = row * tile.tileW * 4;
              const end = start + tile.tileW * 4;
              line.set(tile.data.subarray(start, end), offset);
              offset += tile.tileW * 4;
            }
            controller.enqueue(line);
          }
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
        controller.close();
      })().catch((err) => controller.error(err));
    },
  });

  const compressed = await timeSpan(
    perfLog,
    "tile.encode.compress",
    () => new Response(rawStream.pipeThrough(new CompressionStream("deflate"))).arrayBuffer()
  );

  const idatChunk = createPngChunk("IDAT", new Uint8Array(compressed));
  const iendChunk = createPngChunk("IEND", new Uint8Array());
  const png = concatUint8(signature, ihdrChunk, idatChunk, iendChunk);
  perfLog?.("tile.encode.done");
  return new Blob([png], { type: "image/png" });
}

function timeSpan(log, label, fn) {
  if (!log) return fn();
  const t0 = typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
  const result = fn();
  return Promise.resolve(result).finally(() => {
    const now = typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : Date.now();
    log(label, { ms: Math.round(now - t0) });
  });
}
