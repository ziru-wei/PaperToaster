import assert from "node:assert/strict";
import test from "node:test";

test("offline managed document deletion is queued, probes once, and retries when the bridge returns", async () => {
  const values = new Map();
  globalThis.chrome = {
    storage: {
      local: {
        async get(keys) {
          if (keys === null) return Object.fromEntries(values);
          const selected = Array.isArray(keys) ? keys : [keys];
          return Object.fromEntries(selected.filter((key) => values.has(key)).map((key) => [key, values.get(key)]));
        },
        async set(entries) { for (const [key, value] of Object.entries(entries)) values.set(key, value); },
        async remove(key) { values.delete(key); }
      },
      sync: { async get() { return {}; }, async set() {} }
    }
  };
  const originalFetch = globalThis.fetch;
  let online = false;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    if (!online) throw new TypeError("Failed to fetch");
    return new Response(null, { status: 204 });
  };
  try {
    const { queueAgentDocumentDeletions, flushPendingAgentDocumentDeletes } = await import("../src/ai/local-agent-document-client.js");
    const refs = ["a", "b", "c"].map((c) => `sha256-${c.repeat(64)}`);
    const offlineResult = await queueAgentDocumentDeletions([...refs, "not-a-ref"]);
    assert.deepEqual(offlineResult, { deleted: 0, pending: 3, failures: [] });
    assert.equal(requests.length, 1, "stops after the first unreachable request");
    assert.equal([...values.keys()].filter((key) => key.startsWith("pendingLocalAgentDocumentDeletionV1:")).length, 3);
    online = true;
    const result = await flushPendingAgentDocumentDeletes();
    assert.deepEqual(result, { deleted: 3, pending: 0, failures: [] });
    assert.equal([...values.keys()].filter((key) => key.startsWith("pendingLocalAgentDocumentDeletionV1:")).length, 0);
    assert.ok(requests.slice(1).every((request) => request.options.method === "DELETE" && /\/documents\/sha256-/.test(request.url)));
  } finally {
    globalThis.fetch = originalFetch;
    delete globalThis.chrome;
  }
});
