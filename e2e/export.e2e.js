import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { startComfyUI } from "./comfyui.js";
import { analyzeImage, buildGraph, exportImage, launchBrowser, openComfyUI, reloadComfyUI } from "./browser.js";

const MARKER = "#ff00ff";
const BACKGROUND = "#203040";
const OUT_DIR = path.resolve(process.env.E2E_OUT || "e2e-output");
const HEAVY_TEXT = Array.from({ length: 12 }, () => "████████████████████████████████").join("\n\n");

let server;
let browser;

before(async () => {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  server = await startComfyUI(OUT_DIR);
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
  await server?.stop();
});

function markerGrid(rows, cols, prefix = "m") {
  const nodes = [];
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      nodes.push({ id: `${prefix}${row}_${col}`, type: "VAEDecode", pos: [col * 420, row * 360], size: [300, 200], marker: MARKER });
    }
  }
  return nodes;
}

// Two marker nodes, apart in x and y, give the analysis its graph-to-image mapping.
function anchors() {
  return [
    { id: "anchorA", type: "VAEDecode", pos: [0, 0], size: [300, 200], marker: MARKER },
    { id: "anchorB", type: "VAEDecode", pos: [900, 120], size: [300, 200], marker: MARKER },
  ];
}

function bodyRect(geometry, inset = 0) {
  return [geometry.pos[0] + inset, geometry.pos[1] + inset, geometry.size[0] - inset * 2, geometry.size[1] - inset * 2];
}

function readPngText(bytes, keyword) {
  let offset = 8;
  while (offset + 8 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    if (type === "tEXt") {
      const body = bytes.subarray(offset + 8, offset + 8 + length);
      const split = body.indexOf(0);
      if (body.toString("latin1", 0, split) === keyword) return body.subarray(split + 1).toString("utf8");
    }
    offset += 12 + length;
  }
  return null;
}

for (const renderer of ["legacy", "node2"]) {
  describe(renderer, () => {
    let session;

    before(async () => {
      session = await openComfyUI(browser, server.url, renderer);
      assert.equal(session.backend, renderer, `the page came up as ${session.backend}`);
    });

    after(async () => {
      if (!session) return;
      fs.writeFileSync(path.join(OUT_DIR, `${session.frontend}-${renderer}-console.log`), session.logs.join("\n"));
      await session.context.close();
    });

    // Builds the graph, exports it, saves the file, and reads it back.
    async function run(name, nodes, { links, options, probes, settleMs, beforeExport } = {}) {
      await reloadComfyUI(session.page);
      const geometry = await buildGraph(session.page, { nodes, links, settleMs });
      await beforeExport?.(session.page);
      const exported = await exportImage(session.page, { background: "solid", solidColor: BACKGROUND, ...options });
      const ext = exported.type === "image/webp" ? "webp" : "png";
      fs.writeFileSync(path.join(OUT_DIR, `${session.frontend}-${renderer}-${name}.${ext}`), exported.bytes);
      const placed = nodes.map((node) => ({ ...node, ...geometry[node.id] }));
      const background = (options?.background ?? "solid") === "solid" ? BACKGROUND : null;
      const analysis = await analyzeImage(session.page, {
        marker: MARKER,
        background,
        nodes: placed,
        probes: probes?.(geometry),
      });
      return { exported, analysis, geometry };
    }

    function assertNodesInPlace(analysis, count) {
      assert.equal(analysis.blobs.length, count, `expected ${count} marker nodes in the export, found ${analysis.blobs.length}`);
      assert.ok(analysis.fit, "marker nodes could not be matched to the graph");
      assert.ok(analysis.fit.sx > 0 && analysis.fit.sy > 0, `the export is flipped (${analysis.fit.sx}, ${analysis.fit.sy})`);
      assert.ok(analysis.fit.worstError < 0.1, `a node is out of place (error ${analysis.fit.worstError.toFixed(3)})`);
      assert.ok(Math.abs(analysis.fit.sx - analysis.fit.sy) / analysis.fit.sx < 0.03, `x and y scales differ (${analysis.fit.sx}, ${analysis.fit.sy})`);
    }

    function assertNoStrayUi(analysis) {
      assert.ok(analysis.stray, "background check did not run");
      assert.ok(analysis.stray.ratio < 0.003, `${(analysis.stray.ratio * 100).toFixed(2)}% of the background is not background (UI in the export?)`);
    }

    async function hasNodeType(type) {
      return session.page.evaluate((t) => Boolean(window.LiteGraph.registered_node_types[t]), type);
    }

    test("context menu opens the dialog and Export downloads a PNG", async () => {
      const { page } = session;
      await reloadComfyUI(page);
      await buildGraph(page, { nodes: markerGrid(1, 2) });
      await page.mouse.click(800, 750, { button: "right" });
      await page.getByText("Export Workflow Image", { exact: false }).first().click();
      const dialog = page.locator(".cwie-dialog");
      await dialog.waitFor({ state: "visible" });
      const download = page.waitForEvent("download", { timeout: 120_000 });
      await dialog.locator("button", { hasText: /^Export/ }).click();
      const file = await (await download).path();
      assert.ok(file, "the download did not finish");
      const bytes = fs.readFileSync(file);
      assert.equal(bytes.toString("latin1", 1, 4), "PNG");
      assert.ok(readPngText(bytes, "workflow"), "the downloaded PNG has no workflow");
      await dialog.waitFor({ state: "detached", timeout: 30_000 }).catch(() => page.keyboard.press("Escape"));
    });

    test("nodes are drawn in place and no UI shows", async () => {
      const { analysis } = await run("grid", markerGrid(2, 3));
      assertNodesInPlace(analysis, 6);
      assert.ok(Math.abs(analysis.fit.sx - 1) < 0.05, `export scale is ${analysis.fit.sx}, expected 1`);
      assertNoStrayUi(analysis);
    });

    test("links are drawn", async () => {
      const nodes = [
        { id: "a", type: "VAEDecode", pos: [0, 0], size: [300, 200], marker: MARKER },
        { id: "b", type: "PreviewImage", pos: [700, 120], size: [300, 200], marker: MARKER },
      ];
      const { analysis } = await run("links", nodes, {
        links: [["a", 0, "b", 0]],
        probes: () => ({ gap: { rect: [340, -20, 320, 360] } }),
      });
      assertNodesInPlace(analysis, 2);
      assert.ok(analysis.probes.gap.offBackground > 0.004, `no link between the nodes (${analysis.probes.gap.offBackground})`);
    });

    test("Markdown note text is drawn", async () => {
      const note = (text) => [...anchors(), { id: "note", type: "MarkdownNote", pos: [0, 300], size: [800, 420], widgets: { text } }];
      const probes = (g) => ({ body: { rect: bodyRect(g.note, 24) } });
      const empty = await run("markdown-empty", note(""), { probes });
      const full = await run("markdown", note(HEAVY_TEXT), { probes });
      assertNodesInPlace(empty.analysis, 2);
      assertNodesInPlace(full.analysis, 2);
      const gain = full.analysis.probes.body.bright - empty.analysis.probes.body.bright;
      assert.ok(gain > 0.05, `Markdown text did not show up (bright ${empty.analysis.probes.body.bright} -> ${full.analysis.probes.body.bright})`);
    });

    test("text widget (DOM textarea) is drawn", async () => {
      const prompt = (text) => [...anchors(), { id: "clip", type: "CLIPTextEncode", pos: [0, 300], size: [800, 420], widgets: { text } }];
      const probes = (g) => ({ body: { rect: bodyRect(g.clip, 40) } });
      const empty = await run("textarea-empty", prompt(""), { probes });
      const full = await run("textarea", prompt(HEAVY_TEXT), { probes });
      assertNodesInPlace(empty.analysis, 2);
      assertNodesInPlace(full.analysis, 2);
      const gain = full.analysis.probes.body.bright - empty.analysis.probes.body.bright;
      assert.ok(gain > 0.05, `textarea text did not show up (bright ${empty.analysis.probes.body.bright} -> ${full.analysis.probes.body.bright})`);
    });

    test("Load Image preview is drawn", async () => {
      const nodes = [...anchors(), { id: "media", type: "LoadImage", pos: [0, 300], size: [400, 460], widgets: { image: server.media.image } }];
      const { analysis } = await run("load-image", nodes, {
        settleMs: 5000,
        probes: (g) => ({ media: { rect: bodyRect(g.media), color: "#ff0000" } }),
      });
      assertNodesInPlace(analysis, 2);
      assert.ok(analysis.probes.media.matches > 0.03, `the red image is missing (${analysis.probes.media.matches})`);
    });

    // LoadVideo is a core node and must exist; VHS is a custom node that may not be installed.
    for (const [type, widget, optional] of [["LoadVideo", "file", false], ["VHS_LoadVideo", "video", true]]) {
      test(`${type} preview is drawn`, async (t) => {
        if (!server.media.video) return t.skip("ffmpeg is not installed, so there is no test video");
        if (optional && !(await hasNodeType(type))) return t.skip(`${type} is not installed in this ComfyUI`);
        const nodes = [...anchors(), { id: "media", type, pos: [0, 300], size: [400, 460], widgets: { [widget]: server.media.video } }];
        const { analysis } = await run(type, nodes, {
          settleMs: 8000,
          probes: (g) => ({ media: { rect: bodyRect(g.media), color: "#00ff00" } }),
        });
        assertNodesInPlace(analysis, 2);
        assert.ok(analysis.probes.media.matches > 0.03, `the green video is missing (${analysis.probes.media.matches})`);
      });
    }

    test("huge workflow is exported whole", async () => {
      const { analysis } = await run("huge", markerGrid(10, 12), { settleMs: 5000 });
      assertNodesInPlace(analysis, 120);
      assert.ok(Math.abs(analysis.fit.sx - 1) < 0.05, `export scale is ${analysis.fit.sx}, expected 1`);
      assertNoStrayUi(analysis);
    });

    test("PNG carries the workflow only when asked", async () => {
      const nodes = markerGrid(1, 3);
      const withWorkflow = await run("embed", nodes, { options: { embedWorkflow: true } });
      const text = readPngText(withWorkflow.exported.bytes, "workflow");
      assert.ok(text, "no workflow chunk");
      assert.equal(JSON.parse(text).nodes.length, 3);
      const without = await run("no-embed", nodes, { options: { embedWorkflow: false } });
      assert.equal(readPngText(without.exported.bytes, "workflow"), null);
    });

    test("WebP export", async () => {
      const { exported, analysis } = await run("webp", markerGrid(2, 3), { options: { format: "webp" } });
      assert.equal(exported.type, "image/webp");
      assertNodesInPlace(analysis, 6);
    });

    test("transparent background", async () => {
      const { analysis } = await run("transparent", markerGrid(2, 3), { options: { background: "transparent" } });
      assertNodesInPlace(analysis, 6);
      assert.ok(analysis.stray.opaqueRatio < 0.01, `${(analysis.stray.opaqueRatio * 100).toFixed(2)}% of the background is not transparent`);
    });

    if (renderer === "legacy") {
      test("padding grows the image", async () => {
        const nodes = markerGrid(1, 2);
        const none = await run("padding-0", nodes, { options: { padding: 0 } });
        const wide = await run("padding-200", nodes, { options: { padding: 200 } });
        assert.ok(Math.abs(wide.analysis.width - none.analysis.width - 400) <= 8, `width ${none.analysis.width} -> ${wide.analysis.width}`);
        assert.ok(Math.abs(wide.analysis.height - none.analysis.height - 400) <= 8, `height ${none.analysis.height} -> ${wide.analysis.height}`);
      });

      test("selection export crops to the selected nodes", async () => {
        const nodes = markerGrid(2, 3).map((node) => ({ ...node, selected: node.id === "m0_0" || node.id === "m0_1" }));
        const { analysis } = await run("selection", nodes, { options: { scopeSelected: true, padding: 100 } });
        assert.equal(analysis.blobs.length, 2, `expected the 2 selected nodes at full colour, found ${analysis.blobs.length}`);
        assert.ok(analysis.width < 1200, `the export is ${analysis.width}px wide; it was not cropped`);
      });
    }

    if (renderer === "node2") {
      // A frontend layout change could make the UI hiding cover the graph (#65).
      // The export must then fall back to showing the UI rather than losing the nodes.
      test("nodes survive when UI hiding would cover the graph", async () => {
        const logStart = session.logs.length;
        const { analysis } = await run("hiding-reverted", markerGrid(2, 3), {
          beforeExport: (page) => page.addStyleTag({
            content: "html.cwie-node2-hiding-chrome :has(> #graph-canvas) { visibility: hidden !important; }",
          }),
        });
        assertNodesInPlace(analysis, 6);
        assert.ok(session.logs.slice(logStart).some((line) => line.includes("chrome.hide.reverted")), "the UI hiding was not reverted");
      });
    }
  });
}
