import { normalizeStrokes } from "../ink/ink.js";
import {
  ANNOTATION_IMAGE_STORE,
  LOCAL_PDF_STORE,
  MIND_MAP_NODE_STORE,
  MIND_MAP_STORE,
  PAPER_ANNOTATION_STORE,
  READER_PDF_CACHE_STORE,
  openPaperDatabase,
  requestToPromise,
  transactionDone
} from "./paper-database.js";
import { getLocalPdf, hashPdfBytes, saveLocalPdf } from "./local-pdf-store.js";
import {
  collectDeletion,
  createNodeAt,
  createRecordId,
  normalizeHighlightColor,
  normalizeHighlightStyle
} from "../mindmap/mindmap-model.js";

// Highlights, area selections and mind map cards made in the Reader.
//
// Annotation: { id, documentKey, kind: "text" | "area", page (1-based),
//   rects: [{ page, x1, y1, x2, y2 }] in PDF points (y up), text, color, style,
//   strokes (kind "ink": a page's pen strokes, see src/ink/ink.js), read (underlines: the user has read what it points to), createdAt, updatedAt }
// Annotations exist for any PDF, in the library or not. A mind map card points
// at its annotation by id; every record names its paper, so a map could later
// hold cards from several papers.

const MAX_ANNOTATION_TEXT_CHARS = 4000;
const READER_PDF_CACHE_LIMIT = 40;

function byDocumentKey(db, storeName, documentKey) {
  return requestToPromise(
    db.transaction(storeName, "readonly").objectStore(storeName).index("byDocumentKey").getAll(String(documentKey || ""))
  );
}

export function normalizeAnnotation(value, now = Date.now()) {
  const page = Math.max(1, Math.round(Number(value?.page) || 1));
  // A text highlight can run over a page break, so each rect names its page.
  const rects = (Array.isArray(value?.rects) ? value.rects : [])
    .map((rect) => ({
      page: Math.max(1, Math.round(Number(rect.page) || page)),
      x1: Math.min(Number(rect.x1), Number(rect.x2)),
      y1: Math.min(Number(rect.y1), Number(rect.y2)),
      x2: Math.max(Number(rect.x1), Number(rect.x2)),
      y2: Math.max(Number(rect.y1), Number(rect.y2))
    }))
    .filter((rect) => Object.values(rect).every(Number.isFinite) && rect.x2 > rect.x1 && rect.y2 > rect.y1);
  return {
    id: String(value?.id || createRecordId("ann")),
    documentKey: String(value?.documentKey || ""),
    // "ink" holds a page's pen strokes (no rects, never a card).
    kind: value?.kind === "area" ? "area" : value?.kind === "ink" ? "ink" : "text",
    page,
    rects,
    text: String(value?.text || "").replace(/\s+/g, " ").trim().slice(0, MAX_ANNOTATION_TEXT_CHARS),
    // A note written on the highlight (shown above its quote).
    note: String(value?.note || "").trim().slice(0, MAX_ANNOTATION_TEXT_CHARS),
    // Underlines are for text only; an area keeps one of the four colors.
    color: normalizeHighlightColor(value?.color, value?.kind === "area" ? "fill" : normalizeHighlightStyle(value?.style)),
    style: value?.kind === "area" ? "fill" : normalizeHighlightStyle(value?.style),
    read: value?.read === true,
    // Its text has its spaces at the PDF's line ends (see src/reader/line-spacing.js).
    ...(value?.textSpaced ? { textSpaced: true } : {}),
    // A page's pen strokes (src/ink/ink.js), in PDF coordinates.
    ...(value?.kind === "ink" ? { strokes: normalizeStrokes(value.strokes) } : {}),
    createdAt: Number(value?.createdAt) || now,
    updatedAt: Number(value?.updatedAt) || now
  };
}

// --- A page's pen strokes ------------------------------------------------------
//
// One "ink" annotation per page holds its strokes. Two devices may each have
// made one for the same page: they show together, and the next change merges
// them into the first.

export function getPageInkStrokes(annotations, page) {
  return [...annotations].filter((item) => item.kind === "ink" && item.page === page).flatMap((item) => item.strokes || []);
}

// The writes that make `strokes` the page's strokes.
export function pageInkChanges(annotations, { documentKey, page, strokes }) {
  const records = [...annotations].filter((item) => item.kind === "ink" && item.page === page);
  const [primary, ...others] = records;
  const deleteAnnotationIds = others.map((item) => item.id);
  if (!strokes.length) return { putAnnotations: [], deleteAnnotationIds: [...deleteAnnotationIds, ...(primary ? [primary.id] : [])] };
  const now = Date.now();
  const record = primary
    ? { ...primary, strokes, updatedAt: now }
    : { id: createRecordId("ink"), documentKey, kind: "ink", page, rects: [], text: "", color: "gray", style: "fill", strokes, createdAt: now, updatedAt: now };
  return { putAnnotations: [record], deleteAnnotationIds };
}

export async function listAnnotations(documentKey) {
  if (!documentKey) return [];
  const db = await openPaperDatabase();
  return byDocumentKey(db, PAPER_ANNOTATION_STORE, documentKey);
}

export async function listMindMapNodes(documentKey) {
  if (!documentKey) return [];
  const db = await openPaperDatabase();
  return byDocumentKey(db, MIND_MAP_NODE_STORE, documentKey);
}

export async function getMindMap(documentKey) {
  if (!documentKey) return null;
  const db = await openPaperDatabase();
  return (await requestToPromise(
    db.transaction(MIND_MAP_STORE, "readonly").objectStore(MIND_MAP_STORE).get(documentKey)
  )) || null;
}

// Everything a mind map view needs for one paper.
export async function getReaderNotes(documentKey) {
  const [annotations, nodes, map] = await Promise.all([
    listAnnotations(documentKey),
    listMindMapNodes(documentKey),
    getMindMap(documentKey)
  ]);
  return { annotations, nodes, map };
}

// Papers that have a mind map (at least one card): the dashboard's isMap.
export async function listMindMapDocumentKeys() {
  const db = await openPaperDatabase();
  const nodes = await requestToPromise(
    db.transaction(MIND_MAP_NODE_STORE, "readonly").objectStore(MIND_MAP_NODE_STORE).getAll()
  );
  return new Set(nodes.map((node) => node.documentKey).filter(Boolean));
}

// Applies puts and deletes for one paper in a single transaction.
export async function writeReaderNotes({ putAnnotations = [], deleteAnnotationIds = [], putNodes = [], deleteNodeIds = [] }) {
  const db = await openPaperDatabase();
  const transaction = db.transaction([PAPER_ANNOTATION_STORE, MIND_MAP_NODE_STORE, ANNOTATION_IMAGE_STORE], "readwrite");
  const annotations = transaction.objectStore(PAPER_ANNOTATION_STORE);
  const nodes = transaction.objectStore(MIND_MAP_NODE_STORE);
  const images = transaction.objectStore(ANNOTATION_IMAGE_STORE);
  putAnnotations.forEach((annotation) => annotations.put(normalizeAnnotation(annotation)));
  deleteAnnotationIds.forEach((id) => {
    annotations.delete(id);
    images.delete(id);
  });
  putNodes.forEach((node) => nodes.put(node));
  deleteNodeIds.forEach((id) => nodes.delete(id));
  await transactionDone(transaction);
}

// Saves a highlight or area selection. With `card`, the paper is in the
// library, so the annotation also becomes a card under `card.parentId`.
export async function createAnnotation(annotationInput, { card = null } = {}) {
  const annotation = normalizeAnnotation(annotationInput);
  let node = null;
  if (card) {
    const nodes = await listMindMapNodes(annotation.documentKey);
    const parentId = nodes.some((item) => item.id === card.parentId) ? card.parentId : "";
    node = createNodeAt(nodes, {
      documentKey: annotation.documentKey,
      parentId,
      index: card.index ?? null,
      annotationId: annotation.id
    });
  }
  await writeReaderNotes({ putAnnotations: [annotation], putNodes: node ? [node] : [] });
  return { annotation, node };
}

export async function updateAnnotation(annotationId, changes) {
  const db = await openPaperDatabase();
  const existing = await requestToPromise(
    db.transaction(PAPER_ANNOTATION_STORE, "readonly").objectStore(PAPER_ANNOTATION_STORE).get(annotationId)
  );
  if (!existing) return null;
  const next = normalizeAnnotation({ ...existing, ...changes, id: existing.id, documentKey: existing.documentKey, updatedAt: Date.now() });
  await writeReaderNotes({ putAnnotations: [next] });
  return next;
}

// Deleting a highlight deletes its card (with the cards under it) and those cards' highlights.
export async function deleteAnnotation(documentKey, annotationId) {
  const nodes = await listMindMapNodes(documentKey);
  const owners = nodes.filter((node) => node.annotationId === annotationId).map((node) => node.id);
  const deletion = collectDeletion(nodes, owners);
  await writeReaderNotes({
    deleteAnnotationIds: [...new Set([annotationId, ...deletion.annotationIds])],
    deleteNodeIds: deletion.nodeIds
  });
  return deletion;
}

// Deleting cards deletes the cards under them and all their highlights.
export async function deleteMindMapNodes(documentKey, nodeIds) {
  const nodes = await listMindMapNodes(documentKey);
  const deletion = collectDeletion(nodes, nodeIds);
  await writeReaderNotes({ deleteAnnotationIds: deletion.annotationIds, deleteNodeIds: deletion.nodeIds });
  return deletion;
}

// Puts a paper's cards and annotations back to an earlier state (undo, redo).
export async function restoreReaderNotes(documentKey, { nodes, annotations }) {
  const current = await getReaderNotes(documentKey);
  const nodeIds = new Set(nodes.map((node) => node.id));
  const annotationIds = new Set(annotations.map((annotation) => annotation.id));
  await writeReaderNotes({
    putAnnotations: annotations,
    deleteAnnotationIds: current.annotations.filter((item) => !annotationIds.has(item.id)).map((item) => item.id),
    putNodes: nodes,
    deleteNodeIds: current.nodes.filter((item) => !nodeIds.has(item.id)).map((item) => item.id)
  });
}

export async function saveMindMap(documentKey, changes) {
  const db = await openPaperDatabase();
  const transaction = db.transaction(MIND_MAP_STORE, "readwrite");
  const store = transaction.objectStore(MIND_MAP_STORE);
  const existing = await requestToPromise(store.get(documentKey));
  const now = Date.now();
  const record = { documentKey, rootTitle: "", pdfSha256: "", createdAt: now, ...(existing || {}), ...changes, updatedAt: now };
  store.put(record);
  await transactionDone(transaction);
  return record;
}

// ---- The PDF a mind map was made on ----
//
// A paper with a mind map keeps its PDF: the copy joins the saved PDFs that
// sync to Drive, so anchors match on every device even if the web copy
// changes. When the map is emptied the copy is let go again.

export async function syncMindMapPdf(documentKey) {
  const [nodes, map] = await Promise.all([listMindMapNodes(documentKey), getMindMap(documentKey)]);
  const isImportedPdf = documentKey.startsWith("pdf:");
  if (nodes.length) {
    if (map?.pdfSha256 || isImportedPdf) return map;
    const cached = await getCachedPdf(documentKey);
    if (!cached?.blob) return map;
    const sha256 = await saveLocalPdf(await cached.blob.arrayBuffer(), { name: cached.name || "", origin: "map" });
    return saveMindMap(documentKey, { pdfSha256: sha256 });
  }
  if (!map?.pdfSha256) return map;
  await deleteMapOriginPdf(map.pdfSha256);
  return saveMindMap(documentKey, { pdfSha256: "" });
}

// Only copies saved for a mind map are removed; an imported PDF is the library's own copy.
export async function deleteMapOriginPdf(sha256) {
  const record = await getLocalPdf(sha256);
  if (!record || record.origin !== "map") return false;
  const db = await openPaperDatabase();
  const transaction = db.transaction(LOCAL_PDF_STORE, "readwrite");
  transaction.objectStore(LOCAL_PDF_STORE).delete(sha256);
  await transactionDone(transaction);
  return true;
}

// ---- Reader PDF cache ----

export async function getCachedPdf(documentKey) {
  if (!documentKey) return null;
  const db = await openPaperDatabase();
  return (await requestToPromise(
    db.transaction(READER_PDF_CACHE_STORE, "readonly").objectStore(READER_PDF_CACHE_STORE).get(documentKey)
  )) || null;
}

// Keeps the most recently opened PDFs; papers with a mind map keep theirs in the saved PDFs instead.
export async function putCachedPdf({ documentKey, bytes, sourceUrl = "", name = "" }) {
  if (!documentKey) return;
  const sha256 = await hashPdfBytes(bytes);
  const db = await openPaperDatabase();
  const transaction = db.transaction(READER_PDF_CACHE_STORE, "readwrite");
  const store = transaction.objectStore(READER_PDF_CACHE_STORE);
  store.put({
    documentKey,
    sha256,
    blob: new Blob([bytes], { type: "application/pdf" }),
    sourceUrl,
    name,
    size: bytes.byteLength,
    openedAt: Date.now()
  });
  const records = await requestToPromise(store.getAll());
  records
    .sort((left, right) => right.openedAt - left.openedAt)
    .slice(READER_PDF_CACHE_LIMIT)
    .forEach((record) => store.delete(record.documentKey));
  await transactionDone(transaction);
  return sha256;
}

// ---- Images of area selections (per device) ----
//
// An area is kept as a place in the PDF; these are only its pixels, cached.

export async function getAnnotationImages(annotationIds) {
  const db = await openPaperDatabase();
  const store = db.transaction(ANNOTATION_IMAGE_STORE, "readonly").objectStore(ANNOTATION_IMAGE_STORE);
  const records = await Promise.all(annotationIds.map((id) => requestToPromise(store.get(id))));
  return new Map(records.filter(Boolean).map((record) => [record.annotationId, record]));
}

// `rectKey`: the area's place the image was drawn for (see src/pdf/render-area.js).
export async function putAnnotationImage({ annotationId, dataUrl, width, height, rectKey = "" }) {
  const db = await openPaperDatabase();
  const transaction = db.transaction(ANNOTATION_IMAGE_STORE, "readwrite");
  transaction.objectStore(ANNOTATION_IMAGE_STORE).put({ annotationId, dataUrl, width, height, rectKey, createdAt: Date.now() });
  await transactionDone(transaction);
}
