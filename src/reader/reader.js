// Paper Toaster's own PDF reader. It shows a web PDF (?src=<url>) or a saved
// local PDF (?pdf=<sha256>) with PDF.js, so the extension can do what the
// browser's viewer never lets it: highlight text, select an area, and jump
// back to the exact place a mind map card came from. The mind map itself lives
// in the side panel; the two talk through extension messages.

import { attachInkWriting, createInkBar, createInkSurface } from "../ink/ink.js";
import * as pdfjsLib from "../../vendor/pdfjs/pdf.mjs";
import { MessageType } from "../shared/messages.js";
import { attachSplitScreenButtons } from "../components/split-screen-buttons.js";
import { attachCitationPreviews } from "./citation-popover.js";
import { getLineJoins, getPageWords, respaceText } from "./line-spacing.js";
import {
  getDocumentMemoryKey,
  getLocalPdfHashFromUrl,
  getReaderSourceUrl
} from "../storage/document-key.js";
import { fetchPdfBytes } from "../pdf/fetch-pdf.js";
import { isAreaImageCurrent, renderAreaFromPdf } from "../pdf/render-area.js";
import { fetchPdfBytesViaSitePage } from "../pdf/fetch-pdf-via-page.js";
import { readLocalPdfBytes } from "../document/local-pdf-import.js";
import { getLibraryPaperSummary } from "../storage/library-store.js";
import { getStoredDocumentByDocumentKey } from "../storage/document-store.js";
import { locateHeading } from "../mindmap/section-map.js";
import {
  createAnnotation,
  deleteAnnotation,
  getAnnotationImages,
  getCachedPdf,
  getMindMap,
  getPageInkStrokes,
  getReaderNotes,
  listAnnotations,
  listMindMapNodes,
  putAnnotationImage,
  putCachedPdf,
  pageInkChanges,
  restoreReaderNotes,
  syncMindMapPdf,
  updateAnnotation,
  writeReaderNotes
} from "../storage/reader-notes-store.js";
import {
  ANNOTATION_DRAG_TYPE,
  MIND_MAP_SELECTION_KEY,
  DEFAULT_HIGHLIGHT_COLOR,
  HIGHLIGHT_COLORS,
  getColorLabel,
  normalizeHighlightColor
} from "../mindmap/mindmap-model.js";
import {
  clientRectsToPageRects,
  containsPoint,
  mergeLineRects,
  pdfRectToPercentBox
} from "./reader-geometry.js";

const VENDOR = chrome.runtime.getURL("vendor/pdfjs/");
pdfjsLib.GlobalWorkerOptions.workerSrc = `${VENDOR}pdf.worker.mjs`;
// The viewer components read PDF.js from a global.
globalThis.pdfjsLib = pdfjsLib;
const { EventBus, PDFFindController, PDFLinkService, PDFViewer, SpreadMode } = await import("../../vendor/pdfjs/web/pdf_viewer.mjs");

const HIGHLIGHT_DEFAULTS_KEY = "readerHighlightDefaultsV1";
// "auto": every highlight in a library paper becomes a mind map card at once.
// "annotate": highlights stay highlights until dragged into the mind map.
const CARD_MODE_KEY = "readerCardModeV1";
const MIN_ZOOM = 0.2;
const MAX_ZOOM = 2;

const $ = (id) => document.getElementById(id);
const elements = {
  title: $("readerTitle"),
  pageNumber: $("pageNumber"),
  pageCount: $("pageCount"),
  zoomSelect: $("zoomSelect"),
  zoomCustom: $("zoomCustom"),
  container: $("viewerContainer"),
  viewer: $("viewer"),
  status: $("readerStatus"),
  statusText: $("readerStatusText"),
  statusActions: $("readerStatusActions"),
  selectionToolbar: $("selectionToolbar"),
  annotationMenu: $("annotationMenu"),
  outlinePane: $("outlinePane"),
  findBar: $("findBar"),
  findInput: $("findInput"),
  findCount: $("findCount")
};

const localPdfHash = getLocalPdfHashFromUrl(location.href);
const sourceUrl = getReaderSourceUrl(location.href);
const documentKey = getDocumentMemoryKey(location.href);

const state = {
  pdf: null,
  // The PDF as fetched, for Download and Print.
  pdfBlob: null,
  title: "",
  annotations: [],
  color: DEFAULT_HIGHLIGHT_COLOR,
  // This paper's names for the highlight colors (its mind map's colorLabels).
  colorLabels: {},
  cardMode: "auto",
  areaMode: false,
  focusedAnnotationId: "",
  // The annotation whose comment sticky is open for writing.
  commentEditingId: "",
  // The pen (toolbar): on or off, and its ink, width and tool.
  inking: false,
  ink: { ink: "black", width: "thin", tool: "pen" },
  // Two pages side by side.
  spread: false
};

const eventBus = new EventBus();
const linkService = new PDFLinkService({ eventBus });
const findController = new PDFFindController({ eventBus, linkService });
const pdfViewer = new PDFViewer({
  container: elements.container,
  viewer: elements.viewer,
  eventBus,
  linkService,
  findController,
  textLayerMode: 1,
  annotationMode: pdfjsLib.AnnotationMode.ENABLE
});
linkService.setViewer(pdfViewer);
const citationPreviews = attachCitationPreviews({
  container: elements.container,
  linkService,
  iconUrl: (icon) => chrome.runtime.getURL(`src/assets/icons/${icon}.svg`),
  getPaper: () => ({ documentKey, title: state.title, url: sourceUrl || "" })
});

// ---------------------------------------------------------------- loading

async function loadPdfBytes() {
  if (localPdfHash) {
    const { bytes, name } = await readLocalPdfBytes(localPdfHash);
    return { bytes, name };
  }
  if (!sourceUrl) throw new Error("This link does not name a PDF.");
  // A paper with a mind map always opens the copy its cards were made on.
  const map = await getMindMap(documentKey).catch(() => null);
  if (map?.pdfSha256) {
    try {
      const { bytes, name } = await readLocalPdfBytes(map.pdfSha256);
      return { bytes, name };
    } catch (error) {
      console.debug("[Paper Toaster] The saved PDF for this mind map is not available yet", error);
    }
  }
  const cached = await getCachedPdf(documentKey).catch(() => null);
  if (cached?.blob) {
    return { bytes: await cached.blob.arrayBuffer(), name: cached.name || "" };
  }
  let bytes;
  if (/^file:/i.test(sourceUrl)) {
    const response = await fetch(sourceUrl).catch(() => null);
    if (!response?.ok) {
      throw new Error("Paper Toaster cannot read files on this computer yet.\nTurn on \"Allow access to file URLs\" for Paper Toaster in the browser's extensions page.");
    }
    bytes = await response.arrayBuffer();
  } else {
    try {
      bytes = (await fetchPdfBytes(sourceUrl)).bytes;
    } catch (error) {
      // Publishers often refuse a request that does not come from their own
      // pages (HTTP 403), so ask again from inside a page of that site.
      elements.statusText.textContent = "Opening PDF… asking the site from one of its own pages.";
      try {
        bytes = await fetchPdfBytesViaSitePage(sourceUrl);
      } catch (pageError) {
        throw new Error(`${error.message || String(error)}\n${pageError.message || String(pageError)}`);
      }
    }
  }
  const name = decodeURIComponent(new URL(sourceUrl).pathname.split("/").pop() || "");
  putCachedPdf({ documentKey, bytes: bytes.slice(0), sourceUrl, name }).catch((error) => {
    console.debug("[Paper Toaster] Could not cache this PDF", error);
  });
  return { bytes, name };
}

async function start() {
  renderDefaultControls();
  $("openNative").hidden = !sourceUrl;
  let loaded;
  try {
    loaded = await loadPdfBytes();
  } catch (error) {
    showStatus(`Could not open this PDF.\n${error.message || String(error)}`, { offerNative: Boolean(sourceUrl) });
    return;
  }
  state.pdfBlob = new Blob([loaded.bytes.slice(0)], { type: "application/pdf" });
  try {
    state.pdf = await pdfjsLib.getDocument({
      verbosity: pdfjsLib.VerbosityLevel.ERRORS,
      data: new Uint8Array(loaded.bytes),
      cMapUrl: `${VENDOR}cmaps/`,
      cMapPacked: true,
      standardFontDataUrl: `${VENDOR}standard_fonts/`,
      wasmUrl: `${VENDOR}wasm/`,
      isEvalSupported: false
    }).promise;
  } catch (error) {
    showStatus(`This file could not be read as a PDF.\n${error.message || String(error)}`, { offerNative: Boolean(sourceUrl) });
    return;
  }
  pdfViewer.setDocument(state.pdf);
  linkService.setDocument(state.pdf, null);
  citationPreviews.setDocument(state.pdf);
  elements.pageCount.textContent = `/ ${state.pdf.numPages}`;
  elements.pageNumber.max = String(state.pdf.numPages);
  elements.status.hidden = true;
  renderTitle(loaded.name);
  renderOutline();
  await reloadAnnotations();
  ensureAreaImages();
  void repairLineSpacing();
  chrome.runtime.sendMessage({ type: MessageType.READER_READY, documentKey, sourceUrl: sourceUrl || location.href }).catch(() => {});
}

function showStatus(text, { offerNative = false } = {}) {
  elements.status.hidden = false;
  elements.statusText.textContent = text;
  elements.statusActions.hidden = !offerNative;
}

async function renderTitle(fileName) {
  const paper = await getLibraryPaperSummary(documentKey).catch(() => null);
  let title = paper?.title || "";
  if (!title) {
    const metadata = await state.pdf.getMetadata().catch(() => null);
    title = String(metadata?.info?.Title || "").trim();
  }
  title ||= fileName || "PDF";
  state.title = title;
  elements.title.textContent = title;
  document.title = title;
}

// ---------------------------------------------------------------- view state

const viewStateKey = `readerView:${documentKey}`;
let saveViewTimer = 0;

function saveViewState() {
  window.clearTimeout(saveViewTimer);
  saveViewTimer = window.setTimeout(() => {
    try {
      localStorage.setItem(viewStateKey, JSON.stringify({
        page: pdfViewer.currentPageNumber,
        scale: pdfViewer.currentScaleValue,
        top: elements.container.scrollTop
      }));
    } catch {
      // The view position is a convenience; a full storage quota only loses it.
    }
  }, 300);
}

eventBus.on("pagesinit", () => {
  chrome.storage.local.get(SPREAD_KEY).then((stored) => {
    if (stored?.[SPREAD_KEY]) setSpread(true, { save: false });
  }).catch(() => {}).then(async () => {
    // While the side panel has its own window, a paper opened here takes the
    // split reading layout for this window's shape right away.
    if (await isSplitScreenActive()) applySplitLayout();
  });
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem(viewStateKey) || "null");
  } catch {
    saved = null;
  }
  pdfViewer.currentScaleValue = saved?.scale || "page-width";
  const hashPage = Number(/[#&]page=(\d+)/.exec(sourceUrl || "")?.[1]);
  if (saved?.page) {
    pdfViewer.currentPageNumber = saved.page;
    if (Number.isFinite(saved.top)) requestAnimationFrame(() => { elements.container.scrollTop = saved.top; });
  } else if (hashPage) {
    pdfViewer.currentPageNumber = hashPage;
  }
});

eventBus.on("pagechanging", (event) => {
  elements.pageNumber.value = String(event.pageNumber);
  saveViewState();
});

eventBus.on("scalechanging", (event) => {
  // "Fit width" in a very wide or narrow window can land outside the limits.
  if (event.scale > MAX_ZOOM + 0.001 || event.scale < MIN_ZOOM - 0.001) {
    pdfViewer.currentScale = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, event.scale));
    return;
  }
  const preset = event.presetValue;
  const options = [...elements.zoomSelect.options].map((option) => option.value);
  const value = preset && options.includes(String(preset)) ? String(preset) : options.includes(String(event.scale)) ? String(event.scale) : "custom";
  if (value === "custom") {
    elements.zoomCustom.hidden = false;
    elements.zoomCustom.textContent = `${Math.round(event.scale * 100)}%`;
  }
  elements.zoomSelect.value = value;
  saveViewState();
});

elements.container.addEventListener("scroll", () => {
  hidePopovers();
  saveViewState();
}, { passive: true });

elements.pageNumber.addEventListener("change", () => {
  const page = Math.round(Number(elements.pageNumber.value));
  if (page >= 1 && page <= (state.pdf?.numPages || 0)) pdfViewer.currentPageNumber = page;
  else elements.pageNumber.value = String(pdfViewer.currentPageNumber);
});

elements.zoomSelect.addEventListener("change", () => {
  if (elements.zoomSelect.value !== "custom") pdfViewer.currentScaleValue = elements.zoomSelect.value;
});
// Zoom stays between 20% and 200%. The page is stretched at once and redrawn
// sharply a moment after the gesture rests, which keeps zooming smooth.
function zoomBy(factor, origin = null) {
  const current = pdfViewer.currentScale;
  const next = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, current * factor));
  if (!state.pdf || Math.abs(next - current) < 0.001) return;
  pdfViewer.updateScale({ scaleFactor: next / current, drawingDelay: 400, ...(origin ? { origin } : {}) });
}

$("zoomIn").addEventListener("click", () => zoomBy(1.1));
$("zoomOut").addEventListener("click", () => zoomBy(1 / 1.1));

// Pinch and ⌘/Ctrl + wheel zoom the page, not the browser. Wheel events
// arrive in bursts, so they are gathered and applied once per frame.
let pendingZoomDelta = 0;
let pendingZoomOrigin = null;
let zoomFrame = 0;
elements.container.addEventListener("wheel", (event) => {
  if (!event.ctrlKey && !event.metaKey) return;
  event.preventDefault();
  // A mouse wheel notch reports a far larger delta than a pinch does.
  pendingZoomDelta += Math.max(-40, Math.min(40, event.deltaY));
  pendingZoomOrigin = [event.clientX, event.clientY];
  if (zoomFrame) return;
  zoomFrame = requestAnimationFrame(() => {
    zoomFrame = 0;
    const factor = Math.exp(-pendingZoomDelta * 0.004);
    pendingZoomDelta = 0;
    zoomBy(Math.max(0.9, Math.min(1.1, factor)), pendingZoomOrigin);
  });
}, { passive: false });

// ---------------------------------------------------------------- outline

async function renderOutline() {
  const outline = await state.pdf.getOutline().catch(() => null);
  const items = [];
  const visit = (nodes, depth) => {
    for (const node of nodes || []) {
      items.push({ title: node.title, dest: node.dest, depth });
      visit(node.items, depth + 1);
    }
  };
  visit(outline, 0);
  // No table of contents in the PDF: the headings found when the paper was parsed.
  if (!items.length) {
    const stored = await getStoredDocumentByDocumentKey(documentKey).catch(() => null);
    const inferred = stored?.artifacts?.outline?.outline;
    for (const entry of Array.isArray(inferred) ? inferred : []) {
      const title = String(entry.title || "").trim();
      if (title) items.push({ title, page: Number(entry.resolvedPage) || null, depth: Number(entry.depth) || 0 });
    }
  }
  if (!items.length) {
    const empty = document.createElement("p");
    empty.className = "reader-outline-empty";
    empty.textContent = "This PDF has no table of contents.";
    elements.outlinePane.replaceChildren(empty);
    return;
  }
  elements.outlinePane.replaceChildren(...items.map((item) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "reader-outline-item";
    // Top-level sections stand out in bold.
    button.classList.toggle("top-level", item.depth === 0);
    button.style.setProperty("--depth", String(item.depth));
    button.textContent = item.title;
    button.addEventListener("click", () => {
      if (item.dest) linkService.goToDestination(item.dest);
      else if (item.page) goToHeading(item);
    });
    return button;
  }));
}

// An inferred heading: its page, then the heading's line on it when it can be found.
async function goToHeading(item) {
  pdfViewer.scrollPageIntoView({ pageNumber: item.page });
  try {
    const page = await state.pdf.getPage(item.page);
    const content = await page.getTextContent();
    const items = content.items.filter((entry) => typeof entry.str === "string" && entry.str.trim()).map((entry) => ({
      str: entry.str,
      x: entry.transform[4],
      y: entry.transform[5],
      width: entry.width,
      size: Math.hypot(entry.transform[2], entry.transform[3]) || entry.height || 0,
      fontName: entry.fontName || ""
    }));
    const found = locateHeading(items, item.title, { page: item.page });
    const rect = found?.rects[0];
    if (rect) {
      pdfViewer.scrollPageIntoView({
        pageNumber: item.page,
        destArray: [null, { name: "XYZ" }, Math.max(0, rect.x1 - 40), rect.y2 + 40, null],
        ignoreDestinationZoom: true
      });
    }
  } catch (error) {
    console.debug("[Paper Toaster] Could not find a heading on its page", error);
  }
}

function setOutlineOpen(open) {
  // The paper may have been parsed since the Reader opened.
  if (open) renderOutline();
  elements.outlinePane.hidden = !open;
  document.body.classList.toggle("outline-open", open);
  $("outlineToggle").setAttribute("aria-expanded", String(open));
}

$("outlineToggle").addEventListener("click", () => setOutlineOpen(elements.outlinePane.hidden));

// ---------------------------------------------------------------- find

function dispatchFind(type = "", findPrevious = false) {
  eventBus.dispatch("find", {
    source: window,
    type,
    query: elements.findInput.value,
    caseSensitive: false,
    entireWord: false,
    highlightAll: true,
    findPrevious,
    matchDiacritics: false
  });
}

function setFindOpen(open) {
  elements.findBar.hidden = !open;
  if (open) {
    elements.findInput.focus();
    elements.findInput.select();
  } else {
    eventBus.dispatch("findbarclose", { source: window });
  }
}

$("findToggle").addEventListener("click", () => setFindOpen(elements.findBar.hidden));
$("findClose").addEventListener("click", () => setFindOpen(false));
$("findNext").addEventListener("click", () => dispatchFind("again", false));
$("findPrevious").addEventListener("click", () => dispatchFind("again", true));
elements.findInput.addEventListener("input", () => dispatchFind(""));
elements.findInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") dispatchFind("again", event.shiftKey);
  if (event.key === "Escape") setFindOpen(false);
});
eventBus.on("updatefindmatchescount", (event) => {
  const { current = 0, total = 0 } = event.matchesCount || {};
  elements.findCount.textContent = total ? `${current} / ${total}` : elements.findInput.value ? "No match" : "";
});
eventBus.on("updatefindcontrolstate", (event) => {
  const { current = 0, total = 0 } = event.matchesCount || {};
  elements.findCount.textContent = total ? `${current} / ${total}` : elements.findInput.value ? "No match" : "";
});

// ---------------------------------------------------------------- highlight defaults

function createColorButton(color, checked, onPick) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "reader-color";
  button.dataset.color = color;
  // What the color means in this paper, shown on hover.
  const label = getColorLabel(color, state.colorLabels);
  button.dataset.tip = label;
  button.setAttribute("role", "radio");
  button.setAttribute("aria-label", label);
  button.setAttribute("aria-checked", String(checked));
  button.addEventListener("click", () => onPick(color));
  return button;
}

async function loadColorLabels() {
  const map = await getMindMap(documentKey).catch(() => null);
  state.colorLabels = map?.colorLabels && typeof map.colorLabels === "object" ? map.colorLabels : {};
}
loadColorLabels();

// The heading colors (purple, lavender, and the purple underline) wait behind
// "…", beside the everyday four.
const HEADING_COLORS = ["purple", "lavender"];
const EVERYDAY_COLORS = HIGHLIGHT_COLORS.filter((color) => !HEADING_COLORS.includes(color));

function createColorChoices(checkedColor, onPick, { onLine = null, lineChecked = false } = {}) {
  const more = document.createElement("span");
  more.className = "reader-more-colors";
  more.append(...HEADING_COLORS.map((color) => createColorButton(color, color === checkedColor, onPick)));
  if (onLine) more.append(createUnderlineButton(onLine, { checked: lineChecked, color: "purple", label: "Purple underline (heading)" }));
  const open = HEADING_COLORS.includes(checkedColor) || lineChecked;
  more.hidden = !open;
  const toggle = createIconButton("more", "Heading colors", (event) => {
    event.stopPropagation();
    more.hidden = !more.hidden;
    toggle.setAttribute("aria-expanded", String(!more.hidden));
  }, "reader-more-toggle");
  toggle.setAttribute("aria-expanded", String(open));
  return [...EVERYDAY_COLORS.map((color) => createColorButton(color, color === checkedColor, onPick)), toggle, more];
}

function renderDefaultControls() {
  // The toolbar has no color bar any more; the last color used is remembered.
  if (!$("defaultColors")) return;
  $("defaultColors").replaceChildren(...createColorChoices(state.color, (picked) => {
    state.color = picked;
    saveHighlightDefaults();
  }));
}

function saveHighlightDefaults() {
  renderDefaultControls();
  chrome.storage.local.set({ [HIGHLIGHT_DEFAULTS_KEY]: { color: state.color } }).catch(() => {});
}

chrome.storage.local.get(HIGHLIGHT_DEFAULTS_KEY).then((stored) => {
  state.color = normalizeHighlightColor(stored[HIGHLIGHT_DEFAULTS_KEY]?.color);
  renderDefaultControls();
}).catch(() => {});

// The red underline: a tool of its own beside the highlight colors.
// `color`: "purple" for a heading's underline (style "line"); red otherwise.
function createUnderlineButton(onClick, { checked = false, color = "", label = "Underline" } = {}) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "reader-underline";
  if (color) button.dataset.color = color;
  button.setAttribute("aria-label", label);
  if (checked) button.setAttribute("aria-pressed", "true");
  // Lucide's underline icon, in the underline's red.
  const mark = document.createElement("span");
  mark.className = "reader-icon";
  mark.setAttribute("aria-hidden", "true");
  mark.style.setProperty("--icon", `url("${chrome.runtime.getURL("src/assets/icons/underline.svg")}")`);
  button.append(mark);
  button.addEventListener("click", onClick);
  return button;
}

// ---------------------------------------------------------------- drawing annotations

function getPageParts(pageNumber) {
  const pageView = pdfViewer.getPageView(pageNumber - 1);
  if (!pageView?.div || !pageView.viewport) return null;
  return { pageView, div: pageView.div, viewport: pageView.viewport };
}

function drawPageAnnotations(pageNumber) {
  const parts = getPageParts(pageNumber);
  if (!parts) return;
  let layer = parts.div.querySelector(":scope > .pt-annotation-layer");
  if (!layer) {
    layer = document.createElement("div");
    layer.className = "pt-annotation-layer blend";
    parts.div.append(layer);
  }
  const rects = [];
  for (const annotation of state.annotations) {
    for (const rect of annotation.rects) {
      if ((rect.page || annotation.page) !== pageNumber) continue;
      const box = pdfRectToPercentBox(rect, parts.viewport);
      const element = document.createElement("div");
      element.className = "pt-rect";

      element.dataset.annotationId = annotation.id;
      element.dataset.kind = annotation.kind;
      element.dataset.color = annotation.color;
      element.dataset.style = annotation.style;
      if (annotation.kind === "area") {
        // The text inside an area stays selectable (to highlight it), so the
        // area itself lets the pointer through; it is dragged into the mind
        // map by a grip at its top-right corner.
        const grip = document.createElement("div");
        grip.className = "pt-area-grip";
        grip.draggable = true;
        grip.style.setProperty("--icon", `url("${chrome.runtime.getURL("src/assets/icons/grip-vertical.svg")}")`);
        element.append(grip);
      } else {
        element.draggable = true;
      }
      Object.assign(element.style, { left: `${box.left}%`, top: `${box.top}%`, width: `${box.width}%`, height: `${box.height}%` });
      rects.push(element);
    }
  }
  rects.push(...createBrackets(pageNumber, parts.viewport));
  layer.replaceChildren(...rects);
  drawPageComments(pageNumber, parts);
  drawPageHandles(pageNumber, parts);
  drawPageInk(pageNumber, parts);
}

// ---------------------------------------------------------------- adjusting a range
//
// A focused annotation shows handles: at the start and end of a highlight
// (dragged to the exact character), or at two corners of an area selection.

function orderRects(annotation) {
  return [...annotation.rects].sort((left, right) => (
    ((left.page || annotation.page) - (right.page || annotation.page)) || (right.y2 - left.y2) || (left.x1 - right.x1)
  ));
}

// Page geometry for converting between PDF points and the screen.
function getPageGeometry(pageNumber) {
  const parts = getPageParts(pageNumber);
  if (!parts) return null;
  const bounds = parts.div.getBoundingClientRect();
  return {
    ...parts,
    bounds,
    scaleX: parts.viewport.width / parts.div.clientWidth,
    scaleY: parts.viewport.height / parts.div.clientHeight
  };
}

function pdfToClient(pageNumber, x, y) {
  const geometry = getPageGeometry(pageNumber);
  if (!geometry) return null;
  const [vx, vy] = geometry.viewport.convertToViewportPoint(x, y);
  return {
    x: geometry.bounds.left + geometry.div.clientLeft + vx / geometry.scaleX,
    y: geometry.bounds.top + geometry.div.clientTop + vy / geometry.scaleY
  };
}

function clientToPdf(pageNumber, clientX, clientY) {
  const geometry = getPageGeometry(pageNumber);
  if (!geometry) return null;
  const x = Math.max(0, Math.min(clientX - geometry.bounds.left - geometry.div.clientLeft, geometry.div.clientWidth));
  const y = Math.max(0, Math.min(clientY - geometry.bounds.top - geometry.div.clientTop, geometry.div.clientHeight));
  const [pdfX, pdfY] = geometry.viewport.convertToPdfPoint(x * geometry.scaleX, y * geometry.scaleY);
  return { x: pdfX, y: pdfY };
}

function drawPageHandles(pageNumber, parts) {
  let layer = parts.div.querySelector(":scope > .pt-handle-layer");
  if (!layer) {
    layer = document.createElement("div");
    layer.className = "pt-handle-layer";
    parts.div.append(layer);
  }
  const annotation = state.annotations.find((item) => item.id === state.focusedAnnotationId);
  const handles = [];
  if (annotation) {
    const ordered = orderRects(annotation);
    const first = ordered[0];
    const last = ordered.at(-1);
    const ends = annotation.kind === "area"
      ? [{ which: "start", rect: first, x: first.x1, y1: first.y2, y2: first.y2 }, { which: "end", rect: first, x: first.x2, y1: first.y1, y2: first.y1 }]
      : [{ which: "start", rect: first, x: first.x1, y1: first.y1, y2: first.y2 }, { which: "end", rect: last, x: last.x2, y1: last.y1, y2: last.y2 }];
    for (const end of ends) {
      if ((end.rect.page || annotation.page) !== pageNumber) continue;
      const box = pdfRectToPercentBox({ x1: end.x, y1: end.y1, x2: end.x + 0.01, y2: end.y2 + 0.01 }, parts.viewport);
      const handle = document.createElement("div");
      handle.className = `pt-handle ${end.which} ${annotation.kind}`;
      handle.dataset.color = annotation.style === "underline" ? "red" : annotation.color;
      Object.assign(handle.style, { left: `${box.left}%`, top: `${box.top}%`, height: annotation.kind === "area" ? "0" : `${box.height}%` });
      handle.addEventListener("pointerdown", (event) => startHandleDrag(event, annotation, end.which));
      handle.addEventListener("mousedown", (event) => event.stopPropagation());
      handle.addEventListener("mouseup", (event) => event.stopPropagation());
      handles.push(handle);
    }
  }
  layer.replaceChildren(...handles);
}

// The text position under a screen point, inside the PDF's text layer.
function caretAt(clientX, clientY) {
  let node = null;
  let offset = 0;
  if (document.caretPositionFromPoint) {
    const position = document.caretPositionFromPoint(clientX, clientY);
    node = position?.offsetNode;
    offset = position?.offset ?? 0;
  } else if (document.caretRangeFromPoint) {
    const range = document.caretRangeFromPoint(clientX, clientY);
    node = range?.startContainer;
    offset = range?.startOffset ?? 0;
  }
  const element = node?.nodeType === Node.TEXT_NODE ? node.parentElement : node;
  return element?.closest?.(".textLayer") ? { node, offset } : null;
}

function rangeBetween(a, b) {
  const range = document.createRange();
  range.setStart(a.node, a.offset);
  // Either end may be dragged past the other.
  if (range.comparePoint(b.node, b.offset) < 0) {
    range.setStart(b.node, b.offset);
    range.setEnd(a.node, a.offset);
  } else {
    range.setEnd(b.node, b.offset);
  }
  return range;
}

function redrawAnnotationPages(...annotations) {
  const pages = new Set(annotations.flatMap((annotation) => annotation.rects.map((rect) => rect.page || annotation.page)));
  pages.forEach((page) => drawPageAnnotations(page));
}

function startHandleDrag(event, annotation, which) {
  if (event.button !== 0) return;
  event.preventDefault();
  event.stopPropagation();
  hidePopovers();
  document.body.classList.add("adjusting-annotation");
  const original = annotation;
  let current = annotation;
  let anchor = null;
  if (annotation.kind === "text") {
    // The other end stays where it is.
    const ordered = orderRects(annotation);
    const fixed = which === "start" ? ordered.at(-1) : ordered[0];
    const point = pdfToClient(fixed.page || annotation.page, which === "start" ? fixed.x2 - 0.5 : fixed.x1 + 0.5, (fixed.y1 + fixed.y2) / 2);
    anchor = point && caretAt(point.x, point.y);
  }
  let frame = 0;
  let lastEvent = null;
  const update = () => {
    frame = 0;
    if (!lastEvent) return;
    let next = null;
    if (annotation.kind === "area") {
      const rect = annotation.rects[0];
      const page = rect.page || annotation.page;
      const point = clientToPdf(page, lastEvent.clientX, lastEvent.clientY);
      if (!point) return;
      const moved = which === "start" ? { ...rect, x1: point.x, y2: point.y } : { ...rect, x2: point.x, y1: point.y };
      const normalized = {
        page,
        x1: Math.min(moved.x1, moved.x2),
        y1: Math.min(moved.y1, moved.y2),
        x2: Math.max(moved.x1, moved.x2),
        y2: Math.max(moved.y1, moved.y2)
      };
      if (normalized.x2 - normalized.x1 < 8 || normalized.y2 - normalized.y1 < 8) return;
      next = { ...current, rects: [normalized] };
    } else {
      const caret = caretAt(lastEvent.clientX, lastEvent.clientY);
      if (!caret || !anchor) return;
      const selected = getRangeRects(rangeBetween(anchor, caret));
      if (!selected) return;
      next = { ...current, rects: selected.rects, text: selected.text, page: selected.rects[0].page };
    }
    const previous = current;
    current = next;
    state.annotations = state.annotations.map((item) => (item.id === annotation.id ? current : item));
    redrawAnnotationPages(previous, current);
  };
  const move = (moveEvent) => {
    lastEvent = moveEvent;
    if (!frame) frame = requestAnimationFrame(update);
  };
  const up = async () => {
    window.removeEventListener("pointermove", move, true);
    window.removeEventListener("pointerup", up, true);
    window.removeEventListener("pointercancel", up, true);
    // A quick release still applies the last position.
    if (frame) {
      cancelAnimationFrame(frame);
      update();
    }
    document.body.classList.remove("adjusting-annotation");
    if (current === original) {
      redrawAnnotationPages(original);
      return;
    }
    await recordUndo();
    const saved = await updateAnnotation(annotation.id, { rects: current.rects, text: current.text, page: current.page });
    if (saved?.kind === "area") await renderAreaImage(saved).catch(() => {});
    await reloadAnnotations();
    notifyNotesChanged();
    if (saved) showAnnotationMenu(saved);
  };
  window.addEventListener("pointermove", move, true);
  window.addEventListener("pointerup", up, true);
  window.addEventListener("pointercancel", up, true);
}

// ---------------------------------------------------------------- comments
//
// A comment on a highlight or underline is a sticky note in the page margin,
// beside the lines it belongs to, hanging a little past the page's edge. It is
// kept on the annotation (its `note`), so it syncs and shows in the mind map.

function getCommentSide(annotation, pageNumber, viewport) {
  const rects = annotation.rects.filter((rect) => (rect.page || annotation.page) === pageNumber);
  const center = rects.reduce((sum, rect) => sum + (rect.x1 + rect.x2) / 2, 0) / Math.max(1, rects.length);
  const [, , pageWidth] = viewport.viewBox;
  // A highlight in the left half of the page gets its sticky in the left margin.
  return center < pageWidth / 2 ? "left" : "right";
}

// Where a page's text starts and ends, left to right, in PDF points, so a
// sticky can fill the margin beside it without covering it. Found once per page.
const pageTextExtents = new Map();

function getPageTextExtent(pageNumber) {
  const known = pageTextExtents.get(pageNumber);
  if (known && !(known instanceof Promise)) return known;
  if (!known && state.pdf) {
    const pending = state.pdf.getPage(pageNumber)
      .then((page) => page.getTextContent())
      .then((content) => {
        const lefts = [];
        const rights = [];
        for (const item of content.items) {
          if (!item.str?.trim() || !item.transform) continue;
          const x = item.transform[4];
          lefts.push(x);
          rights.push(x + (item.width || 0));
        }
        if (!lefts.length) return null;
        lefts.sort((a, b) => a - b);
        rights.sort((a, b) => a - b);
        // Ignore the odd stray mark (a page number or line number far out).
        const trim = Math.floor(lefts.length * 0.01);
        return { left: lefts[trim], right: rights[rights.length - 1 - trim] };
      })
      .catch(() => null)
      .then((extent) => {
        pageTextExtents.set(pageNumber, extent);
        const parts = getPageParts(pageNumber);
        if (parts && extent) drawPageComments(pageNumber, parts);
      });
    pageTextExtents.set(pageNumber, pending);
  }
  return null;
}

// A sticky fills the margin from just beside the text to a little past the
// page's edge, in percent of the page so it scales with the zoom.
const STICKY_GAP = 5;
const STICKY_HANG = 6;
const STICKY_MIN = 40;
const STICKY_MAX = 130;

function getStickyBox(side, viewport, pageNumber) {
  const [x0, , x1] = viewport.viewBox;
  const pageWidth = x1 - x0;
  const extent = getPageTextExtent(pageNumber) || { left: x0 + 54, right: x1 - 54 };
  let left;
  let width;
  if (side === "right") {
    const start = Math.max(extent.right - x0 + STICKY_GAP, 0);
    width = Math.min(STICKY_MAX, Math.max(STICKY_MIN, pageWidth + STICKY_HANG - start));
    left = Math.min(start, pageWidth + STICKY_HANG - STICKY_MIN);
    if (width === STICKY_MIN) left = pageWidth + STICKY_HANG - STICKY_MIN;
  } else {
    const end = Math.min(extent.left - x0 - STICKY_GAP, pageWidth);
    width = Math.min(STICKY_MAX, Math.max(STICKY_MIN, end + STICKY_HANG));
    left = Math.max(-STICKY_HANG, end - width);
    if (width === STICKY_MIN) left = -STICKY_HANG;
  }
  return { left: (left / pageWidth) * 100, width: (width / pageWidth) * 100 };
}

function drawPageComments(pageNumber, parts) {
  let layer = parts.div.querySelector(":scope > .pt-comment-layer");
  if (!layer) {
    layer = document.createElement("div");
    layer.className = "pt-comment-layer";
    parts.div.append(layer);
  }
  const stickies = [];
  for (const annotation of state.annotations) {
    const editing = state.commentEditingId === annotation.id;
    if (!annotation.note && !editing) continue;
    const rects = annotation.rects.filter((rect) => (rect.page || annotation.page) === pageNumber);
    if (!rects.length) continue;
    // A comment sits on the page where its highlight starts.
    const firstPage = Math.min(...annotation.rects.map((rect) => rect.page || annotation.page));
    if (firstPage !== pageNumber) continue;
    const top = Math.max(...rects.map((rect) => rect.y2));
    const box = pdfRectToPercentBox({ x1: rects[0].x1, y1: top - 1, x2: rects[0].x1 + 1, y2: top }, parts.viewport);
    const side = getCommentSide(annotation, pageNumber, parts.viewport);
    const sticky = document.createElement("div");
    sticky.className = `pt-comment ${side}`;
    sticky.dataset.annotationId = annotation.id;
    sticky.dataset.color = annotation.style === "underline" ? "red" : annotation.color;
    sticky.classList.toggle("focused", state.focusedAnnotationId === annotation.id);
    sticky.style.top = `${box.top}%`;
    const place = getStickyBox(side, parts.viewport, pageNumber);
    sticky.style.left = `${place.left}%`;
    sticky.style.width = `${place.width}%`;
    // Zoomed out, a sticky shrinks with the page and shows only its first lines.
    sticky.classList.toggle("compact", parts.viewport.scale < 1.25);
    if (editing) {
      sticky.classList.add("editing");
      sticky.append(createCommentEditor(annotation));
    } else {
      const text = document.createElement("div");
      text.className = "pt-comment-text";
      text.textContent = annotation.note;
      sticky.append(text);
      sticky.addEventListener("mousedown", (event) => event.stopPropagation());
      sticky.addEventListener("mouseup", (event) => event.stopPropagation());
      sticky.addEventListener("click", (event) => {
        event.stopPropagation();
        // One redraw that both focuses the highlight and opens the editor;
        // two in a row made the sticky jump.
        state.commentEditingId = annotation.id;
        focusAnnotation(annotation.id, { notify: true, appear: true });
      });
    }
    stickies.push({ sticky, side, top: box.top });
  }
  layer.replaceChildren(...stickies.map((item) => item.sticky));
  layer.querySelectorAll(".pt-comment-edit").forEach(fitCommentEditor);
  // Stickies on the same side make room for each other, top to bottom.
  const pageHeight = parts.div.clientHeight || 1;
  for (const side of ["left", "right"]) {
    let bottom = -Infinity;
    stickies.filter((item) => item.side === side).sort((a, b) => a.top - b.top).forEach(({ sticky, top }) => {
      const topPx = Math.max((top / 100) * pageHeight, bottom + 4);
      // In percent of the page, so the sticky stays beside its lines while
      // the page is stretched during zooming, before it redraws.
      sticky.style.top = `${(topPx / pageHeight) * 100}%`;
      bottom = topPx + sticky.offsetHeight;
    });
  }
  const field = layer.querySelector(".pt-comment-edit");
  if (field && document.activeElement !== field) {
    field.focus({ preventScroll: true });
    field.setSelectionRange(field.value.length, field.value.length);
  }
}

// The editor is as tall as its text, like the note it replaces.
function fitCommentEditor(field) {
  field.style.height = "0px";
  field.style.height = `${field.scrollHeight}px`;
}

function startCommentEditing(annotationId) {
  hidePopovers();
  state.commentEditingId = annotationId;
  drawAllAnnotations();
}

function createCommentEditor(annotation) {
  const field = document.createElement("textarea");
  field.className = "pt-comment-edit";
  field.value = annotation.note || "";
  field.placeholder = "Comment…";
  field.rows = 1;
  field.setAttribute("aria-label", "Comment");
  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    state.commentEditingId = "";
    const note = field.value.trim();
    if (save && note !== (annotation.note || "")) {
      await recordUndo();
      await updateAnnotation(annotation.id, { note });
      await reloadAnnotations();
      notifyNotesChanged();
    } else {
      drawAllAnnotations();
    }
  };
  for (const type of ["mousedown", "mouseup", "click"]) field.addEventListener(type, (event) => event.stopPropagation());
  field.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.isComposing) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      finish(true);
    } else if (event.key === "Escape") {
      event.preventDefault();
      finish(false);
    }
  });
  field.addEventListener("input", () => fitCommentEditor(field));
  field.addEventListener("blur", () => finish(true));
  return field;
}

// The focused highlight (clicked, or jumped to from a card) is marked by
// square brackets on both sides of the lines it covers, not by an outline.
function createBrackets(pageNumber, viewport) {
  const annotation = state.annotations.find((item) => item.id === state.focusedAnnotationId);
  if (!annotation) return [];
  const rects = annotation.rects.filter((rect) => (rect.page || annotation.page) === pageNumber);
  if (!rects.length) return [];
  const bounds = rects.reduce((box, rect) => ({
    x1: Math.min(box.x1, rect.x1),
    y1: Math.min(box.y1, rect.y1),
    x2: Math.max(box.x2, rect.x2),
    y2: Math.max(box.y2, rect.y2)
  }), { x1: Infinity, y1: Infinity, x2: -Infinity, y2: -Infinity });
  const box = pdfRectToPercentBox(bounds, viewport);
  const gap = (4 / viewport.width) * 100;
  const width = (5 / viewport.width) * 100;
  const pad = (2 / viewport.height) * 100;
  return ["left", "right"].map((side) => {
    const bracket = document.createElement("div");
    bracket.className = `pt-bracket ${side}`;
    // In the annotation's own color (an underline's is red).
    bracket.dataset.color = annotation.style === "underline" ? "red" : annotation.color;
    Object.assign(bracket.style, {
      left: `${side === "left" ? box.left - gap - width : box.left + box.width + gap}%`,
      top: `${box.top - pad}%`,
      width: `${width}%`,
      height: `${box.height + pad * 2}%`
    });
    return bracket;
  });
}

function drawAllAnnotations() {
  for (let page = 1; page <= (state.pdf?.numPages || 0); page += 1) {
    if (pdfViewer.getPageView(page - 1)?.div?.querySelector(".canvasWrapper, .textLayer")) drawPageAnnotations(page);
  }
}

eventBus.on("pagerendered", (event) => drawPageAnnotations(event.pageNumber));
eventBus.on("textlayerrendered", (event) => drawPageAnnotations(event.pageNumber));

async function reloadAnnotations() {
  state.annotations = await listAnnotations(documentKey);
  if (state.focusedAnnotationId && !state.annotations.some((item) => item.id === state.focusedAnnotationId)) {
    state.focusedAnnotationId = "";
  }
  drawAllAnnotations();
}

// Highlights saved with words glued at line ends ("howresearchers") get
// their spaces back from the PDF's own line ends, once per highlight.
async function repairLineSpacing() {
  const pdf = state.pdf;
  const pending = state.annotations.filter((item) => item.kind === "text" && item.text && !item.textSpaced);
  if (!pdf || !pending.length) return;
  const changed = [];
  for (const page of new Set(pending.map((item) => item.page))) {
    if (!(page >= 1 && page <= pdf.numPages)) continue;
    let items;
    try {
      items = (await (await pdf.getPage(page)).getTextContent()).items;
    } catch {
      continue;
    }
    const joins = getLineJoins(items);
    const words = getPageWords(items);
    for (const annotation of pending.filter((item) => item.page === page)) {
      const text = respaceText(annotation.text, joins, words);
      changed.push({ ...annotation, text, textSpaced: true });
    }
  }
  if (state.pdf !== pdf || !changed.length) return;
  await writeReaderNotes({ putAnnotations: changed });
  await reloadAnnotations();
  if (changed.some((item, index) => item.text !== pending.find((before) => before.id === item.id)?.text)) notifyNotesChanged();
}

function notifyNotesChanged() {
  chrome.runtime.sendMessage({ type: MessageType.READER_NOTES_CHANGED, documentKey, source: "reader" }).catch(() => {});
}

// ---------------------------------------------------------------- creating annotations

async function isInLibrary() {
  return Boolean(await getLibraryPaperSummary(documentKey).catch(() => null));
}

async function getSelectedCardId() {
  const stored = await chrome.storage.session?.get(MIND_MAP_SELECTION_KEY).catch(() => ({}));
  return stored?.[MIND_MAP_SELECTION_KEY]?.[documentKey] || "";
}

// In a library paper every highlight and area selection becomes a card, under
// the card selected in the mind map. Elsewhere it stays a plain annotation.
async function addAnnotation(input) {
  await recordUndo();
  const inLibrary = await isInLibrary();
  const card = inLibrary && state.cardMode === "auto" ? { parentId: await getSelectedCardId() } : null;
  const { annotation, node } = await createAnnotation({
    documentKey,
    color: state.color,
    style: "fill",
    ...input
  }, { card });
  if (annotation.kind === "area") await renderAreaImage(annotation).catch(() => {});
  if (node) await syncMindMapPdf(documentKey).catch((error) => console.debug("[Paper Toaster] Could not keep this PDF for the mind map", error));
  await reloadAnnotations();
  notifyNotesChanged();
  if (node) {
    chrome.runtime.sendMessage({ type: MessageType.READER_ANNOTATION_FOCUSED, documentKey, annotationId: annotation.id, created: true }).catch(() => {});
  }
  return annotation;
}

function getSelectionRects() {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || !selection.rangeCount) return null;
  const range = selection.getRangeAt(0);
  if (!elements.viewer.contains(range.commonAncestorContainer)) return null;
  return getRangeRects(range);
}

// A text range as page rectangles (one per line) and its text.
function getRangeRects(range) {
  const pages = [...elements.viewer.querySelectorAll(".page")].map((div) => {
    const pageNumber = Number(div.dataset.pageNumber);
    const parts = getPageParts(pageNumber);
    return parts ? { pageNumber, bounds: div.getBoundingClientRect(), clientLeft: div.clientLeft, clientTop: div.clientTop, viewport: parts.viewport } : null;
  }).filter(Boolean);
  const rects = mergeLineRects(clientRectsToPageRects([...range.getClientRects()], pages));
  const text = getRangeText(range);
  return rects.length && text ? { rects, text } : null;
}

// A range's text with a space where it crosses to a new line. The PDF's text
// layer puts each line in its own spans with no space between them, so
// range.toString() glues the last word of a line to the first of the next.
// A line ending in a hyphen is joined as it is.
function getRangeText(range) {
  const rootNode = range.commonAncestorContainer;
  const walker = document.createTreeWalker(rootNode.nodeType === Node.TEXT_NODE ? rootNode.parentNode : rootNode, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  let text = "";
  let lastRect = null;
  let lineBreak = false;
  for (let node = walker.currentNode; node; node = walker.nextNode()) {
    if (!range.intersectsNode(node)) continue;
    if (node.nodeType === Node.ELEMENT_NODE) {
      if (node.tagName === "BR") lineBreak = true;
      continue;
    }
    const start = node === range.startContainer ? range.startOffset : 0;
    const end = node === range.endContainer ? range.endOffset : node.length;
    const piece = node.data.slice(start, end);
    if (!piece) continue;
    const part = document.createRange();
    part.setStart(node, start);
    part.setEnd(node, end);
    const rect = part.getBoundingClientRect();
    // A new line: past a <br>, or the piece sits on another line than the
    // last one (below it, or at the top of the next column).
    const newLine = lineBreak || (lastRect && rect.height && Math.abs(rect.top - lastRect.top) > Math.min(rect.height, lastRect.height) * 0.6);
    if (newLine && text && !/\s$/.test(text) && !/^\s/.test(piece) && !/-$/.test(text)) text += " ";
    text += piece;
    if (rect.height) lastRect = rect;
    lineBreak = false;
  }
  return (text || range.toString()).replace(/\s+/g, " ").trim();
}

// A highlight in one of the four colors, or (style "underline") a red underline.
async function annotateSelection({ color = state.color, style = "fill" } = {}) {
  const selected = getSelectionRects();
  if (!selected) return;
  if (style === "fill") {
    state.color = color;
    saveHighlightDefaults();
  }
  window.getSelection()?.removeAllRanges();
  hidePopovers();
  await addAnnotation({ kind: "text", page: selected.rects[0].page, rects: selected.rects, text: selected.text, textSpaced: true, color, style });
}

// ---------------------------------------------------------------- selection toolbar

// Below (x, y); when there is no room below, above `aboveY` instead.
function placePopover(popover, x, y, aboveY = null) {
  popover.hidden = false;
  const width = popover.offsetWidth;
  const height = popover.offsetHeight;
  const left = Math.max(8, Math.min(x - width / 2, window.innerWidth - width - 8));
  const flipped = aboveY === null ? y - height - 28 : aboveY - height - 8;
  const top = y + height + 12 > window.innerHeight ? flipped : y + (aboveY === null ? 10 : 6);
  popover.style.left = `${Math.round(left)}px`;
  popover.style.top = `${Math.round(Math.max(48, top))}px`;
}

function hidePopovers() {
  elements.selectionToolbar.hidden = true;
  elements.annotationMenu.hidden = true;
}

function createTextButton(label, onClick, className = "") {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `reader-button reader-text-button ${className}`.trim();
  button.textContent = label;
  button.addEventListener("click", onClick);
  return button;
}

// A small icon button (Lucide icons in src/assets/icons).
function createIconButton(icon, label, onClick, className = "") {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `reader-button reader-icon-button ${className}`.trim();
  button.setAttribute("aria-label", label);
  const mask = document.createElement("span");
  mask.className = "reader-icon";
  mask.setAttribute("aria-hidden", "true");
  mask.style.setProperty("--icon", `url("${chrome.runtime.getURL(`src/assets/icons/${icon}.svg`)}")`);
  button.append(mask);
  button.addEventListener("click", onClick);
  return button;
}

function createSeparator() {
  const separator = document.createElement("span");
  separator.className = "reader-separator";
  return separator;
}

function showSelectionToolbar(x, y) {
  const text = window.getSelection()?.toString().trim() || "";
  elements.selectionToolbar.replaceChildren(
    ...createColorChoices("", (picked) => annotateSelection({ color: picked }), {
      onLine: () => annotateSelection({ color: "purple", style: "line" })
    }),
    createSeparator(),
    createUnderlineButton(() => annotateSelection({ style: "underline" })),
    createSeparator(),
    createIconButton("bot", "Ask AI", () => {
      sendSelection(text, { openPanel: true });
      hidePopovers();
    }),
    createIconButton("copy", "Copy", () => {
      navigator.clipboard.writeText(text).catch(() => {});
      hidePopovers();
    })
  );
  placePopover(elements.selectionToolbar, x, y);
}

function sendSelection(text, { openPanel = false } = {}) {
  if (!text) return;
  chrome.runtime.sendMessage({
    type: MessageType.PDF_SELECTION_CHANGED,
    text,
    sourceUrl: sourceUrl || location.href,
    captureMethod: "reader",
    openPanel
  }).catch(() => {});
}

// The side panel's composer quotes the current selection, as on any PDF tab.
let selectionTimer = 0;
document.addEventListener("selectionchange", () => {
  window.clearTimeout(selectionTimer);
  selectionTimer = window.setTimeout(() => {
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed && elements.viewer.contains(selection.anchorNode)) {
      sendSelection(selection.toString().trim());
    }
  }, 200);
});

// ---------------------------------------------------------------- pointer handling

function getPagePoint(event) {
  const pageDiv = event.target.closest?.(".page");
  if (!pageDiv) return null;
  const pageNumber = Number(pageDiv.dataset.pageNumber);
  const parts = getPageParts(pageNumber);
  if (!parts) return null;
  const bounds = pageDiv.getBoundingClientRect();
  const x = event.clientX - bounds.left - pageDiv.clientLeft;
  const y = event.clientY - bounds.top - pageDiv.clientTop;
  const scaleX = parts.viewport.width / pageDiv.clientWidth;
  const scaleY = parts.viewport.height / pageDiv.clientHeight;
  const [pdfX, pdfY] = parts.viewport.convertToPdfPoint(x * scaleX, y * scaleY);
  return { pageDiv, pageNumber, x, y, pdfX, pdfY, viewport: parts.viewport, scaleX, scaleY };
}

function findAnnotationAt(point) {
  // The smallest hit wins, so a highlight inside an area selection stays reachable.
  let best = null;
  for (const annotation of state.annotations) {
    for (const rect of annotation.rects) {
      if ((rect.page || annotation.page) !== point.pageNumber || !containsPoint(rect, point.pdfX, point.pdfY, 2)) continue;
      const area = (rect.x2 - rect.x1) * (rect.y2 - rect.y1);
      if (!best || area < best.area) best = { annotation, area };
    }
  }
  return best?.annotation || null;
}

let areaDrag = null;

elements.viewer.addEventListener("mousedown", (event) => {
  if (state.inking) return;
  if (event.button !== 0 || (!state.areaMode && !event.altKey)) return;
  const point = getPagePoint(event);
  if (!point) return;
  event.preventDefault();
  hidePopovers();
  const draft = document.createElement("div");
  draft.className = "pt-area-draft";
  point.pageDiv.append(draft);
  areaDrag = { start: point, draft };
});

window.addEventListener("mousemove", (event) => {
  if (!areaDrag) return;
  const { start, draft } = areaDrag;
  const bounds = start.pageDiv.getBoundingClientRect();
  const x = Math.max(0, Math.min(event.clientX - bounds.left - start.pageDiv.clientLeft, start.pageDiv.clientWidth));
  const y = Math.max(0, Math.min(event.clientY - bounds.top - start.pageDiv.clientTop, start.pageDiv.clientHeight));
  areaDrag.end = { x, y };
  Object.assign(draft.style, {
    left: `${Math.min(start.x, x)}px`,
    top: `${Math.min(start.y, y)}px`,
    width: `${Math.abs(x - start.x)}px`,
    height: `${Math.abs(y - start.y)}px`
  });
});

window.addEventListener("mouseup", async (event) => {
  if (areaDrag) {
    const { start, draft, end } = areaDrag;
    areaDrag = null;
    draft.remove();
    if (end && Math.abs(end.x - start.x) > 8 && Math.abs(end.y - start.y) > 8) {
      const [x1, y1] = start.viewport.convertToPdfPoint(start.x * start.scaleX, start.y * start.scaleY);
      const [x2, y2] = start.viewport.convertToPdfPoint(end.x * start.scaleX, end.y * start.scaleY);
      // An area starts gray; its menu changes the color.
      await addAnnotation({ kind: "area", color: "gray", page: start.pageNumber, rects: [{ page: start.pageNumber, x1, y1, x2, y2 }], text: "" });
      if (state.areaMode) setAreaMode(false);
    }
    return;
  }
  if (event.target.closest?.(".reader-popover, .reader-cite-popover, .reader-toolbar, .reader-find, .reader-outline, .pt-ink-bar")) return;
  if (state.inking) return;
  // Let the selection settle before reading it.
  window.setTimeout(() => {
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed && elements.viewer.contains(selection.anchorNode)) {
      elements.annotationMenu.hidden = true;
      showSelectionToolbar(event.clientX, event.clientY);
      return;
    }
    elements.selectionToolbar.hidden = true;
    const point = getPagePoint(event);
    const annotation = point ? findAnnotationAt(point) : null;
    if (annotation) {
      focusAnnotation(annotation.id, { notify: true, appear: true });
      showAnnotationMenu(annotation, event.clientX, event.clientY);
    } else {
      elements.annotationMenu.hidden = true;
      if (state.focusedAnnotationId) focusAnnotation("");
    }
  }, 0);
});

function setAreaMode(active) {
  if (active && state.inking) setInking(false);
  state.areaMode = active;
  document.body.classList.toggle("area-mode", active);
  $("areaToggle").setAttribute("aria-pressed", String(active));
}

$("areaToggle").addEventListener("click", () => setAreaMode(!state.areaMode));

// ---------------------------------------------------------------- card mode

function renderCardMode() {
  document.querySelectorAll("#cardMode [data-mode]").forEach((button) => {
    button.setAttribute("aria-checked", String(button.dataset.mode === state.cardMode));
  });
}

$("cardMode").addEventListener("click", (event) => {
  const mode = event.target.closest?.("[data-mode]")?.dataset.mode;
  if (!mode || mode === state.cardMode) return;
  state.cardMode = mode;
  renderCardMode();
  chrome.storage.local.set({ [CARD_MODE_KEY]: mode }).catch(() => {});
});

chrome.storage.local.get(CARD_MODE_KEY).then((stored) => {
  state.cardMode = stored?.[CARD_MODE_KEY] === "annotate" ? "annotate" : "auto";
  renderCardMode();
}).catch(() => {});

// Another Reader tab changed the mode.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes[CARD_MODE_KEY]) return;
  state.cardMode = changes[CARD_MODE_KEY].newValue === "annotate" ? "annotate" : "auto";
  renderCardMode();
});

// Any highlight, underline or area can be pressed and dragged into the mind
// map in the side panel; dropping it there places its card.
elements.viewer.addEventListener("dragstart", (event) => {
  const rect = event.target.closest?.(".pt-rect");
  if (!rect) return;
  const annotation = state.annotations.find((item) => item.id === rect.dataset.annotationId);
  if (!annotation) return;
  hidePopovers();
  event.dataTransfer.effectAllowed = "copyMove";
  event.dataTransfer.setData(ANNOTATION_DRAG_TYPE, JSON.stringify({ documentKey, annotationId: annotation.id }));
  event.dataTransfer.setData("text/plain", annotation.text || "Area selection");
});

// ---------------------------------------------------------------- annotation menu

function focusAnnotation(annotationId, { notify = false, appear = false } = {}) {
  state.focusedAnnotationId = annotationId;
  state.bracketAppearId = appear ? annotationId : "";
  drawAllAnnotations();
  if (notify && annotationId) {
    chrome.runtime.sendMessage({ type: MessageType.READER_ANNOTATION_FOCUSED, documentKey, annotationId }).catch(() => {});
  }
}

// Where an annotation is on screen: the union of its drawn rectangles.
function getAnnotationClientBounds(annotationId) {
  const rects = [...elements.viewer.querySelectorAll(`.pt-rect[data-annotation-id="${CSS.escape(annotationId)}"]`)]
    .map((element) => element.getBoundingClientRect());
  if (!rects.length) return null;
  return {
    left: Math.min(...rects.map((rect) => rect.left)),
    top: Math.min(...rects.map((rect) => rect.top)),
    right: Math.max(...rects.map((rect) => rect.right)),
    bottom: Math.max(...rects.map((rect) => rect.bottom))
  };
}

// The menu of an annotation sits centered below the whole of it, not under the pointer.
async function showAnnotationMenu(annotation, x, y) {
  const [nodes, inLibrary] = await Promise.all([listMindMapNodes(documentKey), isInLibrary()]);
  const hasCard = nodes.some((node) => node.annotationId === annotation.id);
  const change = async (changes) => {
    await recordUndo();
    const next = await updateAnnotation(annotation.id, changes);
    await reloadAnnotations();
    notifyNotesChanged();
    if (next) showAnnotationMenu(next, x, y);
  };
  // A highlight or an area can change color; text can also switch between
  // highlight and underline.
  const isUnderline = annotation.style === "underline";
  const isLine = annotation.style === "line";
  const items = createColorChoices(isUnderline || isLine ? "" : annotation.color, (picked) => change({ color: picked, style: "fill" }), {
    onLine: annotation.kind === "text" ? () => change({ color: "purple", style: "line" }) : null,
    lineChecked: isLine
  });
  if (annotation.kind === "text") {
    items.push(createSeparator(), createUnderlineButton(() => change({ style: "underline" }), { checked: isUnderline }));
  }
  // Highlights and underlines take a comment, shown as a sticky in the margin.
  if (annotation.kind === "text") {
    items.push(createSeparator(), createIconButton("message-square-text", annotation.note ? "Edit comment" : "Comment", () => {
      startCommentEditing(annotation.id);
    }));
  }
  if (annotation.text) {
    items.push(createIconButton("bot", "Ask AI", () => {
      sendSelection(annotation.text, { openPanel: true });
      hidePopovers();
    }));
  }
  // A highlight goes into the mind map by dragging it there, or with this
  // button (under the card selected in the map).
  if (inLibrary) {
    if (!hasCard) {
      items.push(createSeparator(), createTextButton("Add to mind map", async () => {
        hidePopovers();
        chrome.runtime.sendMessage({
          type: MessageType.READER_ANNOTATION_FOCUSED,
          documentKey,
          annotationId: annotation.id,
          addCard: true
        }).catch(() => {});
      }));
    }
  }
  items.push(createSeparator(), createIconButton("trash", "Delete", () => removeAnnotation(annotation, { hasCard }), "danger"));
  elements.annotationMenu.replaceChildren(...items);
  const bounds = getAnnotationClientBounds(annotation.id);
  if (bounds) placePopover(elements.annotationMenu, (bounds.left + bounds.right) / 2, bounds.bottom, bounds.top);
  else placePopover(elements.annotationMenu, x, y);
}

// Deletes a highlight, underline or area (with its comment), from its menu
// or with Backspace/Delete. Its mind map cards go too, after asking.
async function removeAnnotation(annotation, { hasCard } = {}) {
  if (hasCard === undefined) {
    const nodes = await listMindMapNodes(documentKey).catch(() => []);
    hasCard = nodes.some((node) => node.annotationId === annotation.id);
  }
  if (hasCard && !window.confirm("Delete this highlight? Its card, and the cards under it, are deleted too.")) return;
  hidePopovers();
  await recordUndo();
  if (state.focusedAnnotationId === annotation.id) state.focusedAnnotationId = "";
  if (state.commentEditingId === annotation.id) state.commentEditingId = "";
  await deleteAnnotation(documentKey, annotation.id);
  await syncMindMapPdf(documentKey).catch(() => {});
  await reloadAnnotations();
  notifyNotesChanged();
}

// ---------------------------------------------------------------- undo
//
// ⌘Z (Ctrl+Z) undoes the Reader's own changes: a new highlight or area, a
// deletion, a color or style change, a comment, a moved range. Each change
// first keeps the paper's notes as they were. A change from the mind map or
// another window starts the history over, so an undo never takes it back.

const UNDO_LIMIT = 50;
const undoStack = [];

async function recordUndo() {
  const snapshot = await getReaderNotes(documentKey).catch(() => null);
  if (!snapshot) return;
  undoStack.push({ nodes: snapshot.nodes || [], annotations: snapshot.annotations || [] });
  if (undoStack.length > UNDO_LIMIT) undoStack.shift();
}

async function undoReaderChange() {
  const snapshot = undoStack.pop();
  if (!snapshot) return false;
  hidePopovers();
  state.commentEditingId = "";
  await restoreReaderNotes(documentKey, snapshot);
  await syncMindMapPdf(documentKey).catch(() => {});
  await reloadAnnotations();
  await ensureAreaImages();
  notifyNotesChanged();
  return true;
}

function isTypingTarget(target) {
  return Boolean(target?.closest?.("input, textarea, select, [contenteditable=''], [contenteditable='true'], [contenteditable='plaintext-only']"));
}

// ---------------------------------------------------------------- pen
//
// The pen in the toolbar writes anywhere on the pages while it is on. Each
// page's strokes are kept in PDF coordinates on one "ink" annotation, so they
// sync, and an area card in the mind map shows (and takes) the strokes in the
// part of the page it cut out.

const inkWriting = new Map();   // page number -> detach()
const inkHistory = [];          // [{ page, strokes }] to undo, latest last

function drawPageInk(pageNumber, parts = getPageParts(pageNumber)) {
  if (!parts) return;
  inkWriting.get(pageNumber)?.();
  inkWriting.delete(pageNumber);
  const base = parts.viewport.clone({ scale: 1 });
  const svg = createInkSurface({
    viewBox: [0, 0, base.width, base.height],
    transform: `matrix(${base.transform.join(" ")})`,
    strokes: getPageInkStrokes(state.annotations, pageNumber),
    className: "pt-ink-layer pt-page-ink"
  });
  parts.div.querySelector(":scope > .pt-page-ink")?.remove();
  parts.div.append(svg);
  if (!state.inking) return;
  inkWriting.set(pageNumber, attachInkWriting(svg, {
    getStrokes: () => getPageInkStrokes(state.annotations, pageNumber),
    getTool: () => state.ink.tool,
    getInk: () => state.ink.ink,
    getWidth: () => state.ink.width,
    onChange: (strokes) => {
      inkHistory.push({ page: pageNumber, strokes: getPageInkStrokes(state.annotations, pageNumber) });
      if (inkHistory.length > 200) inkHistory.shift();
      void savePageStrokes(pageNumber, strokes);
    }
  }));
}

async function savePageStrokes(pageNumber, strokes) {
  const changes = pageInkChanges(state.annotations, { documentKey, page: pageNumber, strokes });
  // Shown at once; the stored copy follows.
  const replaced = new Set([...changes.deleteAnnotationIds, ...changes.putAnnotations.map((item) => item.id)]);
  state.annotations = [...state.annotations.filter((item) => !replaced.has(item.id)), ...changes.putAnnotations];
  drawPageInk(pageNumber);
  await writeReaderNotes(changes);
  await reloadAnnotations();
  notifyNotesChanged();
}

function undoInk() {
  const last = inkHistory.pop();
  if (last) void savePageStrokes(last.page, last.strokes);
}

const inkTools = createInkBar({
  state: state.ink,
  iconBase: "../assets/icons/",
  done: false,
  className: "pt-ink-tools",
  onAction: (action) => { if (action === "undo") undoInk(); }
});
$("inkTools").append(inkTools);

function setInking(active) {
  state.inking = active;
  if (active) {
    hidePopovers();
    if (state.areaMode) setAreaMode(false);
    window.getSelection()?.removeAllRanges();
  }
  document.body.classList.toggle("inking", active);
  $("penToggle").setAttribute("aria-pressed", String(active));
  $("inkTools").hidden = !active;
  drawAllAnnotations();
}

$("penToggle").addEventListener("click", () => setInking(!state.inking));

// ---------------------------------------------------------------- two pages

const SPREAD_KEY = "readerSpreadV1";

function setSpread(active, { save = true } = {}) {
  state.spread = active;
  pdfViewer.spreadMode = active ? SpreadMode.ODD : SpreadMode.NONE;
  $("spreadToggle").setAttribute("aria-pressed", String(active));
  if (save) chrome.storage.local.set({ [SPREAD_KEY]: active }).catch(() => {});
}

$("spreadToggle").addEventListener("click", () => setSpread(!state.spread));

// ---------------------------------------------------------------- area images

// The area's pixels, drawn from the PDF and cached for the mind map (which
// draws the highlights and pen strokes over them itself).
async function renderAreaImage(annotation) {
  const image = await renderAreaFromPdf(state.pdf, annotation);
  if (image) await putAnnotationImage(image);
}

// Areas synced from another device, resized elsewhere, or cached before areas
// were kept as places get their pixels drawn again.
async function ensureAreaImages() {
  const areas = state.annotations.filter((annotation) => annotation.kind === "area");
  if (!areas.length || !state.pdf) return;
  const existing = await getAnnotationImages(areas.map((annotation) => annotation.id));
  let rendered = false;
  for (const annotation of areas) {
    if (isAreaImageCurrent(existing.get(annotation.id), annotation)) continue;
    await renderAreaImage(annotation).catch(() => {});
    rendered = true;
  }
  if (rendered) notifyNotesChanged();
}

// ---------------------------------------------------------------- messages

function jumpToAnnotation(annotationId) {
  const annotation = state.annotations.find((item) => item.id === annotationId);
  if (!annotation) return false;
  const first = [...annotation.rects].sort((left, right) => ((left.page || annotation.page) - (right.page || annotation.page)) || (right.y2 - left.y2))[0];
  const pageNumber = first.page || annotation.page;
  pdfViewer.scrollPageIntoView({
    pageNumber,
    destArray: [null, { name: "XYZ" }, Math.max(0, first.x1 - 40), first.y2 + 60, null],
    ignoreDestinationZoom: true
  });
  // Brackets appear around it; pages still rendering draw them when ready.
  focusAnnotation(annotationId, { appear: true });
  return true;
}

chrome.runtime.onMessage.addListener((message) => {
  if (message?.documentKey !== documentKey) return;
  if (message.type === MessageType.READER_NOTES_CHANGED && message.source !== "reader") {
    undoStack.length = 0;
    loadColorLabels();
    reloadAnnotations().then(ensureAreaImages);
  } else if (message.type === MessageType.READER_JUMP_TO_ANNOTATION) {
    if (!jumpToAnnotation(message.annotationId)) {
      reloadAnnotations().then(() => jumpToAnnotation(message.annotationId));
    }
  }
});

// Sync brought in annotations made on another device.
chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === "GOOGLE_SYNC_APPLIED") reloadAnnotations().then(ensureAreaImages);
});

// ---------------------------------------------------------------- misc

function openInBrowser() {
  chrome.runtime.sendMessage({ type: MessageType.READER_OPEN_NATIVE, url: sourceUrl }).catch(() => {
    location.href = sourceUrl;
  });
}
$("openNative").addEventListener("click", openInBrowser);
// The side panel moves to a window of its own (e.g. on a second screen) and keeps following this tab.
// Side panel / new window / switch windows.
attachSplitScreenButtons({
  sidePanel: $("dockSidePanel"),
  newWindow: $("popOutSidePanel"),
  switchWindows: $("switchSplitWindows")
}, {
  onError: (error) => console.error("[Paper Toaster] Split screen failed", error)
});

// ---------------------------------------------------------------- split-screen layout

// When the side panel moves to its own window, the Reader left behind becomes a
// reading view sized for its new shape: no contents pane, then
// - a landscape PDF pane: two pages side by side at 110%, centered;
// - a portrait PDF pane: one page at 120%, centered.
// "Switch" only moves the windows; the layout and zoom stay as they are.
const SPLIT_LAYOUT_SPREAD_SCALE = 1.1;
const SPLIT_LAYOUT_SINGLE_SCALE = 1.2;
let pendingSplitLayout = false;

function applySplitLayout() {
  if (!state.pdf || !pdfViewer.pagesCount) {
    pendingSplitLayout = true;
    return;
  }
  pendingSplitLayout = false;
  const page = pdfViewer.currentPageNumber;
  setOutlineOpen(false);
  const container = elements.container;
  const width = container.clientWidth || window.innerWidth;
  const height = container.clientHeight || window.innerHeight;
  const landscape = width > height;
  // Only for this view; the two-page button's saved choice stays as it was.
  setSpread(landscape, { save: false });
  pdfViewer.currentScale = landscape ? SPLIT_LAYOUT_SPREAD_SCALE : SPLIT_LAYOUT_SINGLE_SCALE;
  pdfViewer.currentPageNumber = page;
  requestAnimationFrame(() => {
    container.scrollLeft = Math.max(0, (container.scrollWidth - container.clientWidth) / 2);
  });
}

// The window is being resized at the same moment, so let its size settle first.
function scheduleSplitLayout() {
  let lastWidth = -1;
  let checks = 0;
  const settle = () => {
    const width = window.innerWidth;
    if (width === lastWidth || checks >= 10) {
      applySplitLayout();
      return;
    }
    lastWidth = width;
    checks += 1;
    window.setTimeout(settle, 120);
  };
  settle();
}

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === MessageType.READER_APPLY_SPLIT_LAYOUT) {
    // Only sent when the panel splits off; Switch leaves the layout alone.
    if (message.mode !== "switched") scheduleSplitLayout();
  }
});

async function isSplitScreenActive() {
  const response = await chrome.runtime.sendMessage({ type: MessageType.GET_SPLIT_SCREEN_STATE }).catch(() => null);
  return Boolean(response?.active);
}

// While split, a window that turns from wide to tall (or back) gets the matching layout.
let splitResizeTimer = 0;
let lastLandscape = null;
window.addEventListener("resize", () => {
  window.clearTimeout(splitResizeTimer);
  splitResizeTimer = window.setTimeout(async () => {
    const container = elements.container;
    const landscape = (container.clientWidth || window.innerWidth) > (container.clientHeight || window.innerHeight);
    const flipped = lastLandscape !== null && landscape !== lastLandscape;
    lastLandscape = landscape;
    if (flipped && state.pdf && await isSplitScreenActive()) applySplitLayout();
  }, 300);
});

eventBus.on("pagesloaded", () => {
  if (pendingSplitLayout) applySplitLayout();
});

function getDownloadName() {
  const base = (state.title || "paper").replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120) || "paper";
  return /\.pdf$/i.test(base) ? base : `${base}.pdf`;
}

$("downloadPdf").addEventListener("click", () => {
  if (!state.pdfBlob) return;
  const url = URL.createObjectURL(state.pdfBlob);
  const link = document.createElement("a");
  link.href = url;
  link.download = getDownloadName();
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
});

// Printing hands the original file to the browser's own PDF printing, in a
// hidden frame, so the printout is the PDF itself (without highlights).
let printFrame = null;
$("printPdf").addEventListener("click", () => {
  if (!state.pdfBlob) return;
  printFrame?.remove();
  printFrame = document.createElement("iframe");
  printFrame.className = "reader-print-frame";
  printFrame.src = URL.createObjectURL(state.pdfBlob);
  printFrame.addEventListener("load", () => {
    // The PDF plugin needs a moment after the frame's load event.
    setTimeout(() => {
      try {
        printFrame.contentWindow.focus();
        printFrame.contentWindow.print();
      } catch (error) {
        console.debug("[Paper Toaster] Could not print from the frame", error);
        window.open(printFrame.src, "_blank");
      }
    }, 400);
  });
  document.body.append(printFrame);
});
$("statusOpenNative").addEventListener("click", openInBrowser);

document.addEventListener("keydown", (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
    event.preventDefault();
    setFindOpen(true);
    return;
  }
  if (event.key === "Escape") {
    hidePopovers();
    if (state.areaMode) setAreaMode(false);
    if (state.inking) setInking(false);
  }
  // Backspace or Delete removes the selected highlight, underline, area or
  // comment, wherever the pointer is, unless text is being typed.
  if ((event.key === "Backspace" || event.key === "Delete") && !event.metaKey && !event.ctrlKey && !event.altKey
      && !event.isComposing && !isTypingTarget(event.target) && !isTypingTarget(document.activeElement)) {
    const annotation = state.annotations.find((item) => item.id === state.focusedAnnotationId);
    if (annotation && annotation.kind !== "ink") {
      event.preventDefault();
      removeAnnotation(annotation);
      return;
    }
  }
  if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "z") {
    if (state.inking) {
      event.preventDefault();
      undoInk();
    } else if (!isTypingTarget(event.target) && !isTypingTarget(document.activeElement)) {
      event.preventDefault();
      undoReaderChange();
    }
  }
});

start();
