// The to-read list: references the user ticked in a citation card. Each becomes
// one Markdown file in the "Paper Toaster To-read" Drive folder
// (src/sync/to-read-export.js).
//
// It is kept as one synced setting, { references: { [id]: reference } }. An
// unticked reference stays as { removed: true } so the untick reaches other
// devices; two devices' copies are joined reference by reference, the later
// change winning.

export const TO_READ_REFERENCES_KEY = "toReadReferencesV1";

const TEXT_LIMIT = 2000;

// One id per reference of one paper, whichever card or device ticked it.
export function getReferenceId(documentKey, referenceText) {
  const text = `${documentKey}\n${String(referenceText || "").replace(/^\s*(?:\[\d{1,4}\]|\d{1,4}\.)\s*/, "").replace(/\s+/g, " ").trim().toLowerCase()}`;
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `ref_${(hash >>> 0).toString(36)}_${text.length.toString(36)}`;
}

export function normalizeToReadReferences(value) {
  const references = {};
  for (const [id, item] of Object.entries(value?.references || {})) {
    if (!id || !item || typeof item !== "object") continue;
    const updatedAt = Number(item.updatedAt) || 0;
    if (item.removed) {
      references[id] = { id, removed: true, updatedAt };
      continue;
    }
    references[id] = {
      id,
      documentKey: String(item.documentKey || ""),
      paperTitle: clip(item.paperTitle, 500),
      paperUrl: clip(item.paperUrl, 2000),
      text: clip(item.text, TEXT_LIMIT),
      title: clip(item.title, 500),
      authors: (Array.isArray(item.authors) ? item.authors : []).map((name) => clip(name, 200)).filter(Boolean).slice(0, 60),
      year: Number.isFinite(Number(item.year)) && Number(item.year) > 0 ? Number(item.year) : null,
      venue: clip(item.venue, 500),
      doi: clip(item.doi, 300),
      arxiv: clip(item.arxiv, 60),
      url: clip(item.url, 2000),
      createdAt: Number(item.createdAt) || updatedAt,
      updatedAt
    };
  }
  return { references };
}

// Joins two copies reference by reference; the later change wins.
export function mergeToReadReferencesValue(localValue, incomingValue) {
  const local = normalizeToReadReferences(localValue).references;
  const incoming = normalizeToReadReferences(incomingValue).references;
  const references = { ...local };
  for (const [id, item] of Object.entries(incoming)) {
    if (!references[id] || item.updatedAt > references[id].updatedAt) references[id] = item;
  }
  return { references };
}

export function listCheckedReferences(value) {
  return Object.values(normalizeToReadReferences(value).references).filter((item) => !item.removed);
}

export async function readToReadReferences(storage = chrome.storage.local) {
  return normalizeToReadReferences((await storage.get(TO_READ_REFERENCES_KEY))[TO_READ_REFERENCES_KEY]);
}

export async function isReferenceChecked(id, storage = chrome.storage.local) {
  const item = (await readToReadReferences(storage)).references[id];
  return Boolean(item && !item.removed);
}

// reference: { id, documentKey, paperTitle, paperUrl, text, title, authors, year, venue, doi, arxiv, url }.
export async function setReferenceChecked(reference, checked, storage = chrome.storage.local, now = Date.now()) {
  const value = await readToReadReferences(storage);
  const existing = value.references[reference.id];
  value.references[reference.id] = checked
    ? { ...reference, createdAt: existing && !existing.removed ? existing.createdAt : now, updatedAt: now }
    : { id: reference.id, removed: true, updatedAt: now };
  await storage.set({ [TO_READ_REFERENCES_KEY]: normalizeToReadReferences(value) });
}

function clip(value, limit) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, limit);
}
