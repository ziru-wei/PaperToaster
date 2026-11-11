// The to-read list: every red underline becomes one Markdown file in a visible
// Google Drive folder, "Paper Toaster To-read". An agent reads the folder, sends
// the user what each line cites, and marks the file `pushed: true`. `read` is
// the user's: ticked in the mind map's Kanban, written here, and the agent goes
// back to unread lines once nothing is left to push.
//
// The library (the hidden sync replicas) stays the source of truth; this folder
// is a copy written for the agent. Paper Toaster rewrites a file only when its
// underline (or its paper) changed, and always keeps the `pushed` value it
// finds there. Files stay when their underline is deleted, and a file the user
// put in the trash is not written again.

const DRIVE_URL = "https://www.googleapis.com/drive/v3/files";
const UPLOAD_URL = "https://www.googleapis.com/upload/drive/v3/files";
const FOLDER_MIME = "application/vnd.google-apps.folder";
export const TO_READ_FOLDER_NAME = "Paper Toaster To-read";
export const TO_READ_STATE_KEY = "toReadExportStateV1";
// { [annotationId]: true } for every underline the agent has pushed.
export const TO_READ_PUSHED_KEY = "toReadPushedV1";

// --- Markdown -------------------------------------------------------------

function yamlString(value) {
  return JSON.stringify(String(value ?? ""));
}

function isoSeconds(time) {
  const date = new Date(Number(time) || 0);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function buildToReadMarkdown({ annotation, paper, pushed = false }) {
  const lines = ["---", `paper: ${yamlString(paper.title || "Untitled paper")}`];
  if (paper.url) lines.push(`paper_url: ${yamlString(paper.url)}`);
  lines.push(
    `page: ${Number(annotation.page) || 1}`,
    `created: ${isoSeconds(annotation.createdAt)}`,
    `pushed: ${pushed ? "true" : "false"}`,
    `read: ${annotation.read === true ? "true" : "false"}`,
    "---",
    "",
    String(annotation.text || "").trim()
  );
  const note = String(annotation.note || "").trim();
  if (note) lines.push("", `Note: ${note}`);
  return `${lines.join("\n")}\n`;
}

// `pushed` from a file's YAML front matter; true/yes in any case counts.
export function parsePushed(markdown) {
  const match = String(markdown || "").match(/^﻿?---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return false;
  const value = match[1].match(/^pushed:\s*["']?([^"'\r\n#]*?)["']?\s*(#.*)?$/mi)?.[1] || "";
  return /^(true|yes|y|on)$/i.test(value.trim());
}

// What the file shows besides `pushed`; a change means the file is rewritten.
export function getSourceHash(annotation, paper) {
  const text = JSON.stringify([
    annotation.text || "", annotation.note || "", annotation.page || 1, annotation.createdAt || 0,
    annotation.read === true,
    paper.title || "", paper.url || ""
  ]);
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

export function getToReadFileName(annotation) {
  const date = isoSeconds(annotation.createdAt).slice(0, 10);
  const words = String(annotation.text || "underline")
    .replace(/[\\/:*?"<>|#\r\n\t]+/g, " ")
    .trim()
    .split(/\s+/)
    .slice(0, 8)
    .join(" ")
    .slice(0, 70);
  return `${date} ${words || "underline"}.md`.trim();
}

// --- From the synced records ------------------------------------------------

// The underlines and their papers, from the merged sync entries.
export function collectUnderlines(entries) {
  const papers = new Map();
  const maps = new Map();
  const underlines = [];
  for (const [id, entry] of Object.entries(entries || {})) {
    if (!entry || entry.deleted) continue;
    let store;
    let key;
    try { [store, key] = JSON.parse(id); } catch { continue; }
    if (store === "papers") papers.set(key, entry.value || {});
    else if (store === "mindMaps") maps.set(key, entry.value || {});
    else if (store === "paperAnnotations" && entry.value?.style === "underline" && entry.value.kind !== "area") {
      underlines.push(entry.value);
    }
  }
  return underlines
    .filter((annotation) => annotation.id && String(annotation.text || "").trim())
    .map((annotation) => {
      const key = annotation.documentKey || "";
      const record = papers.get(key) || {};
      const title = record.title || maps.get(key)?.rootTitle || "";
      const url = /^https?:/i.test(key) ? key : (/^https?:/i.test(record.url || "") ? record.url : "");
      return { annotation, paper: { title, url } };
    });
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

// Brings the folder in line with the underlines, and the `pushed` values back.
export async function syncToReadFolder(client, entries, storage = chrome.storage.local) {
  const stored = (await storage.get(TO_READ_STATE_KEY))[TO_READ_STATE_KEY] || {};
  // { [annotationId]: { modifiedTime, pushed } } as last read from Drive.
  const known = { ...(stored.files || {}) };
  const underlines = collectUnderlines(entries);
  const files = await listNoteFiles(client);
  const byAnnotation = new Map();
  for (const file of files) {
    const id = file.appProperties?.annotationId;
    if (id && !byAnnotation.has(id)) byAnnotation.set(id, file);
  }

  let read = 0;
  for (const [annotationId, file] of byAnnotation) {
    if (file.trashed || known[annotationId]?.modifiedTime === file.modifiedTime) continue;
    known[annotationId] = { modifiedTime: file.modifiedTime, pushed: parsePushed(await readText(client, file.id)) };
    read += 1;
  }

  // The folder is there from the start, so the agent can be pointed at it
  // before the first underline.
  let folderId = (await findFolder(client)) || (await createFolder(client));
  let written = 0;
  for (const { annotation, paper } of underlines) {
    const file = byAnnotation.get(annotation.id);
    if (file?.trashed) continue;
    const sourceHash = getSourceHash(annotation, paper);
    if (file && file.appProperties?.sourceHash === sourceHash) continue;
    // Rewrites keep what the file says now, so a fresh `pushed: true` stays.
    const pushed = file ? parsePushed(await readText(client, file.id)) : false;
    const result = await writeNote(client, {
      fileId: file?.id,
      folderId,
      name: getToReadFileName(annotation),
      markdown: buildToReadMarkdown({ annotation, paper, pushed }),
      annotationId: annotation.id,
      sourceHash
    });
    known[annotation.id] = { modifiedTime: result.modifiedTime || "", pushed };
    written += 1;
  }

  const pushedMap = Object.fromEntries(Object.entries(known).filter(([, value]) => value?.pushed).map(([id]) => [id, true]));
  await storage.set({
    [TO_READ_STATE_KEY]: { folderId, files: known, error: "", needsAccess: false, syncedAt: Date.now() },
    [TO_READ_PUSHED_KEY]: pushedMap
  });
  return { read, written, folderId };
}

export async function markToReadNeedsAccess(storage = chrome.storage.local, error = "") {
  const stored = (await storage.get(TO_READ_STATE_KEY))[TO_READ_STATE_KEY] || {};
  await storage.set({ [TO_READ_STATE_KEY]: { ...stored, needsAccess: !error, error } });
}
