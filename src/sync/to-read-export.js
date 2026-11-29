// The to-read list: every reference ticked in a citation card (see
// src/storage/to-read-references.js) becomes one Markdown file in a visible
// Google Drive folder, "Paper Toaster To-read". An agent reads the folder, sends
// the user the cited paper, and marks the file `pushed: true`.
//
// The synced setting stays the source of truth; this folder is a copy written
// for the agent. Paper Toaster rewrites a file only when its reference changed,
// and always keeps the `pushed` value it finds there. Unticking a reference
// moves its file to the trash; ticking it again brings it back. A file the
// user put in the trash themselves is not written again.
//
// Red underlines used to fill this folder; their files stay where they are.

import { TO_READ_REFERENCES_KEY, listCheckedReferences, normalizeToReadReferences } from "../storage/to-read-references.js";
import { entryId } from "./sync-model.js";

const DRIVE_URL = "https://www.googleapis.com/drive/v3/files";
const UPLOAD_URL = "https://www.googleapis.com/upload/drive/v3/files";
const FOLDER_MIME = "application/vnd.google-apps.folder";
export const TO_READ_FOLDER_NAME = "Paper Toaster To-read";
export const TO_READ_STATE_KEY = "toReadExportStateV1";
// { [referenceId]: true } for every reference the agent has pushed.
export const TO_READ_PUSHED_KEY = "toReadPushedV1";

// --- Markdown -------------------------------------------------------------

function yamlString(value) {
  return JSON.stringify(String(value ?? ""));
}

function isoSeconds(time) {
  const date = new Date(Number(time) || 0);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function getReferenceLink(reference) {
  if (reference.doi) return `https://doi.org/${reference.doi}`;
  if (reference.arxiv) return `https://arxiv.org/abs/${reference.arxiv}`;
  return reference.url || "";
}

export function buildToReadMarkdown({ reference, pushed = false }) {
  const lines = ["---", `title: ${yamlString(reference.title || "Untitled reference")}`];
  if (reference.authors?.length) lines.push(`authors: ${yamlString(reference.authors.join(", "))}`);
  if (reference.year) lines.push(`year: ${Number(reference.year)}`);
  if (reference.venue) lines.push(`venue: ${yamlString(reference.venue)}`);
  if (reference.doi) lines.push(`doi: ${yamlString(reference.doi)}`);
  if (reference.arxiv) lines.push(`arxiv: ${yamlString(reference.arxiv)}`);
  const link = getReferenceLink(reference);
  if (link) lines.push(`url: ${yamlString(link)}`);
  lines.push(`cited_in: ${yamlString(reference.paperTitle || "Untitled paper")}`);
  if (reference.paperUrl) lines.push(`cited_in_url: ${yamlString(reference.paperUrl)}`);
  lines.push(
    `created: ${isoSeconds(reference.createdAt)}`,
    `pushed: ${pushed ? "true" : "false"}`,
    "---",
    "",
    String(reference.text || "").trim()
  );
  return `${lines.join("\n")}\n`;
}

// `pushed` from a file's YAML front matter; true/yes in any case counts.
export function parsePushed(markdown) {
  const match = String(markdown || "").match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return false;
  const value = match[1].match(/^pushed:\s*["']?([^"'\r\n#]*?)["']?\s*(#.*)?$/mi)?.[1] || "";
  return /^(true|yes|y|on)$/i.test(value.trim());
}

// What the file shows besides `pushed`; a change means the file is rewritten.
export function getSourceHash(reference) {
  const text = JSON.stringify([
    reference.title || "", reference.authors || [], reference.year || null, reference.venue || "",
    reference.doi || "", reference.arxiv || "", reference.url || "", reference.text || "",
    reference.paperTitle || "", reference.paperUrl || "", reference.createdAt || 0
  ]);
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

export function getToReadFileName(reference) {
  const date = isoSeconds(reference.createdAt).slice(0, 10);
  const words = String(reference.title || reference.text || "reference")
    .replace(/[\\/:*?"<>|#\r\n\t]+/g, " ")
    .trim()
    .split(/\s+/)
    .slice(0, 10)
    .join(" ")
    .slice(0, 80);
  return `${date} ${words || "reference"}.md`.trim();
}

// --- From the synced records ------------------------------------------------

// The ticked references (and the unticked ones, to trash their files) from
// the merged sync entries.
export function collectReferences(entries) {
  const entry = entries?.[entryId("settings", TO_READ_REFERENCES_KEY)];
  const value = entry && !entry.deleted ? entry.value : null;
  const all = Object.values(normalizeToReadReferences(value).references);
  return {
    checked: listCheckedReferences(value).filter((reference) => reference.text || reference.title),
    removed: all.filter((reference) => reference.removed).map((reference) => reference.id)
  };
}

// --- Drive ------------------------------------------------------------------

async function findFolder(client) {
  const query = new URLSearchParams({
    q: `mimeType = '${FOLDER_MIME}' and trashed = false and appProperties has { key='paperToasterToRead' and value='folder' }`,
    fields: "files(id,createdTime)",
    orderBy: "createdTime",
    pageSize: "10"
  });
  const data = await (await client.request(`${DRIVE_URL}?${query}`)).json();
  return data.files?.[0]?.id || "";
}

async function createFolder(client) {
  const response = await client.request(`${DRIVE_URL}?fields=id`, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=UTF-8" },
    body: JSON.stringify({ name: TO_READ_FOLDER_NAME, mimeType: FOLDER_MIME, appProperties: { paperToasterToRead: "folder" } })
  });
  return (await response.json()).id;
}

// Every to-read file Paper Toaster made, trashed ones included (so a file the
// user threw away is not made again), wherever the user moved it.
async function listNoteFiles(client) {
  const files = [];
  let pageToken = "";
  do {
    const query = new URLSearchParams({
      q: "appProperties has { key='paperToasterToRead' and value='note' }",
      fields: "nextPageToken,files(id,modifiedTime,trashed,createdTime,appProperties)",
      orderBy: "createdTime",
      pageSize: "1000",
      ...(pageToken ? { pageToken } : {})
    });
    const data = await (await client.request(`${DRIVE_URL}?${query}`)).json();
    files.push(...(data.files || []));
    pageToken = data.nextPageToken || "";
  } while (pageToken);
  return files;
}

async function readText(client, fileId) {
  return (await client.request(`${DRIVE_URL}/${encodeURIComponent(fileId)}?alt=media`)).text();
}

async function writeNote(client, { fileId = "", folderId = "", name, markdown, annotationId, sourceHash }) {
  const boundary = `papertoaster_${crypto.randomUUID()}`;
  const metadata = fileId
    ? { name, appProperties: { sourceHash } }
    : { name, mimeType: "text/markdown", parents: [folderId], appProperties: { paperToasterToRead: "note", annotationId, sourceHash } };
  const url = fileId
    ? `${UPLOAD_URL}/${encodeURIComponent(fileId)}?uploadType=multipart&fields=id,modifiedTime`
    : `${UPLOAD_URL}?uploadType=multipart&fields=id,modifiedTime`;
  const response = await client.request(url, {
    method: fileId ? "PATCH" : "POST",
    headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
    body: `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
      `--${boundary}\r\nContent-Type: text/markdown; charset=UTF-8\r\n\r\n${markdown}\r\n--${boundary}--`
  });
  return response.json();
}

// Brings the folder in line with the ticked references, and the `pushed` values back.
export async function syncToReadFolder(client, entries, storage = chrome.storage.local) {
  const stored = (await storage.get(TO_READ_STATE_KEY))[TO_READ_STATE_KEY] || {};
  // { [referenceId]: { modifiedTime, pushed, trashedByUs } } as last read from Drive.
  const known = { ...(stored.files || {}) };
  const { checked, removed } = collectReferences(entries);
  const files = await listNoteFiles(client);
  const byReference = new Map();
  for (const file of files) {
    const id = file.appProperties?.annotationId;
    if (id && !byReference.has(id)) byReference.set(id, file);
  }

  let read = 0;
  for (const [referenceId, file] of byReference) {
    if (file.trashed || known[referenceId]?.modifiedTime === file.modifiedTime) continue;
    known[referenceId] = { ...known[referenceId], modifiedTime: file.modifiedTime, pushed: parsePushed(await readText(client, file.id)) };
    read += 1;
  }

  // The folder is there from the start, so the agent can be pointed at it
  // before the first reference.
  const folderId = (await findFolder(client)) || (await createFolder(client));
  let written = 0;
  for (const reference of checked) {
    let file = byReference.get(reference.id);
    if (file?.trashed) {
      // Only a file this sync trashed (the reference was unticked) comes back.
      if (!known[reference.id]?.trashedByUs) continue;
      await setTrashed(client, file.id, false);
      file = { ...file, trashed: false };
    }
    const sourceHash = getSourceHash(reference);
    if (file && file.appProperties?.sourceHash === sourceHash) {
      if (known[reference.id]?.trashedByUs) known[reference.id] = { ...known[reference.id], trashedByUs: false };
      continue;
    }
    // Rewrites keep what the file says now, so a fresh `pushed: true` stays.
    const pushed = file ? parsePushed(await readText(client, file.id)) : false;
    const result = await writeNote(client, {
      fileId: file?.id,
      folderId,
      name: getToReadFileName(reference),
      markdown: buildToReadMarkdown({ reference, pushed }),
      annotationId: reference.id,
      sourceHash
    });
    known[reference.id] = { modifiedTime: result.modifiedTime || "", pushed, trashedByUs: false };
    written += 1;
  }

  let trashed = 0;
  for (const referenceId of removed) {
    const file = byReference.get(referenceId);
    if (!file || file.trashed) continue;
    await setTrashed(client, file.id, true);
    known[referenceId] = { ...known[referenceId], trashedByUs: true };
    trashed += 1;
  }

  const pushedMap = Object.fromEntries(Object.entries(known).filter(([, value]) => value?.pushed).map(([id]) => [id, true]));
  await storage.set({
    [TO_READ_STATE_KEY]: { folderId, files: known, error: "", needsAccess: false, syncedAt: Date.now() },
    [TO_READ_PUSHED_KEY]: pushedMap
  });
  return { read, written, trashed, folderId };
}

async function setTrashed(client, fileId, trashed) {
  await client.request(`${DRIVE_URL}/${encodeURIComponent(fileId)}?fields=id`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json; charset=UTF-8" },
    body: JSON.stringify({ trashed })
  });
}

export async function markToReadNeedsAccess(storage = chrome.storage.local, error = "") {
  const stored = (await storage.get(TO_READ_STATE_KEY))[TO_READ_STATE_KEY] || {};
  await storage.set({ [TO_READ_STATE_KEY]: { ...stored, needsAccess: !error, error } });
}
