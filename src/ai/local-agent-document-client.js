import { flushPendingLocalAgentSessionDeletes } from "./local-agent-session-client.js";
import { getAiSettings } from "../storage/ai-settings-store.js";

const ensurePromises = new Map();
const PENDING_DOCUMENT_PREFIX = "pendingLocalAgentDocumentDeletionV1:";
const DOCUMENT_REF_PATTERN = /^sha256-[0-9a-f]{64}$/;
let flushPromise = null;

export async function createAgentDocumentRef(markdown) {
  const bytes = new TextEncoder().encode(String(markdown || ""));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hex = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `sha256-${hex}`;
}

export function getAgentDocumentEndpoint(askEndpoint, documentRef) {
  const url = new URL(String(askEndpoint || "").trim());
  const nextPathname = url.pathname.replace(/\/ask\/?$/, `/documents/${encodeURIComponent(documentRef)}`);
  if (nextPathname === url.pathname) {
    throw new Error("Local agent endpoint must end with /ask.");
  }
  url.pathname = nextPathname;
  url.search = "";
  url.hash = "";
  return url.href;
}

export async function getAgentDocumentStatus({ endpoint, authToken, documentRef, signal }) {
  const response = await fetch(getAgentDocumentEndpoint(endpoint, documentRef), {
    method: "HEAD",
    headers: createHeaders(authToken, false),
    signal
  });
  if (response.status === 204 || response.status === 404) {
    void flushPendingLocalAgentSessionDeletes().catch(() => {});
    void flushPendingAgentDocumentDeletes().catch(() => {});
    return response.status === 204 ? "available" : "missing";
  }
  throw new Error(`Local agent document status failed: HTTP ${response.status} ${response.statusText}`.trim());
}

export async function uploadAgentDocument({ endpoint, authToken, document, signal }) {
  const documentRef = String(document?.agentDocumentRef || "");
  const response = await fetch(getAgentDocumentEndpoint(endpoint, documentRef), {
    method: "PUT",
    headers: createHeaders(authToken, true),
    body: JSON.stringify({
      version: 1,
      markdown: String(document?.markdown || ""),
      sourceSpans: Array.isArray(document?.sourceSpans) ? document.sourceSpans : []
    }),
    signal
  });
  if (response.status !== 201 && response.status !== 204) {
    throw new Error(`Local agent document upload failed: HTTP ${response.status} ${await readError(response)}`.trim());
  }
  return documentRef;
}

export async function ensureAgentDocument({ endpoint, authToken, document, signal }) {
  const documentRef = String(document?.agentDocumentRef || "");
  if (!documentRef) throw new Error("Paper has no local agent document reference.");
  const expectedRef = await createAgentDocumentRef(document?.markdown || "");
  if (expectedRef !== documentRef) throw new Error("Paper Markdown does not match its local agent document reference.");
  const key = `${String(endpoint || "")}\n${documentRef}`;
  if (!ensurePromises.has(key)) {
    ensurePromises.set(key, (async () => {
      const status = await getAgentDocumentStatus({ endpoint, authToken, documentRef, signal });
      if (status === "missing") {
        await uploadAgentDocument({ endpoint, authToken, document, signal });
      }
      return documentRef;
    })().finally(() => ensurePromises.delete(key)));
  }
  return ensurePromises.get(key);
}

export async function deleteAgentDocument({ endpoint, authToken, documentRef, signal }) {
  const response = await fetch(getAgentDocumentEndpoint(endpoint, documentRef), {
    method: "DELETE",
    headers: createHeaders(authToken, false),
    signal
  });
  if (response.status !== 204) {
    throw new Error(`Local agent document deletion failed: HTTP ${response.status} ${await readError(response)}`.trim());
  }
}

// Deleting a paper also removes its managed copy from the Local Agent bridge.
// The bridge often isn't running (it's a local helper), so deletions are
// queued in chrome.storage.local and retried whenever the bridge is next seen
// online. Deleting a copy that turns out to still be needed is harmless:
// ensureAgentDocument re-uploads it on the next ask.
export async function queueAgentDocumentDeletions(documentRefs) {
  const refs = [...new Set((documentRefs || []).map(String))].filter((ref) => DOCUMENT_REF_PATTERN.test(ref));
  if (!refs.length) return { deleted: 0, pending: 0, failures: [] };
  const requestedAt = Date.now();
  await chrome.storage.local.set(Object.fromEntries(refs.map((ref) => [pendingKey(ref), { documentRef: ref, requestedAt }])));
  return flushPendingAgentDocumentDeletes();
}

export function flushPendingAgentDocumentDeletes() {
  if (!flushPromise) {
    flushPromise = flushPendingAgentDocumentDeletesNow().finally(() => { flushPromise = null; });
  }
  return flushPromise;
}

async function flushPendingAgentDocumentDeletesNow() {
  const entries = Object.entries(await chrome.storage.local.get(null))
    .filter(([key]) => key.startsWith(PENDING_DOCUMENT_PREFIX));
  if (!entries.length) return { deleted: 0, pending: 0, failures: [] };
  const settings = await getAiSettings();
  let deleted = 0;
  let pending = 0;
  const failures = [];
  let offline = false;
  for (const [key, entry] of entries) {
    const documentRef = String(entry?.documentRef || "");
    if (!DOCUMENT_REF_PATTERN.test(documentRef) || key !== pendingKey(documentRef)) {
      await chrome.storage.local.remove(key);
      continue;
    }
    if (offline) {
      pending += 1;
      continue;
    }
    try {
      await deleteAgentDocument({
        endpoint: settings.localEndpoint,
        authToken: settings.localAuthToken,
        documentRef,
        signal: AbortSignal.timeout(5000)
      });
      await chrome.storage.local.remove(key);
      deleted += 1;
    } catch (error) {
      pending += 1;
      if (isBridgeUnreachable(error)) {
        // The bridge isn't running; skip the rest instead of firing a
        // failing request per document. They retry when it is back.
        offline = true;
      } else {
        failures.push(`${documentRef}: ${error.message || String(error)}`);
      }
    }
  }
  return { deleted, pending, failures };
}

function isBridgeUnreachable(error) {
  return error instanceof TypeError || error?.name === "TimeoutError" || error?.name === "AbortError";
}

function pendingKey(documentRef) {
  return `${PENDING_DOCUMENT_PREFIX}${documentRef}`;
}

function createHeaders(authToken, includeContentType) {
  return {
    ...(includeContentType ? { "Content-Type": "application/json" } : {}),
    "Authorization": `Bearer ${String(authToken || "").trim()}`
  };
}

async function readError(response) {
  try {
    const body = await response.json();
    return body?.error || response.statusText;
  } catch {
    return response.statusText;
  }
}
