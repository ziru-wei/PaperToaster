// Reads what "Map the sections" needs from a paper's PDF: its outline (the
// PDF's own table of contents, else the headings Paper Toaster inferred when
// it parsed the paper) and where each heading sits on its page.

import * as pdfjsLib from "../../vendor/pdfjs/pdf.mjs";
import { readLocalPdfBytes } from "../document/local-pdf-import.js";
import { getLocalPdfHashFromDocumentKey } from "../storage/document-key.js";
import { getStoredDocumentByDocumentKey } from "../storage/document-store.js";
import { getCachedPdf, getMindMap } from "../storage/reader-notes-store.js";
import { findChildEntries, locateAtDestination, locateHeading, outlineWithKeys, selectMainSections } from "./section-map.js";

if (globalThis.chrome?.runtime?.getURL) {
  pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL("vendor/pdfjs/pdf.worker.mjs");
}

export class SectionMapError extends Error {}

// The PDF the Reader shows for this paper: the copy kept for its mind map, an
// imported PDF, or the Reader's cache.
export async function loadPdfBytes(documentKey) {
  const localHash = getLocalPdfHashFromDocumentKey(documentKey);
  if (localHash) return new Uint8Array((await readLocalPdfBytes(localHash)).bytes);
  const map = await getMindMap(documentKey);
  if (map?.pdfSha256) {
    const saved = await readLocalPdfBytes(map.pdfSha256).catch(() => null);
    if (saved?.bytes) return new Uint8Array(saved.bytes);
  }
  const cached = await getCachedPdf(documentKey);
  if (cached?.blob) return new Uint8Array(await cached.blob.arrayBuffer());
  throw new SectionMapError("Open this paper in the Reader first, then try again.");
}

async function resolveDestination(pdf, dest) {
  try {
    const explicit = typeof dest === "string" ? await pdf.getDestination(dest) : dest;
    if (!Array.isArray(explicit)) return null;
    const target = explicit[0];
    const pageIndex = Number.isInteger(target) ? target : target && typeof target === "object" ? await pdf.getPageIndex(target) : null;
    if (pageIndex === null) return null;
    // An XYZ destination names the left and top of the spot it points at; FitH and FitBH its top.
    const kind = explicit[1]?.name;
    const y = kind === "XYZ" ? explicit[3] : kind === "FitH" || kind === "FitBH" ? explicit[2] : null;
    const x = kind === "XYZ" ? explicit[2] : null;
    return { page: pageIndex + 1, y: Number.isFinite(y) ? y : null, x: Number.isFinite(x) ? x : null };
  } catch {
    return null;
  }
}

async function readOutline(pdf, documentKey) {
  const tree = await pdf.getOutline().catch(() => null);
  const entries = [];
  const visit = async (items, depth) => {
    for (const item of items || []) {
      const where = await resolveDestination(pdf, item.dest);
      entries.push({ title: String(item.title || "").trim(), depth, page: where?.page || null, y: where?.y ?? null, x: where?.x ?? null });
      await visit(item.items, depth + 1);
    }
  };
  await visit(tree, 0);
  if (entries.length) return entries;
  // No table of contents in the PDF: the headings inferred when the paper was parsed.
  const stored = await getStoredDocumentByDocumentKey(documentKey).catch(() => null);
  const inferred = stored?.artifacts?.outline?.outline;
  return (Array.isArray(inferred) ? inferred : []).map((item) => ({
    title: String(item.title || "").trim(),
    depth: Number(item.depth) || 0,
    page: Number(item.resolvedPage) || null,
    y: null
  }));
}

async function readPageItems(pdf, pageNumber, cache) {
  if (cache.has(pageNumber)) return cache.get(pageNumber);
  const page = await pdf.getPage(pageNumber);
  const content = await page.getTextContent();
  const items = content.items
    .filter((item) => typeof item.str === "string" && item.str.trim())
    .map((item) => {
      const [a, b, c, d, e, f] = item.transform;
      return {
        str: item.str,
        x: e,
        y: f,
        width: item.width,
        size: Math.hypot(c, d) || Math.hypot(a, b) || item.height || 0,
        fontName: content.styles?.[item.fontName]?.fontFamily
          ? `${item.fontName} ${content.styles[item.fontName].fontFamily}`
          : item.fontName || ""
      };
    });
  cache.set(pageNumber, items);
  return items;
}

// Finds a heading on the page its outline entry names, else on the pages
// nearest to it (an inferred outline's page can be off, or missing: then
// nearest to `hint`, the page of the heading before it).
async function findHeading(pdf, entry, cache, hint = 1) {
  // The PDF's own table of contents points at the heading: highlight the line there.
  if (entry.page && Number.isFinite(entry.y) && entry.page <= pdf.numPages) {
    const found = locateAtDestination(await readPageItems(pdf, entry.page, cache), entry.title, entry);
    if (found) return found;
  }
  const anchor = entry.page || hint;
  const pages = Array.from({ length: pdf.numPages }, (_, index) => index + 1)
    .sort((left, right) => (Math.abs(left - anchor) - Math.abs(right - anchor)) || (right - left));
  for (const pageNumber of pages) {
    const found = locateHeading(await readPageItems(pdf, pageNumber, cache), entry.title, {
      page: pageNumber,
      y: pageNumber === entry.page ? entry.y : null
    });
    if (found) return found;
  }
  // Nothing on any page reads like the title (its text may be garbled in the
  // PDF): the line the table of contents points at is still the heading.
  if (entry.page && Number.isFinite(entry.y) && entry.page <= pdf.numPages) {
    return locateAtDestination(await readPageItems(pdf, entry.page, cache), entry.title, { ...entry, trust: true });
  }
  return null;
}

// Resolves to { sections (each heading and child with `found`), start, end, startFallback }.
export async function readPaperSections(documentKey) {
  const bytes = await loadPdfBytes(documentKey);
  const loadingTask = pdfjsLib.getDocument({ data: bytes, verbosity: pdfjsLib.VerbosityLevel.ERRORS, useWorkerFetch: false, isEvalSupported: false, useSystemFonts: true });
  const pdf = await loadingTask.promise;
  try {
    const outline = await readOutline(pdf, documentKey);
    if (!outline.length) throw new SectionMapError("Could not find this paper's section headings.");
    const selection = selectMainSections(outline);
    const cache = new Map();
    let hint = 1;
    for (const section of selection.sections) {
      section.found = await findHeading(pdf, section, cache, hint);
      hint = section.found?.rects[0]?.page || hint;
      for (const child of section.children) {
        child.found = await findHeading(pdf, child, cache, hint);
        hint = child.found?.rects[0]?.page || hint;
      }
    }
    return selection;
  } finally {
    await loadingTask.destroy().catch(() => {});
  }
}

// The headings directly under the heading a card was made from (its
// `sectionKey`), each with `found`. Resolves to { entry, children }.
export async function readSubheadings(documentKey, sectionKey) {
  const bytes = await loadPdfBytes(documentKey);
  const loadingTask = pdfjsLib.getDocument({ data: bytes, verbosity: pdfjsLib.VerbosityLevel.ERRORS, useWorkerFetch: false, isEvalSupported: false, useSystemFonts: true });
  const pdf = await loadingTask.promise;
  try {
    const outline = await readOutline(pdf, documentKey);
    const result = findChildEntries(outline, sectionKey);
    if (!result) throw new SectionMapError("Could not find this heading in the paper's outline.");
    const cache = new Map();
    let hint = result.entry.page || 1;
    for (const child of result.children) {
      child.found = await findHeading(pdf, child, cache, hint);
      hint = child.found?.rects[0]?.page || hint;
    }
    return result;
  } finally {
    await loadingTask.destroy().catch(() => {});
  }
}

async function withPdf(documentKey, run) {
  const bytes = await loadPdfBytes(documentKey);
  const loadingTask = pdfjsLib.getDocument({ data: bytes, verbosity: pdfjsLib.VerbosityLevel.ERRORS, useWorkerFetch: false, isEvalSupported: false, useSystemFonts: true });
  const pdf = await loadingTask.promise;
  try {
    return await run(pdf);
  } finally {
    await loadingTask.destroy().catch(() => {});
  }
}

// Every heading in the paper, with its level and `sectionKey`.
export async function readPaperOutline(documentKey) {
  return withPdf(documentKey, async (pdf) => {
    const outline = outlineWithKeys(await readOutline(pdf, documentKey));
    if (!outline.length) throw new SectionMapError("Could not find this paper's section headings.");
    return outline;
  });
}

// Finds each of these headings (from readPaperOutline) in the PDF: sets `found`.
export async function locateOutlineEntries(documentKey, entries) {
  return withPdf(documentKey, async (pdf) => {
    const cache = new Map();
    let hint = 1;
    for (const entry of entries) {
      entry.found = await findHeading(pdf, entry, cache, hint);
      hint = entry.found?.rects[0]?.page || hint;
    }
    return entries;
  });
}
