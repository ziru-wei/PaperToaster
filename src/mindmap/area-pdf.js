// The side panel draws area cards from the paper's PDF itself (the copy kept
// for its mind map, an imported PDF, or the Reader's cache), so an area made
// on another device, or resized in the Reader, shows without opening the
// paper. One PDF stays open per paper while areas are being drawn, and is let
// go a little after.

import * as pdfjsLib from "../../vendor/pdfjs/pdf.mjs";
import { renderAreaFromPdf } from "../pdf/render-area.js";
import { putAnnotationImage } from "../storage/reader-notes-store.js";
import { loadPdfBytes } from "./section-map-pdf.js";

const IDLE_MS = 60_000;
let open = null; // { documentKey, task, pdf, timer }

async function openPdf(documentKey) {
  if (open?.documentKey === documentKey) {
    clearTimeout(open.timer);
    return open.pdf;
  }
  close();
  const entry = { documentKey, task: null, pdf: null, timer: 0 };
  open = entry;
  entry.pdf = (async () => {
    const bytes = await loadPdfBytes(documentKey);
    entry.task = pdfjsLib.getDocument({ data: bytes, verbosity: pdfjsLib.VerbosityLevel.ERRORS, useWorkerFetch: false, isEvalSupported: false, useSystemFonts: true });
    return entry.task.promise;
  })();
  entry.pdf.catch(() => { if (open === entry) open = null; });
  return entry.pdf;
}

function close() {
  if (!open) return;
  clearTimeout(open.timer);
  open.task?.destroy().catch(() => {});
  open = null;
}

function releaseLater(documentKey) {
  if (open?.documentKey !== documentKey) return;
  clearTimeout(open.timer);
  open.timer = setTimeout(close, IDLE_MS);
}

// Draws each area and caches its pixels. Resolves to a Map of annotation id
// to image record; throws when the paper's PDF is not on this device.
export async function renderAreasFromPaper(documentKey, areas) {
  const out = new Map();
  if (!areas.length) return out;
  try {
    const pdf = await openPdf(documentKey);
    for (const annotation of areas) {
      const image = await renderAreaFromPdf(pdf, annotation).catch(() => null);
      if (!image) continue;
      await putAnnotationImage(image).catch(() => {});
      out.set(annotation.id, image);
    }
  } finally {
    releaseLater(documentKey);
  }
  return out;
}
