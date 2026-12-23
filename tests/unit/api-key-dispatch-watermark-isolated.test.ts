import assert from "node:assert/strict";
import test from "node:test";

// Keep the stateful eviction fixture in its own test-file process.
test("the eviction floor does not supersede a retained slot's own watermark", async () => {
  const { apiKeyDispatchWatermark, noteSettledApiKeyDispatch } =
    await import("../../open-sse/handlers/chatCore/apiKeyFailureFence.ts");
  // The retained slot is touched more recently than an unrelated, higher sequence result.
  noteSettledApiKeyDispatch("evicted", "primary", 20_000);
  noteSettledApiKeyDispatch("retained", "primary", 2_000);
  for (let i = 0; i < 9_999; i++) {
    noteSettledApiKeyDispatch(`other-${i}`, "primary", 20_001 + i);
  }
  assert.ok(apiKeyDispatchWatermark("evicted", "primary") >= 20_000);
  assert.equal(apiKeyDispatchWatermark("retained", "primary"), 2_000);
});
