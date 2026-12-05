import test from "node:test";
import assert from "node:assert/strict";
import { inflateSync } from "node:zlib";

import { encodePngFromTiles } from "../../web/js/export/tiled_png_encoder.js";

function color(x, y) {
  return [x & 0xff, (x >>> 8) & 0xff, y & 0xff, 255];
}

function renderTile(tileX, tileY, tileW, tileH) {
  return {
    getContext: () => ({
      getImageData() {
        const data = new Uint8ClampedArray(tileW * tileH * 4);
        for (let y = 0; y < tileH; y += 1) {
          for (let x = 0; x < tileW; x += 1) {
            data.set(color(tileX + x, tileY + y), (y * tileW + x) * 4);
          }
        }
        return { data };
      },
    }),
  };
}

function inflateIdat(bytes) {
  const idat = [];
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0);
    if (new TextDecoder().decode(bytes.subarray(offset + 4, offset + 8)) === "IDAT") {
      idat.push(bytes.subarray(offset + 8, offset + 8 + length));
    }
    offset += 12 + length;
  }
  return inflateSync(Buffer.concat(idat));
}

for (const level of [0, 7]) {
  test(`tiled PNG encoder writes every pixel across tiles at compression ${level}`, async () => {
    const width = 2500;
    const height = 3;
    const blob = await encodePngFromTiles(width, height, renderTile, null, null, level);
    const raw = inflateIdat(new Uint8Array(await blob.arrayBuffer()));
    assert.equal(raw.length, height * (1 + width * 4));
    for (const y of [0, 2]) {
      const row = y * (1 + width * 4);
      assert.equal(raw[row], 0);
      for (const x of [0, 2047, 2048, 2499]) {
        const pixel = row + 1 + x * 4;
        assert.deepEqual([...raw.subarray(pixel, pixel + 4)], color(x, y), `pixel ${x},${y}`);
      }
    }
  });
}
