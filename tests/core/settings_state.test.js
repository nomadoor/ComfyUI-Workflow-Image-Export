import test from "node:test";
import assert from "node:assert/strict";

import { DEFAULTS, normalizeState } from "../../web/js/core/settings_state.js";

test("normalizeState falls back to png when legacy svg format is encountered", () => {
  const state = normalizeState({ format: "svg" });
  assert.equal(state.format, "png");
});

test("normalizeState preserves supported webp format", () => {
  const state = normalizeState({ format: "webp" });
  assert.equal(state.format, "webp");
});

test("normalizeState keeps embed workflow enabled by default when missing", () => {
  const state = normalizeState({});
  assert.equal(state.embedWorkflow, true);
});

test("normalizeState still coerces an explicitly provided embed workflow value", () => {
  const state = normalizeState({ embedWorkflow: 0 });
  assert.equal(state.embedWorkflow, false);
});

test("normalizeState handles legacy string embed workflow values", () => {
  assert.equal(normalizeState({ embedWorkflow: "true" }).embedWorkflow, true);
  assert.equal(normalizeState({ embedWorkflow: "1" }).embedWorkflow, true);
  assert.equal(normalizeState({ embedWorkflow: "false" }).embedWorkflow, false);
  assert.equal(normalizeState({ embedWorkflow: "0" }).embedWorkflow, false);
});

test("normalizeState keeps show links enabled by default and coerces stored values", () => {
  assert.equal(normalizeState({}).showLinks, true);
  assert.equal(normalizeState({ showLinks: false }).showLinks, false);
  assert.equal(normalizeState({ showLinks: "false" }).showLinks, false);
  assert.equal(normalizeState({ showLinks: "0" }).showLinks, false);
  assert.equal(normalizeState({ showLinks: "true" }).showLinks, true);
  assert.equal(normalizeState({ showLinks: "1" }).showLinks, true);
  assert.equal(normalizeState({ showLinks: "maybe" }).showLinks, DEFAULTS.showLinks);
});

test("normalizeState falls back to the default for unknown embed workflow strings", () => {
  const state = normalizeState({ embedWorkflow: "maybe" });
  assert.equal(state.embedWorkflow, DEFAULTS.embedWorkflow);
});

test("normalizeState drops the old png compression and keeps sane defaults", () => {
  const state = normalizeState({
    pngCompression: 9,
    nodeOpacity: -1,
    padding: "oops",
  });
  assert.equal("pngCompression" in state, false);
  assert.equal(state.nodeOpacity, DEFAULTS.nodeOpacity);
  assert.equal(state.padding, DEFAULTS.padding);
});
