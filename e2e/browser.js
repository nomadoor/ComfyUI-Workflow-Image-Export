import { chromium } from "playwright";

// Nodes 2.0 export records the tab through getDisplayMedia, which needs a headed
// browser that accepts the tab-capture prompt on its own.
export function launchBrowser() {
  return chromium.launch({
    headless: false,
    args: [
      "--auto-accept-this-tab-capture",
      "--auto-select-tab-capture-source-by-title=ComfyUI",
      "--enable-usermedia-screen-capturing",
      // Without a window manager (Xvfb) the window would stay smaller than the viewport.
      "--window-size=1600,1000",
    ],
  });
}

async function waitForComfyUI(page) {
  await page.waitForFunction(() => window.app?.graph && window.LiteGraph && window.__cwie__, null, { timeout: 120_000 });
  // Close whatever the frontend opened on start (templates, release notes).
  await page.keyboard.press("Escape");
  await page.waitForTimeout(1500);
}

// Each case starts from a fresh page so nodes and media elements of the last case cannot linger.
export async function reloadComfyUI(page) {
  await page.reload();
  await waitForComfyUI(page);
}

// server comes from startComfyUI: its url and the path the extension is served at.
export async function openComfyUI(browser, { url, extension }, renderer) {
  const context = await browser.newContext({ viewport: { width: 1600, height: 900 } });
  const settings = {
    "Comfy.VueNodes.Enabled": renderer === "node2",
    "Comfy.TutorialCompleted": true,
  };
  for (const [id, value] of Object.entries(settings)) {
    await context.request.post(`${url}/settings/${id}`, { data: value });
  }
  const page = await context.newPage();
  const logs = [];
  page.on("console", (msg) => logs.push(`[${msg.type()}] ${msg.text()}`));
  page.on("pageerror", (error) => logs.push(`[pageerror] ${error.stack || error}`));
  await page.goto(url);
  await waitForComfyUI(page);
  const extensionUrl = `${extension}/js`;
  const info = await page.evaluate(async (extensionUrl) => {
    const { detectBackend } = await import(`${extensionUrl}/core/detect.js`);
    return { frontend: window.__COMFYUI_FRONTEND_VERSION__ || null, backend: detectBackend() };
  }, extensionUrl);
  return { context, page, logs, extensionUrl, ...info };
}

// spec.nodes: [{ id, type, pos, size, marker, widgets: { name: value }, selected }]
// spec.links: [[fromId, outputSlot, toId, inputSlot]]
// Marker nodes get a title and body colour that no other part of the UI uses,
// so the export can be read back by colour instead of against a golden image.
export async function buildGraph(page, spec) {
  await page.evaluate(async ({ nodes, links }) => {
    const app = window.app;
    app.graph.clear();
    const created = new Map();
    for (const item of nodes) {
      const node = window.LiteGraph.createNode(item.type);
      if (!node) throw new Error(`node type ${item.type} is not registered`);
      node.pos = item.pos;
      if (item.size) node.size = item.size;
      if (item.marker) {
        node.color = item.marker;
        node.bgcolor = item.marker;
      }
      app.graph.add(node);
      for (const [name, value] of Object.entries(item.widgets || {})) {
        const widget = node.widgets?.find((w) => w.name === name);
        if (!widget) throw new Error(`${item.type} has no widget ${name}`);
        widget.value = value;
        widget.callback?.(value, app.canvas, node);
      }
      created.set(item.id, node);
    }
    for (const [from, out, to, input] of links || []) {
      created.get(from).connect(out, created.get(to), input);
    }
    const selected = nodes.filter((item) => item.selected).map((item) => created.get(item.id));
    app.canvas.deselectAll();
    if (selected.length) app.canvas.selectItems(selected);
    app.canvas.ds.scale = 1;
    app.canvas.ds.offset[0] = 40;
    app.canvas.ds.offset[1] = 80;
    app.graph.setDirtyCanvas(true, true);
    window.__cwieE2eNodes = created;
  }, spec);
  // Let Vue mount node components, then wait for media previews to have pixels.
  await page.waitForTimeout(spec.settleMs ?? 2500);
  await page.waitForFunction(() => {
    const nodes = [...window.__cwieE2eNodes.values()];
    const images = [...document.querySelectorAll("img"), ...nodes.flatMap((node) => node.imgs || [])];
    return images.every((img) => img.complete) &&
      [...document.querySelectorAll("video")].every((video) => video.readyState >= 2);
  }, null, { timeout: 30_000 });
  // Media previews grow their nodes, so report the geometry the export will see.
  return page.evaluate(() => Object.fromEntries([...window.__cwieE2eNodes].map(([id, node]) => [
    id, { pos: [node.pos[0], node.pos[1]], size: [node.size[0], node.size[1]] },
  ])));
}

export async function exportImage({ page, extensionUrl }, overrides = {}) {
  const result = await page.evaluate(async ({ extensionUrl, overrides }) => {
    const { capture, detectBackendType } = await import(`${extensionUrl}/core/capture/index.js`);
    const { DEFAULTS } = await import(`${extensionUrl}/core/settings_state.js`);
    const { resolveExportCaptureOptions } = await import(`${extensionUrl}/core/node2_export_policy.js`);
    const state = { ...DEFAULTS, scopeSelected: false, scopeOpacity: 40, debug: true, ...overrides };
    const options = resolveExportCaptureOptions(state, { isNode2Backend: detectBackendType() === "node2" });
    const blob = await capture(options);
    // Kept for analyzeImage, so the image does not travel back into the page.
    window.__cwieE2eLastExport = blob;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return { base64: btoa(binary), type: blob.type, warnings: blob.cwieWarnings || [] };
  }, { extensionUrl, overrides });
  const { base64, ...rest } = result;
  return { ...rest, bytes: Buffer.from(base64, "base64") };
}

// Reads the last export back in the page: where the marker colour sits, and how
// much of the image outside the nodes differs from the background colour.
export async function analyzeImage(page, { marker, background, nodes, probes }) {
  return page.evaluate(async ({ marker, background, nodes, probes }) => {
    const bitmap = await createImageBitmap(window.__cwieE2eLastExport);
    const { width, height } = bitmap;
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close();
    const data = ctx.getImageData(0, 0, width, height).data;
    const parse = (hex) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
    const near = (i, rgb, tol) =>
      Math.abs(data[i] - rgb[0]) <= tol && Math.abs(data[i + 1] - rgb[1]) <= tol && Math.abs(data[i + 2] - rgb[2]) <= tol;

    // Connected areas of the marker colour, sampled on a grid to stay fast on big exports.
    const step = Math.max(1, Math.floor(Math.sqrt((width * height) / 4_000_000)));
    const gw = Math.ceil(width / step);
    const gh = Math.ceil(height / step);
    const markerRgb = parse(marker);
    const mask = new Uint8Array(gw * gh);
    for (let gy = 0; gy < gh; gy += 1) {
      for (let gx = 0; gx < gw; gx += 1) {
        if (near(((gy * step) * width + gx * step) * 4, markerRgb, 48)) mask[gy * gw + gx] = 1;
      }
    }
    const blobs = [];
    const stack = [];
    for (let start = 0; start < mask.length; start += 1) {
      if (mask[start] !== 1) continue;
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, area = 0;
      mask[start] = 2;
      stack.push(start);
      while (stack.length) {
        const p = stack.pop();
        const x = p % gw, y = (p - x) / gw;
        area += 1;
        minX = Math.min(minX, x); maxX = Math.max(maxX, x);
        minY = Math.min(minY, y); maxY = Math.max(maxY, y);
        for (const q of [x > 0 ? p - 1 : -1, x < gw - 1 ? p + 1 : -1, y > 0 ? p - gw : -1, y < gh - 1 ? p + gw : -1]) {
          if (q >= 0 && mask[q] === 1) { mask[q] = 2; stack.push(q); }
        }
      }
      blobs.push({ x: minX * step, y: minY * step, w: (maxX - minX + 1) * step, h: (maxY - minY + 1) * step, area: area * step * step });
    }
    // A Classic node's title and body are split by a 1px line; join parts that touch.
    for (let merged = true; merged;) {
      merged = false;
      for (let i = 0; i < blobs.length && !merged; i += 1) {
        for (let j = i + 1; j < blobs.length && !merged; j += 1) {
          const a = blobs[i], b = blobs[j], gap = 4 * step;
          if (a.x - gap > b.x + b.w || b.x - gap > a.x + a.w || a.y - gap > b.y + b.h || b.y - gap > a.y + a.h) continue;
          const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
          blobs[i] = { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y, area: a.area + b.area };
          blobs.splice(j, 1);
          merged = true;
        }
      }
    }
    for (let i = blobs.length - 1; i >= 0; i -= 1) {
      if (blobs[i].w < 24 || blobs[i].h < 24) blobs.splice(i, 1);
    }

    // Fit image = graph * scale + offset from the marker nodes, matched in reading order.
    const sortKey = (a, b) => (a.y - b.y) || (a.x - b.x);
    const markerNodes = nodes.filter((n) => n.marker).map((n) => ({ ...n, x: n.pos[0], y: n.pos[1] })).sort(sortKey);
    // Blobs whose tops are within a quarter of a node height share a row; rows read left to right.
    const byTop = [...blobs].sort((a, b) => a.y - b.y);
    const rowGap = 0.25 * (byTop.map((b) => b.h).sort((a, b) => a - b)[Math.floor(byTop.length / 2)] || 0);
    const rows = [];
    for (const blob of byTop) {
      const row = rows.at(-1);
      if (row && blob.y - row[0].y <= rowGap) row.push(blob);
      else rows.push([blob]);
    }
    const sortedBlobs = rows.flatMap((row) => row.sort((a, b) => a.x - b.x));
    let fit = null;
    if (markerNodes.length >= 2 && sortedBlobs.length === markerNodes.length) {
      const solve = (gs, is) => {
        const n = gs.length, mg = gs.reduce((s, v) => s + v, 0) / n, mi = is.reduce((s, v) => s + v, 0) / n;
        let num = 0, den = 0;
        gs.forEach((g, k) => { num += (g - mg) * (is[k] - mi); den += (g - mg) ** 2; });
        return den ? { scale: num / den, offset: mi - (num / den) * mg } : null;
      };
      const fx = solve(markerNodes.map((n) => n.pos[0] + n.size[0] / 2), sortedBlobs.map((b) => b.x + b.w / 2));
      const fy = solve(markerNodes.map((n) => n.pos[1] + n.size[1] / 2), sortedBlobs.map((b) => b.y + b.h / 2));
      // Marker nodes must differ in both x and y, or one scale cannot be measured.
      if (fx && fy) {
        const errors = markerNodes.map((n, k) => {
          const b = sortedBlobs[k];
          return Math.hypot(
            (b.x + b.w / 2) - (fx.offset + fx.scale * (n.pos[0] + n.size[0] / 2)),
            (b.y + b.h / 2) - (fy.offset + fy.scale * (n.pos[1] + n.size[1] / 2)),
          ) / (fx.scale * Math.min(n.size[0], n.size[1]));
        });
        fit = { sx: fx.scale, sy: fy.scale, ox: fx.offset, oy: fy.offset, worstError: Math.max(...errors) };
      }
    }

    // Pixels outside every node (title and a margin included): how many are not the
    // background colour, and how many are not transparent.
    const bgRgb = background ? parse(background) : null;
    let stray = null;
    if (fit) {
      const pad = 48;
      const rects = nodes.map((n) => ({
        x0: fit.ox + fit.sx * (n.pos[0] - pad),
        y0: fit.oy + fit.sy * (n.pos[1] - pad - 40),
        x1: fit.ox + fit.sx * (n.pos[0] + n.size[0] + pad),
        y1: fit.oy + fit.sy * (n.pos[1] + n.size[1] + pad),
      }));
      let outside = 0, off = 0, opaque = 0;
      for (let y = 0; y < height; y += step * 2) {
        for (let x = 0; x < width; x += step * 2) {
          if (rects.some((r) => x >= r.x0 && x <= r.x1 && y >= r.y0 && y <= r.y1)) continue;
          const i = (y * width + x) * 4;
          outside += 1;
          if (bgRgb && !near(i, bgRgb, 12)) off += 1;
          if (data[i + 3] > 10) opaque += 1;
        }
      }
      stray = { outside, ratio: outside ? off / outside : 0, opaqueRatio: outside ? opaque / outside : 0 };
    }

    // probes: { name: { rect: [x, y, w, h] in graph space, color } } -> pixel counts in that area.
    const probeStats = {};
    for (const [name, probe] of Object.entries(probes || {})) {
      if (!fit) break;
      const [gx, gy, gw2, gh2] = probe.rect;
      const x0 = Math.max(0, Math.floor(fit.ox + fit.sx * gx));
      const y0 = Math.max(0, Math.floor(fit.oy + fit.sy * gy));
      const x1 = Math.min(width, Math.ceil(fit.ox + fit.sx * (gx + gw2)));
      const y1 = Math.min(height, Math.ceil(fit.oy + fit.sy * (gy + gh2)));
      const colorRgb = probe.color ? parse(probe.color) : null;
      let total = 0, offBackground = 0, matches = 0, bright = 0;
      for (let y = y0; y < y1; y += 1) {
        for (let x = x0; x < x1; x += 1) {
          const i = (y * width + x) * 4;
          total += 1;
          if (bgRgb && !near(i, bgRgb, 12)) offBackground += 1;
          if (colorRgb && near(i, colorRgb, 48)) matches += 1;
          if (data[i] + data[i + 1] + data[i + 2] > 3 * 150) bright += 1;
        }
      }
      probeStats[name] = { total, offBackground: offBackground / (total || 1), matches: matches / (total || 1), bright: bright / (total || 1) };
    }
    return { width, height, blobs: sortedBlobs, fit, stray, probes: probeStats };
  }, { marker, background, nodes, probes });
}
