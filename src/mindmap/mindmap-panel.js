// The mind map of one paper, shown in the side panel. Cards come from
// highlights and area selections made in the Reader (plus cards typed by
// hand); they form a tree that grows to the right of the paper's title, and a
// double-click on a card jumps the Reader back to where the card came from.
// Cards can also float free on the canvas (orphans): double-click a blank spot
// to make one, drag a card out of the tree to free it, drop it on a card to
// put it back. A small switch flips to a Kanban of every annotation in the
// paper, one column per highlight color.

import { MessageType } from "../shared/messages.js";
import { TO_READ_PUSHED_KEY, getReferenceLink } from "../sync/to-read-export.js";
import { TO_READ_REFERENCES_KEY, listCheckedReferences } from "../storage/to-read-references.js";
import { attachInkWriting, createInkBar, createInkSurface, decodePoints, encodePoints, normalizeStrokes, paintStrokes, strokeHit } from "../ink/ink.js";
import {
  ANNOTATION_DRAG_TYPE,
  MIND_MAP_SELECTION_KEY,
  FLOATING_KEY,
  HIGHLIGHT_COLORS,
  getColorLabel,
  collectDeletion,
  createFloatingNode,
  createNodeAt,
  floatNode,
  getChildren,
  getNodePosition,
  getNodeText,
  getSubtreeIds,
  groupChildren,
  isFloating,
  moveNode
} from "./mindmap-model.js";
import { layoutMindMap, layoutTwoSidedMindMap } from "./mindmap-layout.js";
import { attachShortNoteEditor } from "../dashboard/short-note-editor.js";
import { getLibraryPaperShortNote, getLibraryPaperVideoUrl, setLibraryPaperShortNote } from "../storage/library-store.js";
import { createVideoEmbed } from "../shared/video-embed.js";
import { buildOutlineCards, buildSectionCards, buildSubheadingCards, withAncestors } from "./section-map.js";
import { getAreaHighlights, isAreaImageCurrent } from "../pdf/render-area.js";
import {
  getAnnotationImages,
  getPageInkStrokes,
  getReaderNotes,
  pageInkChanges,
  restoreReaderNotes,
  saveMindMap,
  syncMindMapPdf,
  writeReaderNotes
} from "../storage/reader-notes-store.js";

const ROOT_ID = "";
const VIEW_KEY = "mindMapViewV2";
// The order of the Kanban's columns, as the person dragged them.
const KANBAN_ORDER_KEY = "mindMapKanbanOrderV1";
// What Kanban cards show besides the quote: their map card's title, their comment.
const KANBAN_DISPLAY_KEY = "mindMapKanbanDisplayV1";
// Kanban columns: the four highlight colors, then red underlines.
// The heading colors (purple, lavender) have no column; the last column
// lists the references from this paper ticked for the to-read folder.
const KANBAN_COLUMNS = [
  ...HIGHLIGHT_COLORS.filter((color) => color !== "purple" && color !== "lavender")
    .map((color) => ({ id: color, label: color[0].toUpperCase() + color.slice(1) })),
  { id: "underline", label: "Underline" },
  { id: "toread", label: "To-read refs" }
];
const MAX_HISTORY = 60;
const MIN_ZOOM = 0.3;
const MAX_ZOOM = 2;
const DRAG_THRESHOLD = 5;
// Room between a group's frame and the cards inside it.
const FRAME_PADDING = 8;

// `onAskAboutCards(items)`: several cards were sent to the AI chat as quotes
// ([{ id, text }]), by selecting them and pressing Return.
export function createMindMapPanel({ root, onRequestShow, onError, onAskAboutCards }) {
  const state = {
    documentKey: "",
    // Where the paper's title sits on the map (see renderMap).
    rootAnchorY: null,
    title: "",
    inLibrary: false,
    visible: false,
    view: "map",
    nodes: [],
    annotations: new Map(),
    images: new Map(),
    rootTitle: "",
    kanbanOrder: KANBAN_COLUMNS.map((column) => column.id),
    kanbanDisplay: { titles: true, comments: true },
    // Underlines the to-read agent has already sent (from the Drive folder).
    pushed: new Set(),
    // A note node at the top of each Kanban column, kept with the paper's map.
    columnNotes: {},
    // References ticked for the to-read folder (all papers; filtered per paper).
    toReadRefs: [],
    // This paper's own names for the highlight colors (see getColorLabel).
    colorLabels: {},
    // The kanban column whose name is being edited.
    columnNameEditingId: "",
    // The column whose note is being written.
    noteEditingId: "",
    selected: new Set(),
    // The link (by its child card's id) selected for disconnecting.
    selectedLinkId: "",
    // The card whose title is being written.
    titleEditingId: "",
    // The paper's short note (the same one the Library shows), drawn inside
    // the title card under the title.
    shortNote: "",
    shortNoteEditing: false,
    // The card whose highlight's comment is being written.
    commentEditingId: "",
    // The area card being drawn on with the pen, and the pen's ink and tool.
    inkNodeId: "",
    ink: { ink: "black", width: "thin", tool: "pen" },
    // Strokes drawn on the map canvas (kept with the paper's map), and the
    // ones selected.
    mapInk: [],
    selectedStrokes: new Set(),
    // Inline editing: what is typed so far, and where the caret goes first.
    editDraft: null,
    editCaret: "end",
    primary: ROOT_ID,
    editingId: null,
    pan: { x: 24, y: 0 },
    zoom: 1,
    centered: false,
    undo: [],
    redo: []
  };

  // ------------------------------------------------------------ skeleton

  root.classList.add("mindmap-panel");
  // The map handles its own keys (Return sends selected cards to the AI).
  root.dataset.keyboardScope = "mindmap";
  root.innerHTML = "";
  // Map / Kanban: a small switch floating on the canvas, not a toolbar.
  const viewSwitch = el("div", "mindmap-switch");
  viewSwitch.setAttribute("role", "tablist");
  const mapTab = switchButton("Map", "map");
  const kanbanTab = switchButton("Kanban", "kanban");
  viewSwitch.append(mapTab, kanbanTab);

  const canvas = el("div", "mindmap-canvas");
  canvas.tabIndex = 0;
  const stage = el("div", "mindmap-stage");
  const links = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  links.classList.add("mindmap-links");
  const cards = el("div", "mindmap-cards");
  // Pen strokes drawn on the map itself, over the cards. The layer is far
  // larger than any map; its strokes are kept relative to the paper's title,
  // so they stay beside the cards they were drawn next to.
  const MAP_INK_REACH = 20000;
  const mapInkLayer = createInkSurface({
    viewBox: [-MAP_INK_REACH, -MAP_INK_REACH, MAP_INK_REACH * 2, MAP_INK_REACH * 2],
    className: "pt-ink-layer mindmap-ink-layer"
  });
  stage.append(links, cards, mapInkLayer);
  canvas.append(stage);

  const kanban = el("div", "mindmap-kanban");
  // Display options for the Kanban, behind an icon at its top right.
  const kanbanOptionsButton = el("button", "mindmap-kanban-options-button");
  kanbanOptionsButton.type = "button";
  kanbanOptionsButton.setAttribute("aria-label", "Display options");
  kanbanOptionsButton.setAttribute("aria-haspopup", "menu");
  const kanbanOptionsMenu = el("div", "mindmap-context-menu mindmap-kanban-options");
  kanbanOptionsMenu.hidden = true;
  kanbanOptionsMenu.setAttribute("role", "menu");
  // Map the sections: puts the paper's main sections and subsections in the map.
  const sectionsButton = el("button", "mindmap-sections-button glass-button");
  sectionsButton.type = "button";
  sectionsButton.setAttribute("aria-label", "Map the sections");
  sectionsButton.addEventListener("click", () => mapSections());
  // Right-click: every heading in the paper, to add one by one or all at once.
  sectionsButton.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    openHeadingPicker();
  });
  const headingPicker = el("div", "mindmap-context-menu mindmap-heading-picker");
  headingPicker.hidden = true;
  headingPicker.setAttribute("role", "menu");
  // The pen: draws on the map canvas, like the Reader's pen on a page.
  const penButton = el("button", "mindmap-pen-button glass-button");
  penButton.type = "button";
  penButton.setAttribute("aria-label", "Draw on the map");
  penButton.setAttribute("aria-pressed", "false");
  penButton.addEventListener("click", () => (canvasPen ? stopCanvasPen() : startCanvasPen()));
  // The map's own buttons, in a row at the canvas's bottom left (styled
  // like the chat's bot button at the bottom right).
  const canvasTools = el("div", "mindmap-canvas-tools");
  canvasTools.append(sectionsButton, penButton);
  const sectionsNotice = el("div", "mindmap-sections-notice");
  sectionsNotice.hidden = true;
  sectionsNotice.setAttribute("role", "status");
  const empty = el("div", "mindmap-empty");
  const dropMark = el("div", "mindmap-drop-mark");
  dropMark.hidden = true;
  root.append(canvas, kanban, viewSwitch, kanbanOptionsButton, kanbanOptionsMenu, canvasTools, headingPicker, sectionsNotice, empty, dropMark);

  function renderKanbanOptions() {
    const options = [
      { key: "titles", label: "Show card titles" },
      { key: "comments", label: "Show comments" }
    ];
    kanbanOptionsMenu.replaceChildren(...options.map((option) => {
      const item = el("button", "mindmap-context-item mindmap-check-item");
      item.type = "button";
      item.setAttribute("role", "menuitemcheckbox");
      item.setAttribute("aria-checked", String(state.kanbanDisplay[option.key]));
      const box = el("span", "mindmap-check-box");
      box.setAttribute("aria-hidden", "true");
      const label = el("span");
      label.textContent = option.label;
      item.append(box, label);
      item.addEventListener("click", () => {
        state.kanbanDisplay = { ...state.kanbanDisplay, [option.key]: !state.kanbanDisplay[option.key] };
        chrome.storage.local.set({ [KANBAN_DISPLAY_KEY]: state.kanbanDisplay }).catch(() => {});
        renderKanbanOptions();
        render();
      });
      return item;
    }));
  }

  kanbanOptionsButton.addEventListener("click", () => {
    const open = kanbanOptionsMenu.hidden;
    if (open) renderKanbanOptions();
    kanbanOptionsMenu.hidden = !open;
    kanbanOptionsButton.classList.toggle("active", open);
  });
  document.addEventListener("pointerdown", (event) => {
    if (kanbanOptionsMenu.hidden || kanbanOptionsMenu.contains(event.target) || kanbanOptionsButton.contains(event.target)) return;
    kanbanOptionsMenu.hidden = true;
    kanbanOptionsButton.classList.remove("active");
  }, true);

  function switchButton(label, view) {
    const button = el("button", "mindmap-switch-option");
    button.type = "button";
    button.textContent = label;
    button.setAttribute("role", "tab");
    button.addEventListener("click", () => setView(view));
    return button;
  }

  function el(tag, className) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    return element;
  }

  // ------------------------------------------------------------ data

  const snapshot = () => ({
    // The pen strokes on the map are undone with the cards.
    mapInk: state.mapInk.map((stroke) => ({ ...stroke })),
    nodes: state.nodes.map((node) => ({ ...node })),
    annotations: [...state.annotations.values()].map((annotation) => ({ ...annotation, rects: annotation.rects.map((rect) => ({ ...rect })) }))
  });

  async function load({ keepHistory = true, external = false } = {}) {
    if (!state.documentKey) return;
    const before = keepHistory && external && (state.nodes.length || state.annotations.size) ? snapshot() : null;
    const documentKey = state.documentKey;
    const notes = await getReaderNotes(documentKey);
    if (documentKey !== state.documentKey) return;
    // A change made in the Reader can be undone here like any other.
    if (before && JSON.stringify(before.nodes) + JSON.stringify(before.annotations) !==
        JSON.stringify(notes.nodes) + JSON.stringify(notes.annotations)) {
      pushHistory(before);
    }
    state.nodes = notes.nodes;
    state.loaded = true;
    state.annotations = new Map(notes.annotations.map((annotation) => [annotation.id, annotation]));
    state.rootTitle = notes.map?.rootTitle || "";
    state.mapInk = normalizeStrokes(notes.map?.ink);
    state.columnNotes = notes.map?.columnNotes && typeof notes.map.columnNotes === "object" ? notes.map.columnNotes : {};
    state.colorLabels = notes.map?.colorLabels && typeof notes.map.colorLabels === "object" ? notes.map.colorLabels : {};
    state.shortNote = state.inLibrary ? await getLibraryPaperShortNote(documentKey).catch(() => state.shortNote) : "";
    // The paper's video link (a Library attribute) can be embedded on the canvas.
    state.videoUrl = state.inLibrary ? await getLibraryPaperVideoUrl(documentKey).catch(() => state.videoUrl || "") : "";
    if (documentKey !== state.documentKey) return;
    const areaIds = notes.annotations.filter((annotation) => annotation.kind === "area").map((annotation) => annotation.id);
    state.images = areaIds.length ? await getAnnotationImages(areaIds) : new Map();
    if (documentKey !== state.documentKey) return;
    void refreshAreaImages(documentKey);
    const ids = new Set(state.nodes.map((node) => node.id));
    state.selected = new Set([...state.selected].filter((id) => ids.has(id)));
    if (state.primary !== ROOT_ID && !ids.has(state.primary)) state.primary = [...state.selected][0] || ROOT_ID;
    render();
  }

  // An area card is a place in the PDF. Its pixels are drawn from the paper's
  // PDF here when the cached ones are missing or were drawn for another place
  // (resized in the Reader, synced from another device, or cached as a
  // screenshot before areas were kept as places).
  const areaRendering = new Set();   // rect keys being drawn
  const areaUnavailable = new Map(); // documentKey -> when its PDF was missing
  async function refreshAreaImages(documentKey) {
    const missedAt = areaUnavailable.get(documentKey);
    if (missedAt && Date.now() - missedAt < 30_000) return;
    const areas = [...state.annotations.values()].filter((annotation) => (
      annotation.kind === "area" &&
      !isAreaImageCurrent(state.images.get(annotation.id), annotation) &&
      !areaRendering.has(`${annotation.id}@${areaKeyOf(annotation)}`)
    ));
    if (!areas.length) return;
    const keys = areas.map((annotation) => `${annotation.id}@${areaKeyOf(annotation)}`);
    keys.forEach((key) => areaRendering.add(key));
    try {
      const { renderAreasFromPaper } = await import("./area-pdf.js");
      const images = await renderAreasFromPaper(documentKey, areas);
      if (documentKey !== state.documentKey || !images.size) return;
      for (const [id, image] of images) {
        const annotation = state.annotations.get(id);
        if (annotation && isAreaImageCurrent(image, annotation)) state.images.set(id, image);
      }
      render();
    } catch {
      areaUnavailable.set(documentKey, Date.now());
      if (documentKey === state.documentKey) render();
    } finally {
      keys.forEach((key) => areaRendering.delete(key));
    }
  }

  function areaKeyOf(annotation) {
    const rect = annotation.rects?.[0];
    return rect ? `${rect.page || annotation.page}:${rect.x1},${rect.y1},${rect.x2},${rect.y2}` : "";
  }

  function isAreaLoading(annotation) {
    return areaRendering.has(`${annotation.id}@${areaKeyOf(annotation)}`);
  }

  function pushHistory(entry) {
    state.undo.push(entry);
    if (state.undo.length > MAX_HISTORY) state.undo.shift();
    state.redo = [];
  }

  // Every change goes through here: it can be undone, the paper's PDF is kept
  // (or let go) with the map, and the Reader redraws its highlights.
  // `ink`: the map's new pen strokes, saved in the same undo step.
  async function commit(changes, { select = null, ink = null } = {}) {
    if (!state.documentKey) return;
    pushHistory(snapshot());
    try {
      if (ink) await writeMapInk(ink);
      const hasNoteChanges = Object.values(changes || {}).some((list) => list?.length);
      if (hasNoteChanges) {
        await writeReaderNotes(changes);
        await afterWrite();
      }
    } catch (error) {
      onError?.(error);
    }
    if (select !== null) selectOnly(select, { render: false });
    await load({ keepHistory: false });
  }

  async function afterWrite() {
    await syncMindMapPdf(state.documentKey).catch((error) => {
      console.debug("[Paper Toaster] Could not update the saved PDF for this mind map", error);
    });
    chrome.runtime.sendMessage({ type: MessageType.READER_NOTES_CHANGED, documentKey: state.documentKey, source: "panel" }).catch(() => {});
  }

  async function restore(from, to) {
    const entry = from.pop();
    if (!entry) return;
    to.push(snapshot());
    if (entry.mapInk && JSON.stringify(entry.mapInk) !== JSON.stringify(state.mapInk)) await writeMapInk(entry.mapInk);
    await restoreReaderNotes(state.documentKey, entry);
    await afterWrite();
    await load({ keepHistory: false });
  }

  const undo = () => restore(state.undo, state.redo);
  const redo = () => restore(state.redo, state.undo);

  // ------------------------------------------------------------ selection

  function persistSelection() {
    const key = state.documentKey;
    if (!key || !chrome.storage.session) return;
    chrome.storage.session.get(MIND_MAP_SELECTION_KEY).then((stored) => {
      const map = { ...(stored?.[MIND_MAP_SELECTION_KEY] || {}), [key]: state.primary };
      return chrome.storage.session.set({ [MIND_MAP_SELECTION_KEY]: map });
    }).catch(() => {});
  }

  function selectOnly(nodeId, { render: shouldRender = true } = {}) {
    state.primary = nodeId || ROOT_ID;
    state.selected = new Set(nodeId ? [nodeId] : []);
    state.selectedStrokes = new Set();
    persistSelection();
    if (shouldRender) renderSelection();
  }

  function toggleSelected(nodeId) {
    if (!nodeId) return selectOnly(ROOT_ID);
    if (state.selected.has(nodeId)) state.selected.delete(nodeId);
    else state.selected.add(nodeId);
    state.primary = state.selected.has(nodeId) ? nodeId : [...state.selected].at(-1) || ROOT_ID;
    persistSelection();
    renderSelection();
  }

  function renderSelection() {
    root.querySelectorAll("[data-node-id]").forEach((element) => {
      const id = element.dataset.nodeId;
      const selected = id === ROOT_ID ? state.primary === ROOT_ID && !state.selected.size && !state.selectedStrokes.size : state.selected.has(id);
      element.classList.toggle("selected", selected);
      element.classList.toggle("primary", id === state.primary);
    });
    renderStrokeSelection();
  }

  // The cards to act on: the selection, without cards already inside another selected card.
  function getActionIds() {
    const ids = [...state.selected];
    const children = groupChildren(state.nodes);
    const inside = new Set();
    const visit = (id) => (children.get(id) || []).forEach((child) => {
      inside.add(child.id);
      visit(child.id);
    });
    ids.forEach(visit);
    return ids.filter((id) => !inside.has(id));
  }

  // ------------------------------------------------------------ actions

  async function addCard(where, { text = "", annotationId = "", parentId = null, index = null, side = null } = {}) {
    if (!state.inLibrary) return;
    let targetParent = parentId;
    let targetIndex = index;
    if (targetParent === null) {
      if (where === "sibling" && state.primary !== ROOT_ID) {
        const position = getNodePosition(state.nodes, state.primary);
        if (position?.parentId === FLOATING_KEY) {
          // A floating card's sibling floats just below it.
          const current = state.nodes.find((node) => node.id === state.primary);
          return addFloatingCard(current.x, current.y + (state.layout?.boxes.get(current.id)?.height || 40) + 16, { text, annotationId });
        }
        targetParent = position?.parentId || ROOT_ID;
        targetIndex = position ? position.index + 1 : null;
        // A sibling of a first-level card stays on its side of the title.
        if (!targetParent && !side) side = state.nodes.find((node) => node.id === state.primary)?.side || null;
      } else {
        targetParent = state.primary;
      }
    }
    const node = createNodeAt(state.nodes, { documentKey: state.documentKey, parentId: targetParent, index: targetIndex, annotationId, text });
    if (!targetParent && side === "left") node.side = "left";
    const parent = state.nodes.find((item) => item.id === targetParent);
    const putNodes = parent?.collapsed ? [node, { ...parent, collapsed: false, updatedAt: Date.now() }] : [node];
    await commit({ putNodes }, { select: node.id });
    if (!annotationId) startEditing(node.id);
    return node;
  }

  // A card on its own at (x, y) in map coordinates.
  // The paper's video as a card at (x, y), embedded (YouTube plays in place).
  async function addVideoCard(x, y) {
    if (!state.inLibrary || !state.videoUrl) return;
    const node = { ...createFloatingNode({ documentKey: state.documentKey, x, y }), video: state.videoUrl, imageWidth: 320 };
    await commit({ putNodes: [node] }, { select: node.id });
  }

  async function addFloatingCard(x, y, { text = "", annotationId = "", style = {} } = {}) {
    if (!state.inLibrary) return null;
    const node = { ...createFloatingNode({ documentKey: state.documentKey, x, y, text, annotationId }), ...style };
    await commit({ putNodes: [node] }, { select: node.id });
    if (!annotationId) startEditing(node.id);
    return node;
  }

  // Delete (or Backspace) removes the selected cards and the cards under them,
  // and keeps their highlights in the PDF. Pressed again quickly, it removes
  // those highlights too. Both can be undone.
  let lastDeletion = null;
  const DOUBLE_DELETE_MS = 450;

  // ---- The heading picker (right-click on the section map button)

  const PICKER_LEVEL_KEY = "mindMapHeadingPickerLevelV1";
  let pickerOutline = null;
  let pickerLevel = 2;
  chrome.storage.local.get(PICKER_LEVEL_KEY).then((stored) => {
    const level = Number(stored?.[PICKER_LEVEL_KEY]);
    if (level >= 1 && level <= 6) pickerLevel = level;
  }).catch(() => {});

  const levelName = (level) => ["Sections", "+ subsections", "+ 3rd level", "+ 4th level", "+ 5th level", "+ 6th level"][level - 1] || `${level} levels`;

  function closeHeadingPicker() {
    headingPicker.hidden = true;
  }

  async function openHeadingPicker() {
    if (!state.inLibrary || !state.documentKey) return;
    const documentKey = state.documentKey;
    headingPicker.replaceChildren(Object.assign(el("div", "mindmap-heading-picker-note"), { textContent: "Reading the headings…" }));
    headingPicker.hidden = false;
    try {
      const { readPaperOutline } = await import("./section-map-pdf.js");
      const outline = await readPaperOutline(documentKey);
      if (documentKey !== state.documentKey || headingPicker.hidden) return;
      pickerOutline = { documentKey, outline };
      renderHeadingPicker();
    } catch (error) {
      headingPicker.replaceChildren(Object.assign(el("div", "mindmap-heading-picker-note"), { textContent: error?.message || "Could not read the headings." }));
    }
  }

  function renderHeadingPicker() {
    if (!pickerOutline || pickerOutline.documentKey !== state.documentKey) return;
    const { outline } = pickerOutline;
    const inMap = new Set(state.nodes.map((node) => node.sectionKey).filter(Boolean));
    const list = el("div", "mindmap-heading-picker-list");
    for (const entry of outline) {
      const item = el("button", "mindmap-context-item mindmap-heading-picker-item");
      item.type = "button";
      item.setAttribute("role", "menuitem");
      item.style.setProperty("--level", String(entry.level));
      item.dataset.level = String(Math.min(entry.level, 2));
      const added = inMap.has(entry.sectionKey);
      item.classList.toggle("added", added);
      item.title = added ? "Already in the map" : "Add to the map";
      const mark = el("span", "mindmap-heading-picker-mark");
      mark.setAttribute("aria-hidden", "true");
      const label = el("span", "mindmap-heading-picker-label");
      label.textContent = entry.title;
      item.append(mark, label);
      item.addEventListener("click", () => addHeadings([entry.sectionKey]));
      list.append(item);
    }
    const maxLevel = Math.max(1, ...outline.map((entry) => entry.level + 1));
    const level = Math.min(pickerLevel, maxLevel);
    const footer = el("div", "mindmap-heading-picker-footer");
    const addAll = el("button", "mindmap-context-item mindmap-heading-picker-all");
    addAll.type = "button";
    const count = () => outline.filter((entry) => entry.level < Math.min(pickerLevel, maxLevel)).length;
    addAll.textContent = `Add all (${count()})`;
    addAll.addEventListener("click", () => addHeadings(outline.filter((entry) => entry.level < Math.min(pickerLevel, maxLevel)).map((entry) => entry.sectionKey)));
    const sliderRow = el("label", "mindmap-heading-picker-level");
    const slider = el("input");
    slider.type = "range";
    slider.min = "1";
    slider.max = String(maxLevel);
    slider.step = "1";
    slider.value = String(level);
    slider.disabled = maxLevel <= 1;
    const sliderText = el("span");
    sliderText.textContent = levelName(level);
    slider.addEventListener("input", () => {
      pickerLevel = Number(slider.value);
      sliderText.textContent = levelName(pickerLevel);
      addAll.textContent = `Add all (${count()})`;
      chrome.storage.local.set({ [PICKER_LEVEL_KEY]: pickerLevel }).catch(() => {});
    });
    sliderRow.append(slider, sliderText);
    footer.append(addAll, sliderRow);
    const scrollTop = headingPicker.querySelector(".mindmap-heading-picker-list")?.scrollTop || 0;
    headingPicker.replaceChildren(list, footer);
    list.scrollTop = scrollTop;
  }

  // Adds these headings (by sectionKey), with the headings above them, where
  // the section map would put them. One undo step.
  async function addHeadings(keys) {
    if (!pickerOutline || !keys.length) return;
    const { documentKey, outline } = pickerOutline;
    if (documentKey !== state.documentKey) return;
    const entries = withAncestors(outline, keys).map((entry) => ({ ...entry }));
    closeHeadingPicker();
    showSectionsNotice(`Adding ${entries.length} heading${entries.length === 1 ? "" : "s"}…`);
    try {
      const { locateOutlineEntries } = await import("./section-map-pdf.js");
      await locateOutlineEntries(documentKey, entries);
      if (documentKey !== state.documentKey) return;
      const { putAnnotations, putNodes, counts } = buildOutlineCards({
        documentKey,
        entries,
        nodes: state.nodes,
        annotations: [...state.annotations.values()]
      });
      if (putNodes.length || putAnnotations.length) await commit({ putAnnotations, putNodes });
      const parts = [`${counts.added} added, ${counts.existing} already in the map`];
      if (counts.notFound.length) parts.push(`not found in the PDF text (plain cards): ${counts.notFound.join(", ")}`);
      showSectionsNotice(parts.join(" · "));
    } catch (error) {
      showSectionsNotice(error?.message || "Could not add the headings.");
      console.debug("[Paper Toaster] Could not add headings", error);
    }
  }

  document.addEventListener("pointerdown", (event) => {
    if (headingPicker.hidden || headingPicker.contains(event.target) || sectionsButton.contains(event.target)) return;
    closeHeadingPicker();
  }, true);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !headingPicker.hidden) closeHeadingPicker();
  });

  let sectionsNoticeTimer = 0;
  function showSectionsNotice(text) {
    clearTimeout(sectionsNoticeTimer);
    sectionsNotice.textContent = text;
    sectionsNotice.hidden = !text;
    if (text) sectionsNoticeTimer = setTimeout(() => { sectionsNotice.hidden = true; }, 6000);
  }

  // Highlights each main section heading in purple and each subsection heading in
  // lavender, as if done by hand in the Reader, and puts them in the map: sections
  // under the paper's title, subsections under their section. One undo step.
  async function mapSections() {
    if (!state.inLibrary || !state.documentKey || sectionsButton.disabled) return;
    const documentKey = state.documentKey;
    sectionsButton.disabled = true;
    sectionsButton.classList.add("busy");
    showSectionsNotice("Finding the sections…");
    try {
      // Loaded only when used: it brings PDF.js into the panel.
      const { readPaperSections } = await import("./section-map-pdf.js");
      const selection = await readPaperSections(documentKey);
      if (documentKey !== state.documentKey) return;
      if (!selection.sections.length) {
        showSectionsNotice("No sections found between Related Work and Discussion.");
        return;
      }
      const { putAnnotations, putNodes, counts } = buildSectionCards({
        documentKey,
        sections: selection.sections,
        nodes: state.nodes,
        annotations: [...state.annotations.values()]
      });
      if (putNodes.length || putAnnotations.length) await commit({ putAnnotations, putNodes });
      const range = `${selection.start || "the start"} → ${selection.end || "the end"}`;
      const parts = [`${counts.sections} sections, ${counts.subsections} subsections (${range})`];
      if (selection.startFallback) parts.push("no Related Work, so started after the Introduction");
      if (counts.existing) parts.push(`${counts.added} added, ${counts.existing} already in the map`);
      if (counts.recolored) parts.push(`${counts.recolored} heading${counts.recolored === 1 ? "" : "s"} recolored to purple`);
      if (counts.highlighted) parts.push(`${counts.highlighted} heading${counts.highlighted === 1 ? "" : "s"} highlighted`);
      if (counts.notFound.length) parts.push(`not found in the PDF text (plain cards): ${counts.notFound.join(", ")}`);
      showSectionsNotice(parts.join(" · "));
    } catch (error) {
      showSectionsNotice(error?.message || "Could not map the sections.");
      console.debug("[Paper Toaster] Could not map the sections", error);
    } finally {
      sectionsButton.disabled = false;
      sectionsButton.classList.remove("busy");
    }
  }

  // The next level of headings under a heading's card, underlined in purple in
  // the PDF, each a card under it. Updates in place when run again.
  async function mapSubheadings(nodeId) {
    const node = state.nodes.find((item) => item.id === nodeId);
    if (!node?.sectionKey || !state.documentKey) return;
    const documentKey = state.documentKey;
    showSectionsNotice("Finding the headings under it…");
    try {
      const { readSubheadings } = await import("./section-map-pdf.js");
      const { children } = await readSubheadings(documentKey, node.sectionKey);
      if (documentKey !== state.documentKey) return;
      if (!children.length) {
        showSectionsNotice("This paper's outline has no headings under this one.");
        return;
      }
      const { putAnnotations, putNodes, counts } = buildSubheadingCards({
        documentKey,
        parent: node,
        headings: children,
        nodes: state.nodes,
        annotations: [...state.annotations.values()]
      });
      const parent = putNodes.length && node.collapsed ? [{ ...node, collapsed: false, updatedAt: Date.now() }] : [];
      if (putNodes.length || putAnnotations.length) await commit({ putAnnotations, putNodes: [...putNodes, ...parent] });
      const parts = [`${children.length} heading${children.length === 1 ? "" : "s"} under it: ${counts.added} added, ${counts.existing} already in the map`];
      if (counts.notFound.length) parts.push(`not found in the PDF text (plain cards): ${counts.notFound.join(", ")}`);
      showSectionsNotice(parts.join(" · "));
    } catch (error) {
      showSectionsNotice(error?.message || "Could not find the headings under it.");
      console.debug("[Paper Toaster] Could not find the headings under a heading", error);
    }
  }

  async function deleteSelected() {
    if (lastDeletion && Date.now() - lastDeletion.at < DOUBLE_DELETE_MS) {
      const { annotationIds } = lastDeletion;
      lastDeletion = null;
      if (annotationIds.length) await commit({ deleteAnnotationIds: annotationIds });
      return;
    }
    const ids = getActionIds();
    if (!ids.length) return;
    const deletion = collectDeletion(state.nodes, ids);
    const position = getNodePosition(state.nodes, ids[0]);
    const next = position?.parentId === FLOATING_KEY
      ? ROOT_ID
      : position?.siblings.filter((item) => !ids.includes(item.id))[Math.max(0, position.index - 1)]?.id || position?.parentId || ROOT_ID;
    lastDeletion = { at: Date.now(), annotationIds: deletion.annotationIds };
    await commit({ deleteNodeIds: deletion.nodeIds }, { select: next });
  }

  // Backspace with pen strokes selected: the strokes go, and the cards
  // selected with them (one undo step).
  async function deleteSelectedWithStrokes() {
    const strokeIds = new Set(state.selectedStrokes);
    const ink = state.mapInk.filter((stroke) => !strokeIds.has(stroke.id));
    const ids = getActionIds();
    const deletion = ids.length ? collectDeletion(state.nodes, ids) : { nodeIds: [] };
    state.selectedStrokes = new Set();
    await commit({ deleteNodeIds: deletion.nodeIds }, { ink, select: ids.length ? ROOT_ID : null });
  }

  async function updateNode(nodeId, changes) {
    const node = state.nodes.find((item) => item.id === nodeId);
    if (node) await commit({ putNodes: [{ ...node, ...changes, updatedAt: Date.now() }] });
  }

  // Disconnecting a link frees the card below it, where it stands now.
  async function disconnectLink(childId) {
    const box = state.layout?.boxes.get(childId);
    const floated = floatNode(state.nodes, childId, box?.x ?? 0, box?.y ?? 0);
    state.selectedLinkId = "";
    if (floated) await commit({ putNodes: [floated] }, { select: childId });
  }

  // Several selected cards go to the AI chat as quotes.
  // Every selected card counts, even one inside another selected card.
  function askAboutSelectedCards() {
    const items = [...state.selected].map((id) => {
      const node = state.nodes.find((item) => item.id === id);
      const annotation = state.annotations.get(node?.annotationId);
      const parts = [node?.title, getNodeText(node, state.annotations), annotation?.note ? `Note: ${annotation.note}` : ""]
        .filter(Boolean);
      if (!parts.length && annotation?.kind === "area") parts.push(`[Area selected on page ${annotation.page}]`);
      return { id: `card:${id}`, text: parts.join("\n") };
    }).filter((item) => item.text);
    if (items.length) onAskAboutCards?.(items);
  }

  async function toggleCollapsed(nodeId) {
    const node = state.nodes.find((item) => item.id === nodeId);
    if (!node || !getChildren(state.nodes, nodeId).length) return;
    await commit({ putNodes: [{ ...node, collapsed: !node.collapsed, updatedAt: Date.now() }] });
  }

  // `side` ("left"/"right") applies to cards placed directly under the title.
  async function moveCards(nodeIds, parentId, index, side = null) {
    let nodes = state.nodes;
    const putNodes = [];
    let position = index;
    for (const id of nodeIds) {
      const moved = moveNode(nodes, id, parentId, position);
      if (!moved) continue;
      // A card dragged up/down (or sideways) is drawn off its layout place,
      // but its children are laid out from that place. So a card joining it
      // takes the same shift as the card it lands next to (its parent when
      // it is the first child), and shows up right beside it.
      if (parentId && parentId !== ROOT_ID) {
        const siblings = getChildren(nodes, parentId).filter((item) => item.id !== id);
        const anchor = siblings.length
          ? siblings[Math.max(0, Math.min(siblings.length - 1, (position ?? siblings.length) - 1))]
          : nodes.find((node) => node.id === parentId);
        moved.dy = Math.round(Number(anchor?.dy) || 0);
        moved.dx = Math.round(Number(anchor?.dx) || 0);
      }
      if (!parentId && side) moved.side = side;
      nodes = nodes.map((node) => node.id === id ? moved : node);
      putNodes.push(moved);
      if (position !== null) position = getNodePosition(nodes, id).index + 1;
    }
    const parent = state.nodes.find((node) => node.id === parentId);
    if (parent?.collapsed && putNodes.length) putNodes.push({ ...parent, collapsed: false, updatedAt: Date.now() });
    if (putNodes.length) await commit({ putNodes });
  }

  // Ends a drag over blank canvas: floating cards (with their own little
  // trees) move by (dx, dy); each selected card in the paper's tree keeps the
  // height it was dragged to, alone (its x stays in its level's column).
  // `strokeIds`: selected pen strokes, moved by (dx, dy) in the same undo step.
  // `memberIds`: cards inside dragged frames; they move by (dx, dy) too.
  async function moveDraggedCards(nodeIds, dx, dy, { strokeIds = new Set(), free = false, memberIds = new Set() } = {}) {
    const now = Date.now();
    const byId = new Map(state.nodes.map((node) => [node.id, node]));
    const putNodes = [];
    const roots = nodeIds.filter((id) => !nodeIds.some((other) => other !== id && getSubtreeIds(state.nodes, other).includes(id)));
    const treeIds = [...state.selected].filter((id) => byId.has(id) && !isFloating(byId.get(id)) && !roots.some((rootId) => isFloating(byId.get(rootId)) && getSubtreeIds(state.nodes, rootId).includes(id)));
    for (const id of new Set([...roots.filter((rootId) => isFloating(byId.get(rootId))), ...treeIds])) {
      const node = byId.get(id);
      if (!node) continue;
      if (isFloating(node)) {
        const box = state.layout?.boxes.get(id);
        const floated = floatNode(state.nodes, id, (box?.x ?? Number(node.x) ?? 0) + dx, (box?.y ?? Number(node.y) ?? 0) + dy, now);
        if (floated) putNodes.push(floated);
        continue;
      }
      // With Shift held a tree card moves sideways too, off its column.
      const offset = Math.round((Number(node.dy) || 0) + dy);
      const offsetX = Math.round((Number(node.dx) || 0) + (free ? dx : 0));
      if (offset !== (Number(node.dy) || 0) || offsetX !== (Number(node.dx) || 0)) putNodes.push({ ...node, dy: offset, dx: offsetX, updatedAt: now });
    }
    const moved = new Set(putNodes.map((node) => node.id));
    for (const id of memberIds) {
      const node = byId.get(id);
      if (!node || moved.has(id)) continue;
      if (isFloating(node)) {
        const box = state.layout?.boxes.get(id);
        const floated = floatNode(state.nodes, id, (box?.x ?? Number(node.x) ?? 0) + dx, (box?.y ?? Number(node.y) ?? 0) + dy, now);
        if (floated) putNodes.push(floated);
      } else {
        putNodes.push({ ...node, dy: Math.round((Number(node.dy) || 0) + dy), dx: Math.round((Number(node.dx) || 0) + dx), updatedAt: now });
      }
    }
    const ink = strokeIds.size ? movedStrokes(strokeIds, dx, dy) : null;
    if (putNodes.length || ink) await commit({ putNodes }, { ink });
    else render();
  }

  // The column a tree card sits in: its parent, and under the title its side.
  function getColumnKey(node) {
    const parentKey = node.parentId && state.nodes.some((item) => item.id === node.parentId) ? node.parentId : ROOT_ID;
    return parentKey === ROOT_ID ? `${ROOT_ID}:${node.side === "left" ? "left" : "right"}` : parentKey;
  }

  // Frees cards from the tree (or moves floating ones) so they sit at a spot
  // on the canvas; several cards keep their offsets from the first.
  async function floatCards(nodeIds, x, y) {
    const now = Date.now();
    let nodes = state.nodes;
    const putNodes = [];
    const first = state.layout?.boxes.get(nodeIds[0]);
    for (const id of nodeIds) {
      const box = state.layout?.boxes.get(id);
      const offsetX = box && first ? box.x - first.x : 0;
      const offsetY = box && first ? box.y - first.y : putNodes.length * 50;
      const floated = floatNode(nodes, id, x + offsetX, y + offsetY, now);
      if (!floated) continue;
      nodes = nodes.map((node) => node.id === id ? floated : node);
      putNodes.push(floated);
    }
    if (putNodes.length) await commit({ putNodes });
  }

  function jumpTo(nodeId) {
    const node = state.nodes.find((item) => item.id === nodeId);
    if (node?.annotationId) jumpToAnnotation(node.annotationId);
  }

  function jumpToAnnotation(annotationId) {
    chrome.runtime.sendMessage({
      type: MessageType.READER_JUMP_TO_ANNOTATION,
      documentKey: state.annotations.get(annotationId)?.documentKey || state.documentKey,
      annotationId
    }).catch(() => {});
  }

  // Editing happens on the text itself: the same element becomes editable, so
  // nothing moves. `caret` is a screen point (where it was double-clicked),
  // "end" or "all".
  function startEditing(nodeId, { caret = "end" } = {}) {
    // A frame has no text of its own.
    if (isFrameGroup(state.nodes.find((node) => node.id === nodeId))) return;
    state.shortNoteEditing = false;
    state.titleEditingId = "";
    state.commentEditingId = "";
    state.editingId = nodeId;
    state.editCaret = caret;
    render();
  }

  async function finishEditing(nodeId, value, commitChange) {
    if (state.editingId !== nodeId) return;
    state.editingId = null;
    // The title is one line; a card's text keeps its lines (and "- " bullets).
    const text = nodeId === ROOT_ID
      ? String(value || "").replace(/\s+/g, " ").trim()
      : String(value || "").replace(/\r/g, "").split("\n").map((line) => line.replace(/[ \t]+$/, "")).join("\n").replace(/^\n+|\n+$/g, "");
    if (nodeId === ROOT_ID) {
      if (commitChange && text !== (state.rootTitle || state.title)) {
        await saveMindMap(state.documentKey, { rootTitle: text === state.title ? "" : text });
        state.rootTitle = text === state.title ? "" : text;
      }
      render();
      return;
    }
    const node = state.nodes.find((item) => item.id === nodeId);
    if (!node) return render();
    const current = getNodeText(node, state.annotations);
    // A hand-made card left empty is not worth keeping.
    if (!text && !node.annotationId && !node.image?.dataUrl && !node.video && !getChildren(state.nodes, nodeId).length) {
      await commit({ deleteNodeIds: [nodeId] }, { select: node.parentId || ROOT_ID });
      // Adding the card and dropping it again leaves nothing to undo.
      state.undo.pop();
      state.undo.pop();
      render();
      return;
    }
    if (commitChange && text !== current) {
      // A card's own text sits over its highlight's quote; clearing it shows the quote again.
      const annotationText = state.annotations.get(node.annotationId)?.text || "";
      await commit({ putNodes: [{ ...node, text: text === annotationText ? "" : text, updatedAt: Date.now() }] });
      return;
    }
    render();
  }

  // ------------------------------------------------------------ rendering

  // A card's title sits on top of it, like a MarginNote card header.
  function createCardHeader(node) {
    if (state.titleEditingId === node.id) {
      const header = el("div", "mindmap-card-header");
      makeInlineEditable(header, {
        key: `title:${node.id}`,
        value: node.title || "",
        placeholder: "Card title",
        multiline: false,
        onFinish: async (save, value) => {
          state.titleEditingId = "";
          const title = value.replace(/\s+/g, " ").trim().slice(0, 200);
          if (save && title !== (node.title || "")) await updateNode(node.id, { title });
          else render();
          canvas.focus({ preventScroll: true });
        }
      });
      return header;
    }
    if (!node.title) return null;
    const header = el("div", "mindmap-card-header");
    header.textContent = node.title;
    return header;
  }

  // Makes `element` editable where it stands: no field, no frame. Enter saves
  // (Shift+Enter breaks a line where that is allowed), Escape cancels, and
  // clicking elsewhere saves. What is typed survives a re-render.
  // `shiftNewline`: Return finishes and Shift+Return starts a new line (as in
  // the Library's short note), instead of Return starting one.
  function makeInlineEditable(element, { key, value, placeholder = "", multiline = true, shiftNewline = false, onFinish }) {
    const draft = state.editDraft?.key === key ? state.editDraft.text : null;
    element.textContent = draft ?? value;
    element.classList.remove("placeholder", "folded", "has-list");
    element.classList.add("inline-editing");
    element.dataset.editKey = key;
    element.dataset.placeholder = placeholder;
    element.contentEditable = "plaintext-only";
    if (element.contentEditable !== "plaintext-only") element.contentEditable = "true";
    element.spellcheck = false;
    let done = false;
    const read = () => element.innerText.replace(/\u00a0/g, " ").replace(/\n$/, "");
    const finish = (save) => {
      if (done) return;
      done = true;
      const text = read();
      state.editDraft = null;
      void onFinish(save, text);
    };
    element.addEventListener("input", () => {
      state.editDraft = { key, text: read() };
      // An emptied element shows its placeholder again.
      if (!element.textContent) element.replaceChildren();
    });
    element.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.isComposing) return;
      // One-line fields finish on Return. In a card's text Return starts a
      // new line (continuing a "- " bullet), and ⌘/Ctrl+Return, Esc or a
      // click elsewhere finishes, keeping the text.
      if (event.key === "Enter" && (!multiline || event.metaKey || event.ctrlKey || (shiftNewline && !event.shiftKey))) {
        event.preventDefault();
        finish(true);
        canvas.focus({ preventScroll: true });
      } else if (event.key === "Enter" && multiline && (shiftNewline ? event.shiftKey : !event.shiftKey)) {
        const line = currentLine(element);
        if (/^\s*[-*•]\s/.test(line)) {
          event.preventDefault();
          // An empty bullet ends the list; otherwise the next line is a bullet too.
          if (/^\s*[-*•]\s$/.test(line)) {
            for (let i = 0; i < line.length; i += 1) document.execCommand("delete");
          } else {
            document.execCommand("insertText", false, `\n${line.match(/^\s*[-*•]/)[0]} `);
          }
        }
      } else if (event.key === "Tab" && multiline) {
        // Tab nests the line's bullet a level deeper (two spaces), Shift+Tab
        // brings it back out.
        event.preventDefault();
        const line = currentLine(element);
        const offset = line.length;
        if (event.shiftKey) {
          const indent = line.match(/^ {1,2}/)?.[0] || "";
          if (!indent) return;
          moveCaretBack(offset);
          for (let i = 0; i < indent.length; i += 1) document.execCommand("forwardDelete");
          moveCaretForward(offset - indent.length);
        } else {
          moveCaretBack(offset);
          document.execCommand("insertText", false, "  ");
          moveCaretForward(offset);
        }
        state.editDraft = { key, text: read() };
      } else if (event.key === "Escape") {
        event.preventDefault();
        finish(multiline);
        canvas.focus({ preventScroll: true });
      }
    });
    element.addEventListener("pointerdown", (event) => event.stopPropagation());
    element.addEventListener("dblclick", (event) => event.stopPropagation());
    element.addEventListener("blur", () => {
      // Removed by a re-render: the next render puts the edit back.
      if (element.isConnected) finish(true);
    });
  }

  // Moves the collapsed caret by characters within the line being edited.
  function moveCaretBack(count) {
    const selection = window.getSelection();
    selection.collapseToStart();
    for (let i = 0; i < count; i += 1) selection.modify("move", "backward", "character");
  }

  function moveCaretForward(count) {
    const selection = window.getSelection();
    for (let i = 0; i < count; i += 1) selection.modify("move", "forward", "character");
  }

  // The line the caret is on, up to the caret, in an element being edited.
  function currentLine(element) {
    const selection = window.getSelection();
    if (!selection?.rangeCount) return "";
    const range = selection.getRangeAt(0).cloneRange();
    range.setStart(element, 0);
    // The editor may put new lines in <div>s or <br>s, which toString() drops.
    let text = "";
    const walk = (parent) => {
      for (const child of parent.childNodes) {
        if (child.nodeType === Node.TEXT_NODE) text += child.data;
        else if (child.nodeName === "BR") text += "\n";
        else {
          if (/^(DIV|P)$/.test(child.nodeName) && text) text += "\n";
          walk(child);
        }
      }
    };
    walk(range.cloneContents());
    return text.split("\n").at(-1) || "";
  }

  // A card's typed text: its lines, with runs of "- " lines as a bullet list.
  function renderNoteText(element, text) {
    const lines = String(text).split("\n");
    if (!lines.some((line) => /^\s*[-*•] /.test(line))) {
      element.textContent = text;
      return;
    }
    element.classList.add("has-list");
    const parts = [];
    let list = null;
    let paragraph = [];
    const flush = () => {
      if (!paragraph.length) return;
      const block = el("div", "mindmap-note-line");
      block.textContent = paragraph.join("\n");
      parts.push(block);
      paragraph = [];
    };
    for (const line of lines) {
      const bullet = line.match(/^(\s*)[-*•] (.*)$/);
      if (bullet) {
        flush();
        if (!list) {
          list = el("ul", "mindmap-note-list");
          parts.push(list);
        }
        const item = el("li");
        // Every two leading spaces nest the bullet one level (Tab while editing).
        const level = Math.min(6, Math.floor(bullet[1].replace(/\t/g, "  ").length / 2));
        if (level) {
          item.dataset.level = String(level);
          item.style.marginLeft = `${level * 1.2}em`;
        }
        item.textContent = bullet[2];
        list.append(item);
      } else {
        list = null;
        paragraph.push(line);
      }
    }
    flush();
    element.replaceChildren(...parts);
  }

  // After a render, focuses the element being edited and puts the caret where
  // the user double-clicked (or at the end, or around everything).
  function focusInlineEdit() {
    const element = root.querySelector("[data-edit-key]");
    if (!element || document.activeElement === element) return;
    element.focus({ preventScroll: true });
    const caret = state.editCaret;
    state.editCaret = "end";
    const selection = window.getSelection();
    const range = document.createRange();
    let placed = false;
    if (caret && typeof caret === "object") {
      const position = document.caretPositionFromPoint?.(caret.x, caret.y);
      const node = position?.offsetNode;
      if (node && element.contains(node)) {
        range.setStart(node, position.offset);
        range.collapse(true);
        placed = true;
      }
    }
    if (!placed) {
      range.selectNodeContents(element);
      if (caret !== "all") range.collapse(false);
    }
    selection.removeAllRanges();
    selection.addRange(range);
  }

  function createCommentCard(node, annotation) {
    const comment = el("div", "mindmap-card-comment");
    comment.dataset.color = annotation.style === "underline" ? "red" : annotation.color;
    if (state.commentEditingId === node.id) {
      makeInlineEditable(comment, {
        key: `comment:${node.id}`,
        value: annotation.note || "",
        placeholder: "Comment…",
        onFinish: async (save, value) => {
          state.commentEditingId = "";
          const note = value.trim();
          if (save && note !== (annotation.note || "")) {
            await commit({ putAnnotations: [{ ...annotation, note, updatedAt: Date.now() }] });
          } else {
            render();
          }
          canvas.focus({ preventScroll: true });
        }
      });
      return comment;
    }
    comment.textContent = annotation.note;
    comment.addEventListener("dblclick", (event) => {
      event.stopPropagation();
      startCommentEditing(node.id, { x: event.clientX, y: event.clientY });
    });
    return comment;
  }

  function startCommentEditing(nodeId, caret = "end") {
    state.editingId = null;
    state.titleEditingId = "";
    state.commentEditingId = nodeId;
    state.editCaret = caret;
    render();
  }

  // An area of the PDF: its pixels, then, live from the annotations, the
  // highlights and underlines and the pen strokes on its page that fall in it
  // (made here or in the Reader). Both are in PDF coordinates (y up).
  function createAreaFigure(img, annotation) {
    const figure = el("span", "mindmap-area-figure");
    const rect = annotation.rects[0];
    figure.append(img);
    if (rect) {
      figure.append(createAreaHighlights(annotation));
      figure.append(createInkSurface({
        viewBox: [rect.x1, -rect.y2, rect.x2 - rect.x1, rect.y2 - rect.y1],
        transform: "scale(1 -1)",
        strokes: getPageInkStrokes(state.annotations.values(), annotation.page),
        className: "pt-ink-layer pt-area-ink"
      }));
    }
    return figure;
  }

  const SVG_NS = "http://www.w3.org/2000/svg";
  // The Reader's highlight colors (reader.css --hl-*).
  const AREA_HIGHLIGHT_FILLS = { yellow: "#ffd000", green: "#22cc55", cyan: "#00c2ee", gray: "#c9c9c9", purple: "#7c3aed", lavender: "#c4b5fd" };
  const AREA_UNDERLINE = "#e5484d";

  function createAreaHighlights(area) {
    const rect = area.rects[0];
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", "mindmap-area-highlights");
    svg.setAttribute("viewBox", [rect.x1, -rect.y2, rect.x2 - rect.x1, rect.y2 - rect.y1].map((n) => Math.round(n * 1000) / 1000).join(" "));
    svg.setAttribute("preserveAspectRatio", "none");
    svg.setAttribute("aria-hidden", "true");
    const group = document.createElementNS(SVG_NS, "g");
    group.setAttribute("transform", "scale(1 -1)");
    for (const { annotation, rects } of getAreaHighlights(state.annotations.values(), area)) {
      const underline = annotation.style === "underline" || annotation.style === "line";
      const lineColor = annotation.style === "line" ? AREA_HIGHLIGHT_FILLS[annotation.color] || AREA_UNDERLINE : AREA_UNDERLINE;
      for (const item of rects) {
        const x = Math.min(item.x1, item.x2), y = Math.min(item.y1, item.y2);
        const width = Math.abs(item.x2 - item.x1), height = Math.abs(item.y2 - item.y1);
        const shape = document.createElementNS(SVG_NS, "rect");
        if (underline) {
          // A line along the bottom of the text (y is up, so the bottom is the smaller y).
          Object.entries({ x, y, width, height: 1.4, fill: lineColor }).forEach(([key, value]) => shape.setAttribute(key, value));
        } else {
          Object.entries({ x, y, width, height, rx: 1, fill: AREA_HIGHLIGHT_FILLS[annotation.color] || AREA_HIGHLIGHT_FILLS.yellow, "fill-opacity": 0.45 })
            .forEach(([key, value]) => shape.setAttribute(key, value));
        }
        group.append(shape);
      }
    }
    svg.append(group);
    return svg;
  }

  // ------------------------------------------------------------ pen on an area card
  //
  // "Draw" in an area card's menu: the pen writes on its image until Done,
  // Escape or a click elsewhere. Strokes go to the page they are on, so the
  // Reader shows them too; each one can be undone.

  let inkSession = null;

  // ---- The pen on the map canvas
  let canvasPen = null;

  function paintMapInk() {
    const rootBox = state.layout?.boxes.get(ROOT_ID);
    mapInkLayer.inkGroup.setAttribute("transform", rootBox ? `translate(${rootBox.x} ${rootBox.y})` : "");
    paintStrokes(mapInkLayer.inkGroup, state.mapInk);
    renderStrokeSelection();
  }

  async function writeMapInk(strokes) {
    state.mapInk = normalizeStrokes(strokes);
    const ids = new Set(state.mapInk.map((stroke) => stroke.id));
    state.selectedStrokes = new Set([...state.selectedStrokes].filter((id) => ids.has(id)));
    paintMapInk();
    if (state.documentKey) await saveMindMap(state.documentKey, { ink: state.mapInk });
  }

  // A change to the map's strokes (drawn, moved, erased, deleted): one undo step.
  async function saveMapInk(strokes) {
    await commit({}, { ink: strokes });
  }

  // ---- Strokes as things on the map: selected, dragged, deleted.
  function strokeOrigin() {
    const rootBox = state.layout?.boxes.get(ROOT_ID);
    return { x: rootBox?.x || 0, y: rootBox?.y || 0 };
  }

  function strokeShapes(ids) {
    return [...mapInkLayer.inkGroup.children].filter((shape) => ids.has(shape.dataset.id));
  }

  function renderStrokeSelection() {
    for (const shape of mapInkLayer.inkGroup.children) shape.classList.toggle("selected", state.selectedStrokes.has(shape.dataset.id));
  }

  // The stroke under a screen point, if any (the top one).
  function hitStroke(clientX, clientY) {
    const point = toMapPoint(clientX, clientY);
    const origin = strokeOrigin();
    const local = [point.x - origin.x, point.y - origin.y];
    return [...state.mapInk].reverse().find((stroke) => strokeHit(stroke, local, 5 / state.zoom)) || null;
  }

  // Strokes whose line itself passes through a screen rectangle (a box
  // around a stroke's empty middle, or over its bounds only, doesn't count).
  function strokesInRect(box) {
    const toScreen = strokeToScreen();
    const pad = 2;
    const left = box.left - pad;
    const right = box.right + pad;
    const top = box.top - pad;
    const bottom = box.bottom + pad;
    const inside = ([x, y]) => x >= left && x <= right && y >= top && y <= bottom;
    // Liang-Barsky: does the segment a-b cross the rectangle?
    const crosses = ([ax, ay], [bx, by]) => {
      let t0 = 0;
      let t1 = 1;
      const dx = bx - ax;
      const dy = by - ay;
      for (const [p, q] of [[-dx, ax - left], [dx, right - ax], [-dy, ay - top], [dy, bottom - ay]]) {
        if (p === 0) {
          if (q < 0) return false;
        } else {
          const t = q / p;
          if (p < 0) t0 = Math.max(t0, t);
          else t1 = Math.min(t1, t);
          if (t0 > t1) return false;
        }
      }
      return true;
    };
    return state.mapInk.filter((stroke) => {
      const points = decodePoints(stroke.pts).map(toScreen);
      if (points.length === 1) return inside(points[0]);
      return points.some((point, index) => inside(point) || (index > 0 && crosses(points[index - 1], point)));
    }).map((stroke) => stroke.id);
  }

  // Maps a stroke point (relative to the stroke origin) to screen pixels.
  function strokeToScreen() {
    const bounds = canvas.getBoundingClientRect();
    const origin = strokeOrigin();
    return ([px, py]) => [bounds.left + state.pan.x + (origin.x + px) * state.zoom, bounds.top + state.pan.y + (origin.y + py) * state.zoom];
  }

  // Strokes mostly inside a lasso (a polygon of screen points).
  function strokesInLasso(polygon) {
    if (polygon.length < 3) return [];
    const inside = ([x, y]) => {
      let hit = false;
      for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
        const [xi, yi] = polygon[i];
        const [xj, yj] = polygon[j];
        if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit;
      }
      return hit;
    };
    const toScreen = strokeToScreen();
    return state.mapInk.filter((stroke) => {
      const points = decodePoints(stroke.pts);
      return points.length && points.filter((point) => inside(toScreen(point))).length * 2 > points.length;
    }).map((stroke) => stroke.id);
  }

  // The strokes with `ids` moved by (dx, dy) map pixels.
  function movedStrokes(ids, dx, dy) {
    return state.mapInk.map((stroke) => (ids.has(stroke.id)
      ? { ...stroke, pts: encodePoints(decodePoints(stroke.pts).map(([x, y, p]) => [x + dx, y + dy, p])) }
      : stroke));
  }

  function showStrokeShift(ids, dx, dy) {
    for (const shape of strokeShapes(ids)) {
      if (dx || dy) shape.setAttribute("transform", `translate(${dx} ${dy})`);
      else shape.removeAttribute("transform");
    }
  }

  function selectStrokes(ids, { additive = false } = {}) {
    if (!additive) {
      state.selected = new Set();
      state.primary = ROOT_ID;
    }
    state.selectedStrokes = new Set([...(additive ? state.selectedStrokes : []), ...ids]);
    renderSelection();
  }

  // Drags the selected strokes (and, from the canvas, the selected cards with
  // them: floating cards freely, cards in the tree up and down).
  function startStrokeDrag(event, { withCards = true } = {}) {
    const start = { x: event.clientX, y: event.clientY };
    const strokeIds = new Set(state.selectedStrokes);
    const cardIds = withCards ? [...state.selected] : [];
    const free = new Set(collectDeletion(state.nodes, cardIds.filter((id) => isFloating(state.nodes.find((node) => node.id === id)))).nodeIds);
    const cardMoving = new Set([...free, ...cardIds.filter((id) => !free.has(id))]);
    const cardElements = [...cards.querySelectorAll(".mindmap-card")].filter((card) => cardMoving.has(card.dataset.nodeId));
    let dragging = false;
    let shift = { x: 0, y: 0 };
    const move = (moveEvent) => {
      const dx = moveEvent.clientX - start.x;
      const dy = moveEvent.clientY - start.y;
      if (!dragging && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
      if (!dragging) {
        dragging = true;
        root.classList.add("dragging");
        cardElements.forEach((card) => card.classList.add("moving"));
      }
      shift = { x: dx / state.zoom, y: dy / state.zoom };
      showStrokeShift(strokeIds, shift.x, shift.y);
      const offsetOf = (id) => ({ x: free.has(id) ? shift.x : 0, y: shift.y });
      cardElements.forEach((card) => {
        const offset = offsetOf(card.dataset.nodeId);
        card.style.transform = `translate(${offset.x}px, ${offset.y}px)`;
      });
      redrawLinksForMove(cardMoving, offsetOf);
    };
    const up = (upEvent) => {
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", up, true);
      root.classList.remove("dragging");
      if (!dragging) return;
      if (upEvent.type === "pointercancel" || Math.hypot(shift.x, shift.y) < 1) {
        showStrokeShift(strokeIds, 0, 0);
        cardElements.forEach((card) => { card.style.transform = ""; card.classList.remove("moving"); });
        redrawLinksForMove(cardMoving, () => ({ x: 0, y: 0 }));
        return;
      }
      void moveDraggedCards(cardIds, shift.x, shift.y, { strokeIds });
    };
    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", up, true);
  }

  // Selecting strokes with the pen kit's box or lasso: strokes only, no cards.
  const lassoOverlay = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  lassoOverlay.classList.add("mindmap-lasso");
  lassoOverlay.setAttribute("aria-hidden", "true");
  const lassoPath = document.createElementNS("http://www.w3.org/2000/svg", "polygon");
  lassoOverlay.append(lassoPath);
  lassoOverlay.style.display = "none";

  function onPenSelectDown(event) {
    const tool = state.ink.tool;
    if (!String(tool).startsWith("select") || event.button !== 0 || event.pointerType === "touch") return;
    event.preventDefault();
    event.stopPropagation();
    // So Backspace deletes what gets selected.
    canvas.focus({ preventScroll: true });
    const additive = event.shiftKey || event.metaKey || event.ctrlKey;
    const hit = hitStroke(event.clientX, event.clientY);
    if (hit) {
      if (!state.selectedStrokes.has(hit.id)) selectStrokes([hit.id], { additive });
      startStrokeDrag(event, { withCards: false });
      return;
    }
    const base = additive ? new Set(state.selectedStrokes) : new Set();
    const start = { x: event.clientX, y: event.clientY };
    const points = [[start.x, start.y]];
    const bounds = root.getBoundingClientRect();
    const lasso = tool === "select-lasso";
    const move = (moveEvent) => {
      points.push([moveEvent.clientX, moveEvent.clientY]);
      let hits;
      if (lasso) {
        lassoOverlay.style.display = "";
        lassoPath.setAttribute("points", points.map(([x, y]) => `${x - bounds.left},${y - bounds.top}`).join(" "));
        hits = strokesInLasso(points);
      } else {
        const box = {
          left: Math.min(start.x, moveEvent.clientX), right: Math.max(start.x, moveEvent.clientX),
          top: Math.min(start.y, moveEvent.clientY), bottom: Math.max(start.y, moveEvent.clientY)
        };
        marquee.hidden = false;
        Object.assign(marquee.style, { left: `${box.left - bounds.left}px`, top: `${box.top - bounds.top}px`, width: `${box.right - box.left}px`, height: `${box.bottom - box.top}px` });
        hits = strokesInRect(box);
      }
      state.selected = new Set();
      state.primary = ROOT_ID;
      state.selectedStrokes = new Set([...base, ...hits]);
      renderSelection();
    };
    const up = () => {
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", up, true);
      marquee.hidden = true;
      lassoOverlay.style.display = "none";
      if (points.length < 3 && !additive) selectStrokes([]);
    };
    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", up, true);
  }
  mapInkLayer.addEventListener("pointerdown", onPenSelectDown);

  function startCanvasPen() {
    if (canvasPen || state.view !== "map") return;
    stopMapInk();
    hideContextMenu();
    const detach = attachInkWriting(mapInkLayer, {
      getStrokes: () => state.mapInk,
      getTool: () => state.ink.tool,
      getInk: () => state.ink.ink,
      getWidth: () => state.ink.width,
      onChange: (strokes) => void saveMapInk(strokes)
    });
    const bar = createInkBar({
      state: state.ink,
      iconBase: "../assets/icons/",
      selectTools: true,
      className: "pt-ink-bar mindmap-canvas-ink-bar",
      onAction: (action) => {
        if (action === "done") stopCanvasPen();
        // The pen's undo is the map's undo (⌘Z): strokes and cards together.
        else if (action === "undo") void undo();
      }
    });
    root.append(bar);
    canvasPen = { detach, bar };
    root.classList.add("canvas-pen");
    penButton.setAttribute("aria-pressed", "true");
  }

  function stopCanvasPen() {
    if (!canvasPen) return;
    if (String(state.ink.tool).startsWith("select")) state.ink.tool = "pen";
    canvasPen.detach();
    canvasPen.bar.remove();
    canvasPen = null;
    root.classList.remove("canvas-pen");
    penButton.setAttribute("aria-pressed", "false");
  }

  function startMapInk(nodeId) {
    stopCanvasPen();
    stopMapInk();
    state.inkNodeId = nodeId;
    render();
  }

  function stopMapInk() {
    if (!state.inkNodeId && !inkSession) return;
    state.inkNodeId = "";
    inkSession?.detach?.();
    inkSession?.bar?.remove();
    inkSession = null;
    render();
  }

  // After a render: the card being drawn on takes the pen again.
  function attachMapInk() {
    if (!state.inkNodeId) return;
    const node = state.nodes.find((item) => item.id === state.inkNodeId);
    const annotation = state.annotations.get(node?.annotationId);
    const card = cards.querySelector(`.mindmap-card[data-node-id="${CSS.escape(state.inkNodeId)}"]`);
    const layer = card?.querySelector(".mindmap-area-figure .pt-ink-layer");
    if (!annotation || annotation.kind !== "area" || !layer || state.view !== "map") {
      if (!node || !annotation) stopMapInk();
      return;
    }
    inkSession?.detach?.();
    const history = inkSession?.history || [];
    const page = annotation.page;
    const current = () => getPageInkStrokes(state.annotations.values(), page);
    const save = (strokes) => {
      paintStrokes(layer.inkGroup, strokes);
      void commit(pageInkChanges(state.annotations.values(), { documentKey: annotation.documentKey || state.documentKey, page, strokes }));
    };
    const detach = attachInkWriting(layer, {
      getStrokes: current,
      getTool: () => state.ink.tool,
      getInk: () => state.ink.ink,
      getWidth: () => state.ink.width,
      onChange: (strokes) => {
        history.push(current());
        save(strokes);
      }
    });
    let bar = inkSession?.bar;
    if (!bar) {
      bar = createInkBar({
        state: state.ink,
        iconBase: "../assets/icons/",
        onAction: (action) => {
          if (action === "done") stopMapInk();
          else if (action === "undo" && inkSession?.history.length) save(inkSession.history.pop());
        }
      });
      document.body.append(bar);
    }
    card.classList.add("inking");
    inkSession = { detach, bar, history, card };
    placeMapInkBar();
  }

  function placeMapInkBar() {
    if (!inkSession?.card?.isConnected) return;
    const bounds = inkSession.card.getBoundingClientRect();
    const bar = inkSession.bar;
    const left = Math.max(8, Math.min(window.innerWidth - bar.offsetWidth - 8, (bounds.left + bounds.right) / 2 - bar.offsetWidth / 2));
    const below = bounds.bottom + 8;
    const top = below + bar.offsetHeight < window.innerHeight - 8 ? below : Math.max(8, bounds.top - bar.offsetHeight - 8);
    Object.assign(bar.style, { left: `${left}px`, top: `${top}px` });
  }

  function createCardContent(node) {
    if (isFrameGroup(node)) return document.createDocumentFragment();
    if (node.isGroup) return createGroupContent(node);
    const fragment = document.createDocumentFragment();
    const annotation = state.annotations.get(node.annotationId);
    const header = createCardHeader(node);
    if (header) fragment.append(header);
    if (annotation?.kind === "area") {
      const image = state.images.get(annotation.id);
      if (image?.dataUrl) {
        const img = el("img", "mindmap-card-image");
        img.src = image.dataUrl;
        img.alt = "Area selected in the PDF";
        img.draggable = false;
        // Area cards are resized on the canvas; the width is kept on the card.
        if (Number(node.imageWidth) > 0) img.style.width = `${node.imageWidth}px`;
        fragment.append(createAreaFigure(img, annotation));
        const handle = el("span", "mindmap-resize");
        handle.dataset.resize = node.id;
        fragment.append(handle);
      } else {
        const placeholder = el("div", "mindmap-card-placeholder");
        placeholder.textContent = isAreaLoading(annotation) ? "Drawing this area from the PDF…" : "Open the paper to load this image";
        fragment.append(placeholder);
      }
    }
    // An image pasted onto the canvas; resized from its corner like an area.
    if (!annotation && node.image?.dataUrl) {
      const img = el("img", "mindmap-card-image");
      img.src = node.image.dataUrl;
      img.alt = "Pasted image";
      img.draggable = false;
      if (Number(node.imageWidth) > 0) img.style.width = `${node.imageWidth}px`;
      fragment.append(img);
      const handle = el("span", "mindmap-resize");
      handle.dataset.resize = node.id;
      fragment.append(handle);
    }
    // The paper's video, embedded; the strip above it is where the card is
    // grabbed (the player takes the pointer), and the corner resizes it.
    if (!annotation && node.video) {
      const strip = el("div", "mindmap-video-strip");
      strip.textContent = "Video";
      const embed = createVideoEmbed(node.video, { className: "mindmap-card-image mindmap-card-video" });
      if (embed) {
        embed.style.width = `${Number(node.imageWidth) > 0 ? node.imageWidth : 320}px`;
        fragment.append(strip, embed);
        const handle = el("span", "mindmap-resize");
        handle.dataset.resize = node.id;
        fragment.append(handle);
      }
    }
    const text = getNodeText(node, state.annotations);
    const editing = state.editingId === node.id;
    const isPicture = annotation?.kind === "area" || Boolean(!annotation && (node.image?.dataUrl || node.video));
    if (text || !isPicture || editing) {
      const body = el("div", "mindmap-card-text");
      // Typed text can have lines and "- " bullets; a highlight's quote is plain.
      if (text && node.text) renderNoteText(body, text);
      else body.textContent = text || "Empty card";
      body.classList.toggle("placeholder", !text);
      // Cards show their whole text unless folded from the right-click menu.
      body.classList.toggle("folded", Boolean(node.folded));
      if (editing) {
        makeInlineEditable(body, {
          key: `text:${node.id}`,
          value: text,
          placeholder: "Type a note…",
          onFinish: (save, value) => finishEditing(node.id, value, save)
        });
      }
      fragment.append(body);
    }
    // The highlight's comment (the sticky in the PDF's margin) is a small
    // card nested inside this one.
    if (annotation && (annotation.note || state.commentEditingId === node.id)) {
      fragment.append(createCommentCard(node, annotation));
    }
    return fragment;
  }

  // ---- Groups (⌘G): one card holding the selected cards, which can be moved
  // and connected like any card; ⇧⌘G takes them apart again.

  // A group made by ⌘G is a frame drawn around its members where they stand:
  // they keep their places (and parents); the frame only follows them.
  // (Groups made before frames held their members inside one card; those
  // still show and come apart as before.)
  function isFrameGroup(node) {
    return Boolean(node?.isGroup) && Array.isArray(node.members);
  }

  // Cards inside the dragged frames (and frames inside those), which move along.
  function getFrameMemberIds(ids) {
    const byId = new Map(state.nodes.map((node) => [node.id, node]));
    const found = new Set();
    const visit = (id) => {
      const node = byId.get(id);
      if (!isFrameGroup(node)) return;
      for (const memberId of node.members) {
        if (!byId.has(memberId) || found.has(memberId) || ids.includes(memberId)) continue;
        found.add(memberId);
        visit(memberId);
      }
    };
    ids.forEach(visit);
    return found;
  }

  // Pen strokes inside the dragged frames (and frames inside those).
  function getFrameStrokeIds(ids) {
    const byId = new Map(state.nodes.map((node) => [node.id, node]));
    const frameIds = [...ids, ...getFrameMemberIds(ids)];
    return new Set(frameIds.flatMap((id) => (isFrameGroup(byId.get(id)) && Array.isArray(byId.get(id).strokes) ? byId.get(id).strokes : [])));
  }

  // The box a pen stroke covers on the map (its points are kept relative to
  // the title card, at `origin`).
  function getStrokeBox(stroke, origin = strokeOrigin()) {
    const points = decodePoints(stroke.pts);
    if (!points.length) return null;
    const half = (Number(stroke.size) || 1) / 2;
    const xs = points.map(([x]) => x);
    const ys = points.map(([, y]) => y);
    const left = Math.min(...xs) - half;
    const top = Math.min(...ys) - half;
    return { x: origin.x + left, y: origin.y + top, width: Math.max(...xs) + half - left, height: Math.max(...ys) + half - top };
  }

  function isGroupMember(node) {
    return Boolean(node?.groupedIn) && node.parentId === node.groupedIn && state.nodes.some((item) => item.id === node.groupedIn && item.isGroup);
  }

  function getGroupMembers(groupId) {
    return getChildren(state.nodes, groupId).filter((node) => node.groupedIn === groupId);
  }

  function createGroupContent(group) {
    const fragment = document.createDocumentFragment();
    const header = createCardHeader(group);
    if (header) fragment.append(header);
    const list = el("div", "mindmap-group-members");
    for (const member of getGroupMembers(group.id)) {
      const item = el("div", "mindmap-group-member");
      item.dataset.memberId = member.id;
      applyCardColor(item, member);
      item.classList.toggle("tinted", Boolean(member.tinted) && member.theme !== "dark" && !member.plain);
      item.classList.toggle("plain", Boolean(member.plain));
      if (!member.annotationId) {
        item.classList.toggle("dark", member.theme === "dark");
        item.classList.toggle("handwritten", Boolean(member.handwritten));
      }
      item.append(createCardContent(member));
      // Members are edited after ungrouping; their resize corners stay off.
      item.querySelectorAll("[data-resize]").forEach((handle) => handle.remove());
      list.append(item);
    }
    fragment.append(list);
    return fragment;
  }

  // Cards in reading order on the map: top to bottom, then left to right.
  function sortByPlace(ids) {
    const box = (id) => state.layout?.boxes.get(id) || { x: 0, y: 0 };
    return [...ids].sort((a, b) => (box(a).y - box(b).y) || (box(a).x - box(b).x));
  }

  async function groupSelected() {
    if (!state.inLibrary) return;
    // Every selected card joins, whatever its level, in the tree or floating,
    // and so do selected pen strokes. Nothing moves: the frame is drawn
    // around them where they are.
    const ids = sortByPlace([...state.selected].filter((id) => id !== ROOT_ID && state.nodes.some((node) => node.id === id)));
    const strokes = state.mapInk.filter((stroke) => state.selectedStrokes.has(stroke.id));
    if (!ids.length && !strokes.length) return;
    const boxes = [...ids.map((id) => state.layout?.boxes.get(id)), ...strokes.map((stroke) => getStrokeBox(stroke))].filter(Boolean);
    const x = boxes.length ? Math.min(...boxes.map((box) => box.x)) : 0;
    const y = boxes.length ? Math.min(...boxes.map((box) => box.y)) : 0;
    const group = { ...createFloatingNode({ documentKey: state.documentKey, x: x - FRAME_PADDING, y: y - FRAME_PADDING }), isGroup: true, members: ids, strokes: strokes.map((stroke) => stroke.id) };
    state.selectedStrokes = new Set();
    await commit({ putNodes: [group] }, { select: group.id });
  }

  async function ungroupSelected() {
    const groups = getActionIds().map((id) => state.nodes.find((node) => node.id === id)).filter((node) => node?.isGroup);
    if (!groups.length) return;
    const now = Date.now();
    const putNodes = [];
    const deleteNodeIds = [];
    const select = [];
    for (const group of groups) {
      if (isFrameGroup(group)) {
        // The frame goes; its members were never moved. What hung off the
        // frame goes under its first member still on the map.
        const memberIds = group.members.filter((id) => state.nodes.some((node) => node.id === id));
        const subtree = new Set(getSubtreeIds(state.nodes, group.id));
        // (A floating member first: its children are drawn right beside it.)
        const candidates = memberIds.filter((id) => !subtree.has(id));
        const heir = candidates.find((id) => isFloating(state.nodes.find((node) => node.id === id))) || candidates[0];
        for (const child of getChildren(state.nodes, group.id)) {
          putNodes.push(heir ? { ...child, parentId: heir, updatedAt: now } : floatNode(state.nodes, child.id, state.layout?.boxes.get(child.id)?.x ?? 0, state.layout?.boxes.get(child.id)?.y ?? 0, now));
        }
        select.push(...memberIds);
        deleteNodeIds.push(group.id);
        continue;
      }
      const members = getGroupMembers(group.id);
      const others = getChildren(state.nodes, group.id).filter((node) => node.groupedIn !== group.id);
      const groupBox = state.layout?.boxes.get(group.id);
      const groupCard = cards.querySelector(`.mindmap-card[data-node-id="${CSS.escape(group.id)}"]`);
      const cardTop = groupCard?.getBoundingClientRect().top || 0;
      members.forEach((member, index) => {
        if (isFloating(group)) {
          // Each member floats where it sat inside the group.
          const item = groupCard?.querySelector(`[data-member-id="${CSS.escape(member.id)}"]`);
          const offset = item ? (item.getBoundingClientRect().top - cardTop) / state.zoom : index * 40;
          putNodes.push({ ...member, groupedIn: "", parentId: "", floating: true, x: Math.round(groupBox?.x ?? group.x ?? 0), y: Math.round((groupBox?.y ?? group.y ?? 0) + offset), updatedAt: now });
        } else {
          // Members take the group's place among its siblings, in order.
          putNodes.push({ ...member, groupedIn: "", parentId: group.parentId || "", floating: false, side: group.side, order: Number(group.order) + index / Math.max(1, members.length), dy: group.dy || 0, dx: group.dx || 0, updatedAt: now });
        }
        select.push(member.id);
      });
      // The group's own children go under its first member.
      if (members[0]) others.forEach((child) => putNodes.push({ ...child, parentId: members[0].id, updatedAt: now }));
      deleteNodeIds.push(group.id);
    }
    await commit({ putNodes, deleteNodeIds }, { select: select[0] || ROOT_ID });
    if (select.length > 1) {
      state.selected = new Set(select);
      renderSelection();
    }
  }

  function createRootContent() {
    const wrap = document.createDocumentFragment();
    wrap.append(createRootTitle());
    const note = createRootNote();
    if (note) wrap.append(note);
    return wrap;
  }

  // The paper's short note under the title, edited in place (double-click it,
  // or "Add short note" in the title's right-click menu). It uses the
  // Library's own editor, so it looks the same at rest and while typed in
  // (bullets, nesting, wrapping): nothing moves when editing starts or ends. Double-click edits; Return saves,
  // Shift+Return adds a line, Tab nests a bullet, Esc cancels.
  function createRootNote() {
    if (!state.inLibrary) return null;
    const editing = state.shortNoteEditing;
    const note = state.shortNote;
    if (!note && !editing) return null;
    const body = el("div", "mindmap-card-text mindmap-root-note");
    body.dataset.rootNote = "true";
    // The editor works on an inline element, where a typed line break stays text.
    const text = el("span", "mindmap-root-note-text");
    body.append(text);
    const editor = attachShortNoteEditor(text, {
      value: note,
      placeholder: "Short note…",
      trigger: "none",
      onSave: (text) => saveShortNote(text),
      onEditingChange: (on) => {
        if (on || !state.shortNoteEditing) return;
        state.shortNoteEditing = false;
        state.editDraft = null;
        render();
        canvas.focus({ preventScroll: true });
      }
    });
    if (editing) {
      const draft = state.editDraft?.key === "root-note" ? state.editDraft.text : null;
      // focusInlineEdit puts the caret where the note was double-clicked.
      text.dataset.editKey = "root-note";
      body.classList.add("editing");
      editor.startEditing({ draft, focus: false });
      text.addEventListener("input", () => {
        state.editDraft = { key: "root-note", text: editor.getDraft() };
      });
    }
    return body;
  }

  function startShortNoteEditing(caret = "end") {
    state.editingId = null;
    state.titleEditingId = "";
    state.commentEditingId = "";
    state.shortNoteEditing = true;
    state.editCaret = caret;
    render();
  }

  async function saveShortNote(text) {
    if (text === state.shortNote || !state.documentKey) return;
    const documentKey = state.documentKey;
    state.shortNote = text;
    try {
      const saved = await setLibraryPaperShortNote(documentKey, text, { title: state.title });
      if (documentKey === state.documentKey && !state.shortNoteEditing) {
        state.shortNote = saved;
        if (state.view === "map") render();
      }
    } catch (error) {
      onError?.(error);
    }
  }


  function createRootTitle() {
    const text = el("div", "mindmap-card-text");
    const title = state.rootTitle || state.title;
    text.textContent = title || "Untitled paper";
    if (state.editingId === ROOT_ID) {
      makeInlineEditable(text, {
        key: "text:root",
        value: title,
        placeholder: "Paper title",
        multiline: false,
        onFinish: (save, value) => finishEditing(ROOT_ID, value, save)
      });
    }
    return text;
  }

  function applyCardColor(element, node) {
    const annotation = state.annotations.get(node.annotationId);
    element.dataset.color = getCardColor(node);
    element.dataset.kind = annotation?.kind || (node.image?.dataUrl ? "image" : node.video ? "video" : "note");
  }

  // Screen point to map coordinates (before pan and zoom).
  function toMapPoint(clientX, clientY) {
    const bounds = canvas.getBoundingClientRect();
    return {
      x: (clientX - bounds.left - state.pan.x) / state.zoom,
      y: (clientY - bounds.top - state.pan.y) / state.zoom
    };
  }

  function renderMap() {
    const children = groupChildren(state.nodes);
    // A group's members are drawn inside the group's card, not as cards of
    // their own; the group's other children hang off it like any card's.
    for (const [parentId, list] of children) children.set(parentId, list.filter((node) => !isGroupMember(node)));
    const elements = new Map();
    const rootCard = el("div", "mindmap-card mindmap-root");
    rootCard.dataset.nodeId = ROOT_ID;
    rootCard.append(createRootContent());
    elements.set(ROOT_ID, rootCard);

    const createCard = (node) => {
      const card = el("div", "mindmap-card");
      card.dataset.nodeId = node.id;
      card.classList.toggle("floating", isFloating(node));
      card.classList.toggle("mindmap-group", Boolean(node.isGroup));
      card.classList.toggle("mindmap-frame", isFrameGroup(node));
      // Cards typed by hand can be dark and in a handwritten font.
      if (!node.annotationId) {
        card.classList.toggle("dark", node.theme === "dark");
        card.classList.toggle("handwritten", Boolean(node.handwritten));
      }
      // Style from the right-click menu: a light background in the card's color.
      card.classList.toggle("tinted", Boolean(node.tinted) && node.theme !== "dark" && !node.plain);
      card.classList.toggle("plain", Boolean(node.plain));
      applyCardColor(card, node);
      card.append(createCardContent(node));
      // Any card can be made wider or narrower from its bottom-right corner
      // (an area card resizes its image there instead).
      if (Number(node.width) > 0) {
        card.style.width = `${node.width}px`;
        card.classList.add("sized");
      }
      if (!card.querySelector("[data-resize]") && !isFrameGroup(node)) {
        const handle = el("span", "mindmap-resize");
        handle.dataset.resizeWidth = node.id;
        card.append(handle);
      }
      const count = (children.get(node.id) || []).length;
      if (count) {
        const toggle = el("button", "mindmap-collapse");
        toggle.type = "button";
        toggle.textContent = node.collapsed ? String(count) : "−";
        toggle.addEventListener("pointerdown", (event) => event.stopPropagation());
        toggle.addEventListener("click", (event) => {
          event.stopPropagation();
          toggleCollapsed(node.id);
        });
        card.append(toggle);
      }
      return card;
    };
    const visit = (parentId) => {
      for (const node of children.get(parentId) || []) {
        elements.set(node.id, createCard(node));
        if (!node.collapsed) visit(node.id);
      }
    };
    visit(ROOT_ID);
    const floating = children.get(FLOATING_KEY) || [];
    for (const node of floating) {
      elements.set(node.id, createCard(node));
      if (!node.collapsed) visit(node.id);
    }
    // Frames sit behind the cards, so a click inside one reaches its cards.
    const elementList = [...elements.values()];
    cards.replaceChildren(...elementList.filter((element) => element.classList.contains("mindmap-frame")), ...elementList.filter((element) => !element.classList.contains("mindmap-frame")));

    // Cards are measured where they stand, then placed: the paper's tree from
    // the root, and each floating card's own little tree from where it sits.
    const sizes = new Map([...elements].map(([id, element]) => [id, { width: element.offsetWidth, height: element.offsetHeight }]));
    const getSize = (id) => sizes.get(id) || { width: 0, height: 0 };
    // Extra room a card was dragged to have above it.
    const getOffset = (id) => Number(state.nodes.find((item) => item.id === id)?.dy) || 0;
    const getKids = (id) => {
      const node = id === ROOT_ID ? null : state.nodes.find((item) => item.id === id);
      return node?.collapsed ? [] : (children.get(id) || []).map((child) => child.id);
    };
    // First-level cards marked "left" grow to the left of the title.
    // The title card's links meet its title line, so a short note under the
    // title grows downward and nothing else moves while it is typed in.
    const rootHeader = rootCard.querySelector(".mindmap-card-text:not(.mindmap-root-note)");
    const rootAnchor = rootHeader && rootCard.querySelector(".mindmap-root-note")
      ? rootHeader.offsetTop + rootHeader.offsetHeight / 2
      : undefined;
    const tree = layoutTwoSidedMindMap({
      rootId: ROOT_ID,
      getChildren: getKids,
      getSize,
      getOffset,
      getAnchor: (id) => (id === ROOT_ID ? rootAnchor : undefined),
      isLeft: (id) => state.nodes.find((node) => node.id === id)?.side === "left"
    });
    // The layout starts from the tree's top edge, so a change anywhere (say a
    // dragged gap above the first card) would move the whole tree, title
    // included. The title is kept where it first stood instead, so cards
    // only move where something changed.
    const rawRootY = tree.boxes.get(ROOT_ID).y;
    if (state.rootAnchorY === null && state.loaded) state.rootAnchorY = rawRootY;
    const shiftY = state.rootAnchorY === null ? 0 : state.rootAnchorY - rawRootY;
    const boxes = new Map([...tree.boxes].map(([id, box]) => [id, { ...box, y: box.y + shiftY }]));
    const offsets = new Map(tree.offsets);
    const allLinks = tree.links.map((link) => ({ ...link, y1: link.y1 + shiftY, y2: link.y2 + shiftY }));
    for (const node of floating) {
      if (isFrameGroup(node)) continue;
      const sub = layoutMindMap({ rootId: node.id, getChildren: getKids, getSize, getOffset, padding: 0 });
      for (const [id, offset] of sub.offsets) offsets.set(id, offset);
      const own = sub.boxes.get(node.id);
      const dx = (Number(node.x) || 0) - own.x;
      const dy = (Number(node.y) || 0) - own.y;
      for (const [id, box] of sub.boxes) boxes.set(id, { ...box, x: box.x + dx, y: box.y + dy });
      for (const link of sub.links) allLinks.push({ ...link, x1: link.x1 + dx, y1: link.y1 + dy, x2: link.x2 + dx, y2: link.y2 + dy });
    }
    // A card Shift-dragged sideways is drawn that far from its column, by
    // itself; its links stretch to follow it.
    const shiftX = (id) => Number(state.nodes.find((item) => item.id === id)?.dx) || 0;
    for (const [id, box] of boxes) if (shiftX(id)) boxes.set(id, { ...box, x: box.x + shiftX(id) });
    for (const link of allLinks) {
      link.x1 += shiftX(link.from);
      link.x2 += shiftX(link.to);
    }
    // Each frame is drawn around its members where they now stand (a frame
    // inside another frame first), and what hangs off it is laid out from it.
    const frames = floating.filter(isFrameGroup);
    const placed = new Set();
    for (let pass = 0; pass <= frames.length && placed.size < frames.length; pass += 1) {
      for (const node of frames) {
        if (placed.has(node.id)) continue;
        const inner = node.members.filter((id) => frames.some((frame) => frame.id === id && !placed.has(frame.id)));
        if (inner.length && pass < frames.length) continue;
        placed.add(node.id);
        const subtree = new Set(getSubtreeIds(state.nodes, node.id));
        const strokeIds = new Set(Array.isArray(node.strokes) ? node.strokes : []);
        const memberBoxes = [
          ...node.members.filter((id) => !subtree.has(id)).map((id) => boxes.get(id)),
          ...state.mapInk.filter((stroke) => strokeIds.has(stroke.id)).map((stroke) => getStrokeBox(stroke, boxes.get(ROOT_ID) || { x: 0, y: 0 }))
        ].filter(Boolean);
        const frame = memberBoxes.length
          ? {
              x: Math.min(...memberBoxes.map((box) => box.x)) - FRAME_PADDING,
              y: Math.min(...memberBoxes.map((box) => box.y)) - FRAME_PADDING,
              right: Math.max(...memberBoxes.map((box) => box.x + box.width)) + FRAME_PADDING,
              bottom: Math.max(...memberBoxes.map((box) => box.y + box.height)) + FRAME_PADDING
            }
          : { x: Number(node.x) || 0, y: Number(node.y) || 0, right: (Number(node.x) || 0) + 60, bottom: (Number(node.y) || 0) + 30 };
        const size = { width: frame.right - frame.x, height: frame.bottom - frame.y };
        sizes.set(node.id, size);
        const element = elements.get(node.id);
        element.style.width = `${size.width}px`;
        element.style.height = `${size.height}px`;
        const sub = layoutMindMap({ rootId: node.id, getChildren: getKids, getSize, getOffset, padding: 0 });
        for (const [id, offset] of sub.offsets) offsets.set(id, offset);
        const own = sub.boxes.get(node.id);
        const dx = frame.x - own.x;
        const dy = frame.y - own.y;
        for (const [id, box] of sub.boxes) boxes.set(id, { ...box, x: box.x + dx + (id === node.id ? 0 : shiftX(id)), y: box.y + dy });
        for (const link of sub.links) {
          allLinks.push({ ...link, x1: link.x1 + dx + shiftX(link.from), y1: link.y1 + dy, x2: link.x2 + dx + shiftX(link.to), y2: link.y2 + dy });
        }
      }
    }
    let width = tree.width;
    let height = tree.height;
    for (const [id, box] of boxes) {
      const element = elements.get(id);
      element.style.left = `${box.x}px`;
      element.style.top = `${box.y}px`;
      // Cards on the left keep their collapse button on their outer side.
      element.classList.toggle("left-side", box.side === "left");
      width = Math.max(width, box.x + box.width);
      height = Math.max(height, box.y + box.height);
    }
    links.setAttribute("width", String(Math.max(1, width)));
    links.setAttribute("height", String(Math.max(1, height)));
    // Each link has a wide invisible twin that takes clicks, so it can be
    // selected and deleted to disconnect the card below it.
    links.replaceChildren(...allLinks.flatMap((link) => {
      const d = getLinkPath(link.x1, link.y1, link.x2, link.y2);
      const node = state.nodes.find((item) => item.id === link.to);
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("d", d);
      // Its ends, kept so a drag can redraw it as the cards move.
      Object.assign(path.dataset, { from: link.from, to: link.to, x1: link.x1, y1: link.y1, x2: link.x2, y2: link.y2 });
      path.classList.add("mindmap-link");
      path.classList.toggle("selected", state.selectedLinkId === link.to);
      path.dataset.color = node ? getCardColor(node) : "none";
      const hit = document.createElementNS("http://www.w3.org/2000/svg", "path");
      hit.setAttribute("d", d);
      hit.classList.add("mindmap-link-hit");
      hit.dataset.linkId = link.to;
      Object.assign(hit.dataset, { from: link.from, to: link.to, x1: link.x1, y1: link.y1, x2: link.x2, y2: link.y2 });
      return [path, hit];
    }));
    stage.style.width = `${width}px`;
    stage.style.height = `${height}px`;
    state.layout = { boxes, offsets, width, height };
    paintMapInk();
    // Centered once, after the paper's cards have loaded.
    if (!state.centered && state.loaded && canvas.clientHeight) {
      const rootBox = boxes.get(ROOT_ID);
      // With a left side, open with its outermost cards in view.
      const leftmost = Math.min(rootBox.x, tree.minX);
      // Some room is left of the title, so a branch can be dropped there.
      const leftRoom = leftmost < rootBox.x ? 24 : Math.min(120, canvas.clientWidth * 0.18);
      state.pan = { x: leftRoom - (leftmost - 16) * state.zoom, y: canvas.clientHeight / 2 - (rootBox.y + rootBox.height / 2) * state.zoom };
      state.centered = true;
    }
    applyTransform();
  }

  // Long, flat handles: a link leaves and enters its cards level and does its
  // turn in a short, steep stretch between them, not as a diagonal. On the
  // left side it runs right to left.
  function getLinkPath(x1, y1, x2, y2) {
    const span = x2 - x1;
    const reach = Math.sign(span || 1) * Math.max(8, Math.abs(span) * 0.92);
    return `M ${x1} ${y1} C ${x1 + reach} ${y1}, ${x2 - reach} ${y2}, ${x2} ${y2}`;
  }

  // While cards are dragged, the links at their ends move with them.
  // `offsetOf(id)` is how far a moving card has moved ({ x, y }).
  function redrawLinksForMove(movingIds, offsetOf) {
    links.querySelectorAll("path[data-to]").forEach((path) => {
      const fromMoves = movingIds.has(path.dataset.from);
      const toMoves = movingIds.has(path.dataset.to);
      if (!fromMoves && !toMoves && !path.dataset.shifted) return;
      const from = fromMoves ? offsetOf(path.dataset.from) : { x: 0, y: 0 };
      const to = toMoves ? offsetOf(path.dataset.to) : { x: 0, y: 0 };
      const x1 = Number(path.dataset.x1) + from.x;
      const y1 = Number(path.dataset.y1) + from.y;
      const x2 = Number(path.dataset.x2) + to.x;
      const y2 = Number(path.dataset.y2) + to.y;
      path.setAttribute("d", getLinkPath(x1, y1, x2, y2));
      path.dataset.shifted = fromMoves || toMoves ? "1" : "";
    });
  }

  function applyTransform() {
    stage.style.transform = `translate(${state.pan.x}px, ${state.pan.y}px) scale(${state.zoom})`;
  }

  function revealNode(nodeId) {
    if (state.view !== "map") return;
    const box = state.layout?.boxes.get(nodeId);
    if (!box || !canvas.clientWidth) return;
    const left = box.x * state.zoom + state.pan.x;
    const top = box.y * state.zoom + state.pan.y;
    const right = left + box.width * state.zoom;
    const bottom = top + box.height * state.zoom;
    if (left < 12) state.pan.x += 12 - left;
    else if (right > canvas.clientWidth - 12) state.pan.x -= right - (canvas.clientWidth - 12);
    if (top < 12) state.pan.y += 12 - top;
    else if (bottom > canvas.clientHeight - 12) state.pan.y -= bottom - (canvas.clientHeight - 12);
    applyTransform();
  }

  // Every annotation in the paper, one column per color, in reading order.
  // Cards cannot change columns here; colors change in the PDF.
  function renderKanban() {
    const mapped = new Set(state.nodes.map((node) => node.annotationId).filter(Boolean));
    const nodeByAnnotation = new Map(state.nodes.filter((node) => node.annotationId).map((node) => [node.annotationId, node]));
    const annotations = [...state.annotations.values()].filter((annotation) => annotation.kind !== "ink").sort((left, right) => {
      const a = left.rects[0];
      const b = right.rects[0];
      return ((a?.page || left.page) - (b?.page || right.page)) || ((b?.y2 || 0) - (a?.y2 || 0)) || ((a?.x1 || 0) - (b?.x1 || 0));
    });
    const columns = [...KANBAN_COLUMNS].sort((left, right) => state.kanbanOrder.indexOf(left.id) - state.kanbanOrder.indexOf(right.id));
    kanban.replaceChildren(...columns.map((column) => {
      if (column.id === "toread") return createToReadColumn(column);
      const items = annotations.filter((annotation) => (
        column.id === "underline"
          ? annotation.style === "underline"
          : annotation.style !== "underline" && annotation.color === column.id
      ));
      const section = el("section", "kanban-column");
      section.dataset.color = column.id === "underline" ? "red" : column.id;
      section.dataset.columnId = column.id;
      const heading = el("h3", "kanban-heading");
      heading.draggable = true;
      const name = el("span", "kanban-heading-name");
      // A color column goes by what the color means in this paper; double-click to rename it.
      const label = getColorLabel(column.id, state.colorLabels);
      name.textContent = label;
      if (column.id !== "underline") {
        name.dataset.renameColumn = column.id;
        if (state.columnNameEditingId === column.id) {
          heading.draggable = false;
          makeInlineEditable(name, {
            key: `column-name:${column.id}`,
            value: label,
            placeholder: getColorLabel(column.id),
            multiline: false,
            onFinish: (save, value) => renameColor(column.id, value, save)
          });
        }
      }
      const count = el("span", "kanban-heading-count");
      count.textContent = String(items.length);
      heading.append(name, count);
      const list = el("div", "kanban-list");
      list.append(...items.map((annotation) => createKanbanItem(annotation, mapped.has(annotation.id), nodeByAnnotation.get(annotation.id))));
      // One note node for the whole column, above its cards.
      section.append(heading, createColumnNote(column.id), list);
      return section;
    }));
  }

  // Renames a highlight color for this paper only; an empty name (or the
  // default one) goes back to the default.
  async function renameColor(color, value, save) {
    if (state.columnNameEditingId !== color) return;
    state.columnNameEditingId = "";
    const name = String(value || "").replace(/\s+/g, " ").trim();
    const labels = { ...state.colorLabels };
    if (!name || name === getColorLabel(color)) delete labels[color];
    else labels[color] = name;
    if (save && JSON.stringify(labels) !== JSON.stringify(state.colorLabels) && state.documentKey) {
      state.colorLabels = labels;
      await saveMindMap(state.documentKey, { colorLabels: labels }).catch((error) => onError?.(error));
    }
    render();
  }

  // The references of this paper ticked in a citation card (they go to the
  // to-read Drive folder): title, then venue and year.
  function createToReadColumn(column) {
    const references = state.toReadRefs
      .filter((reference) => reference.documentKey === state.documentKey)
      .sort((left, right) => (left.createdAt || 0) - (right.createdAt || 0));
    const section = el("section", "kanban-column kanban-toread");
    section.dataset.color = "red";
    section.dataset.columnId = column.id;
    const heading = el("h3", "kanban-heading");
    heading.draggable = true;
    const name = el("span", "kanban-heading-name");
    name.textContent = column.label;
    const count = el("span", "kanban-heading-count");
    count.textContent = String(references.length);
    heading.append(name, count);
    const list = el("div", "kanban-list");
    list.append(...references.map((reference) => {
      const item = el("div", "kanban-item kanban-ref");
      item.dataset.color = "red";
      const title = el("div", "kanban-ref-title");
      title.textContent = reference.title || reference.text || "Untitled reference";
      item.append(title);
      const meta = [reference.venue, reference.year].filter(Boolean).join(" ");
      if (meta) {
        const line = el("div", "kanban-ref-meta");
        line.textContent = meta;
        item.append(line);
      }
      if (state.pushed.has(reference.id)) {
        const badge = el("span", "kanban-item-pushed pushed");
        badge.textContent = "Pushed";
        item.append(badge);
      }
      const link = getReferenceLink(reference);
      if (link) item.addEventListener("click", () => window.open(link, "_blank", "noopener"));
      return item;
    }));
    section.append(heading, list);
    return section;
  }

  function createKanbanItem(annotation, inMap, node = null) {
    const item = el("div", "kanban-item");
    item.classList.toggle("unmapped", !inMap);
    item.dataset.annotationId = annotation.id;
    item.dataset.color = annotation.style === "underline" ? "red" : annotation.color;
    // The title of its card in the map, when the options show titles.
    if (state.kanbanDisplay.titles && node?.title) {
      const header = el("div", "mindmap-card-header");
      header.textContent = node.title;
      item.append(header);
    }
    if (annotation.kind === "area") {
      const image = state.images.get(annotation.id);
      if (image?.dataUrl) {
        const img = el("img", "mindmap-card-image");
        img.src = image.dataUrl;
        img.alt = "Area selected in the PDF";
        img.draggable = false;
        item.append(createAreaFigure(img, annotation));
      } else {
        const placeholder = el("div", "mindmap-card-placeholder");
        placeholder.textContent = "Area selection";
        item.append(placeholder);
      }
    } else {
      const text = el("div", "mindmap-card-text");
      text.textContent = annotation.text || "Highlight";
      item.append(text);
    }
    // Its comment, nested like in the map, when the options show comments.
    if (state.kanbanDisplay.comments && annotation.note) {
      const comment = el("div", "mindmap-card-comment");
      comment.dataset.color = annotation.style === "underline" ? "red" : annotation.color;
      comment.textContent = annotation.note;
      item.append(comment);
    }
    const footer = el("div", "kanban-item-footer");
    const page = el("span", "kanban-item-page");
    page.textContent = `p.${annotation.page}`;
    footer.append(page);
    if (annotation.style === "underline") {
      // Read is the user's. "Pushed" shows only on underlines the to-read
      // agent handled back when underlines filled the folder (citation cards
      // fill it now).
      const pushed = state.pushed.has(annotation.id);
      const badge = el("span", "kanban-item-pushed pushed");
      badge.textContent = "Pushed";
      const read = el("button", `kanban-item-read${annotation.read ? " checked" : ""}`);
      read.type = "button";
      read.textContent = "Read";
      read.setAttribute("aria-pressed", String(Boolean(annotation.read)));
      read.addEventListener("click", (event) => {
        event.stopPropagation();
        void commit({ putAnnotations: [{ ...annotation, read: !annotation.read, updatedAt: Date.now() }] });
      });
      if (pushed) page.after(badge, read);
      else page.after(read);
    }
    const actions = el("div", "kanban-item-actions");
    footer.append(actions);
    if (!inMap && state.inLibrary) {
      const add = el("button", "kanban-item-add");
      add.type = "button";
      add.textContent = "+ Map";
      add.addEventListener("click", (event) => {
        event.stopPropagation();
        addCard("child", { annotationId: annotation.id });
      });
      actions.append(add);
    }
    item.append(footer);
    item.addEventListener("click", () => jumpToAnnotation(annotation.id));
    return item;
  }

  function render() {
    const hasDocument = Boolean(state.documentKey);
    const blocked = !hasDocument || !state.inLibrary;
    empty.hidden = !blocked;
    empty.textContent = !hasDocument
      ? "Open a paper to see its mind map."
      : "Parse this paper first (light the stove), then its highlights become cards here.";
    viewSwitch.hidden = blocked;
    canvas.hidden = blocked || state.view !== "map";
    kanban.hidden = blocked || state.view !== "kanban";
    kanbanOptionsButton.hidden = blocked || state.view !== "kanban";
    if (kanbanOptionsButton.hidden) kanbanOptionsMenu.hidden = true;
    sectionsButton.hidden = blocked || state.view !== "map";
    penButton.hidden = blocked || state.view !== "map";
    if (penButton.hidden && canvasPen) stopCanvasPen();
    if (sectionsButton.hidden) {
      sectionsNotice.hidden = true;
      headingPicker.hidden = true;
    }
    if (!headingPicker.hidden) renderHeadingPicker();
    mapTab.setAttribute("aria-selected", String(state.view === "map"));
    kanbanTab.setAttribute("aria-selected", String(state.view === "kanban"));
    if (blocked || !state.visible) return;
    if (state.view === "map") renderMap();
    else renderKanban();
    renderSelection();
    focusInlineEdit();
    if (state.view === "map") attachMapInk();
    else if (state.inkNodeId) stopMapInk();
  }

  function setView(view) {
    state.view = view === "kanban" ? "kanban" : "map";
    chrome.storage.local.set({ [VIEW_KEY]: state.view }).catch(() => {});
    render();
  }

  // The note node on top of a Kanban column: what this color means, or a
  // summary of its highlights. Kept with the paper's map, so it syncs.
  function createColumnNote(columnId) {
    const text = String(state.columnNotes[columnId] || "");
    if (state.noteEditingId === columnId) return createColumnNoteEditor(columnId, text);
    if (!text) {
      const add = el("button", "kanban-column-note-add");
      add.type = "button";
      add.textContent = "+ Column note";
      add.addEventListener("click", () => startColumnNoteEditing(columnId));
      return add;
    }
    const note = el("div", "kanban-column-note");
    note.textContent = text;
    note.addEventListener("click", () => startColumnNoteEditing(columnId));
    return note;
  }

  function startColumnNoteEditing(columnId) {
    state.noteEditingId = columnId;
    render();
    const field = kanban.querySelector(".kanban-column-note-edit");
    field?.focus();
    field?.setSelectionRange(field.value.length, field.value.length);
  }

  function createColumnNoteEditor(columnId, current) {
    const field = el("textarea", "kanban-column-note-edit");
    field.value = current;
    field.rows = 3;
    field.placeholder = "Note for this column…";
    field.setAttribute("aria-label", "Column note");
    let done = false;
    const finish = async (save) => {
      if (done) return;
      done = true;
      state.noteEditingId = "";
      const note = field.value.trim();
      if (save && note !== current) {
        const columnNotes = { ...state.columnNotes, [columnId]: note };
        if (!note) delete columnNotes[columnId];
        state.columnNotes = columnNotes;
        await saveMindMap(state.documentKey, { columnNotes }).catch((error) => onError?.(error));
      }
      render();
    };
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
    field.addEventListener("blur", () => finish(true));
    return field;
  }

  // Kanban columns reorder by dragging their headings.
  let draggedColumnId = "";
  kanban.addEventListener("dblclick", (event) => {
    const name = event.target.closest?.("[data-rename-column]");
    if (!name || state.columnNameEditingId) return;
    event.preventDefault();
    state.columnNameEditingId = name.dataset.renameColumn;
    state.editCaret = "all";
    render();
  });

  kanban.addEventListener("dragstart", (event) => {
    const heading = event.target.closest?.(".kanban-heading");
    if (!heading) return;
    draggedColumnId = heading.closest(".kanban-column").dataset.columnId;
    heading.closest(".kanban-column").classList.add("dragging");
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", draggedColumnId);
  });
  const clearColumnMarks = () => kanban.querySelectorAll(".drop-before, .drop-after, .dragging")
    .forEach((column) => column.classList.remove("drop-before", "drop-after", "dragging"));
  const getColumnDrop = (event) => {
    const column = event.target.closest?.(".kanban-column");
    if (!column || column.dataset.columnId === draggedColumnId) return null;
    const bounds = column.getBoundingClientRect();
    return { column, after: event.clientX > bounds.left + bounds.width / 2 };
  };
  kanban.addEventListener("dragover", (event) => {
    if (!draggedColumnId) return;
    event.preventDefault();
    kanban.querySelectorAll(".drop-before, .drop-after").forEach((column) => column.classList.remove("drop-before", "drop-after"));
    const drop = getColumnDrop(event);
    drop?.column.classList.add(drop.after ? "drop-after" : "drop-before");
  });
  kanban.addEventListener("drop", (event) => {
    if (!draggedColumnId) return;
    event.preventDefault();
    const drop = getColumnDrop(event);
    if (drop) {
      const order = state.kanbanOrder.filter((id) => id !== draggedColumnId);
      const index = order.indexOf(drop.column.dataset.columnId) + (drop.after ? 1 : 0);
      order.splice(index, 0, draggedColumnId);
      state.kanbanOrder = order;
      chrome.storage.local.set({ [KANBAN_ORDER_KEY]: order }).catch(() => {});
    }
    draggedColumnId = "";
    clearColumnMarks();
    render();
  });
  kanban.addEventListener("dragend", () => {
    draggedColumnId = "";
    clearColumnMarks();
  });

  // ------------------------------------------------------------ pointer: select, drag, pan

  function getNodeElement(target) {
    return target?.closest?.("[data-node-id]") || null;
  }

  // Where a drop would land, from the card or row under the pointer.
  // A blank spot of the canvas is a target too: the card floats there.
  function getDropTarget(clientX, clientY, draggedIds = []) {
    const hit = document.elementFromPoint(clientX, clientY);
    const element = getNodeElement(hit);
    if (!element || !root.contains(element)) {
      return canvas.contains(hit) ? { zone: "canvas", element: null, ...toMapPoint(clientX, clientY) } : null;
    }
    const id = element.dataset.nodeId;
    const bounds = element.getBoundingClientRect();
    const ratio = (clientY - bounds.top) / Math.max(1, bounds.height);
    let zone = id === ROOT_ID ? "child" : ratio < 0.25 ? "before" : ratio > 0.75 ? "after" : "child";
    if (draggedIds.includes(id)) return null;
    for (const dragged of draggedIds) {
      if (collectDeletion(state.nodes, [dragged]).nodeIds.includes(id)) return null;
    }
    if (zone === "child") {
      // Onto the title: its left half puts the card on the left side.
      const side = id === ROOT_ID ? (clientX < bounds.left + bounds.width / 2 ? "left" : "right") : null;
      return { parentId: id, index: null, element, zone, side };
    }
    const position = getNodePosition(state.nodes.filter((node) => !draggedIds.includes(node.id) || node.id === id), id);
    // Beside a floating card means onto it.
    if (position?.parentId === FLOATING_KEY) return { parentId: id, index: null, element, zone: "child" };
    if (!position) return null;
    // Beside a first-level card means on its side of the title.
    const side = position.parentId === ROOT_ID ? (state.nodes.find((node) => node.id === id)?.side === "left" ? "left" : "right") : null;
    return { parentId: position.parentId, index: position.index + (zone === "after" ? 1 : 0), element, zone, side };
  }

  // Where a drag would land. Floating cards can be dropped anywhere,
  // including onto a card to join it. Cards from the tree stay in the tree
  // and only move up and down, by themselves: the drop just sets how far
  // they moved, and no other card moves. With Option/Alt held, a drop on a
  // card of their own column reorders them instead; a single first-level card
  // can cross to the other side of the title. With Shift held, a drop onto a
  // card puts them under it (or beside it, near its top or bottom edge).
  function getDragTarget(clientX, clientY, dragIds, allFloating, reorder = false, reparent = false) {
    if (allFloating) return getDropTarget(clientX, clientY, dragIds);
    const blank = () => ({ zone: "canvas", element: null, ...toMapPoint(clientX, clientY) });
    if (reparent) {
      const onto = getDropTarget(clientX, clientY, dragIds);
      if (onto && onto.zone !== "canvas") return onto;
    }
    const anyFloating = dragIds.some((id) => isFloating(state.nodes.find((node) => node.id === id)));
    if (anyFloating) return blank();
    return getSideDrop(clientX, clientY, dragIds) || (reorder && getSiblingDrop(clientX, clientY, dragIds)) || blank();
  }

  function getSiblingDrop(clientX, clientY, dragIds) {
    const element = getNodeElement(document.elementFromPoint(clientX, clientY));
    if (!element || !root.contains(element)) return null;
    const id = element.dataset.nodeId;
    if (id === ROOT_ID || dragIds.includes(id)) return null;
    const node = state.nodes.find((item) => item.id === id);
    const dragged = dragIds.map((dragId) => state.nodes.find((item) => item.id === dragId)).filter(Boolean);
    if (!node || isFloating(node) || !dragged.length) return null;
    const column = getColumnKey(dragged[0]);
    if (getColumnKey(node) !== column || dragged.some((item) => getColumnKey(item) !== column)) return null;
    const bounds = element.getBoundingClientRect();
    const after = clientY > bounds.top + bounds.height / 2;
    const position = getNodePosition(state.nodes.filter((item) => !dragIds.includes(item.id)), id);
    if (!position) return null;
    const side = position.parentId === ROOT_ID ? (node.side === "left" ? "left" : "right") : null;
    return { parentId: position.parentId, index: position.index + (after ? 1 : 0), element, zone: after ? "after" : "before", side };
  }

  // Dropping a card from the tree on blank canvas on the far side of the
  // title's center line makes it a first-level card on that side; a
  // first-level card can also be reordered on its own side this way. The drop
  // height picks its place among that side's cards.
  function getSideDrop(clientX, clientY, dragIds) {
    if (!dragIds.length || dragIds.some((id) => isFloating(state.nodes.find((node) => node.id === id)))) return null;
    const rootElement = cards.querySelector(".mindmap-root");
    const rootBox = state.layout?.boxes.get(ROOT_ID);
    if (!rootElement || !rootBox) return null;
    const bounds = rootElement.getBoundingClientRect();
    const side = clientX < bounds.left + bounds.width / 2 ? "left" : "right";
    const primary = state.nodes.find((node) => node.id === dragIds[0]);
    // Only a single first-level card crosses over; within its own side a
    // drag changes its gap (or reorders it over a sibling, see getSiblingDrop).
    if (dragIds.length !== 1 || primary?.parentId || side === (primary?.side === "left" ? "left" : "right")) return null;
    const point = toMapPoint(clientX, clientY);
    const sideCards = getChildren(state.nodes, ROOT_ID)
      .filter((node) => !dragIds.includes(node.id) && (node.side === "left" ? "left" : "right") === side);
    const above = sideCards.filter((node) => {
      const box = state.layout.boxes.get(node.id);
      return box && box.y + box.height / 2 < point.y;
    });
    const anchor = above.at(-1) || null;
    const all = getChildren(state.nodes, ROOT_ID).filter((node) => !dragIds.includes(node.id));
    const index = anchor ? all.findIndex((node) => node.id === anchor.id) + 1 : (sideCards[0] ? all.findIndex((node) => node.id === sideCards[0].id) : all.length);
    return { parentId: ROOT_ID, index, side, element: rootElement, zone: "child" };
  }

  function showDropMark(target) {
    root.querySelectorAll(".drop-child, .drop-left, .drop-right").forEach((element) => element.classList.remove("drop-child", "drop-left", "drop-right"));
    dropMark.hidden = true;
    if (!target?.element) return;
    if (target.zone === "child") {
      target.element.classList.add(target.parentId === ROOT_ID && target.side ? `drop-${target.side}` : "drop-child");
      return;
    }
    const bounds = target.element.getBoundingClientRect();
    const base = root.getBoundingClientRect();
    // The line takes the color of the card it lines up with.
    dropMark.style.background = getComputedStyle(target.element).getPropertyValue("--ring").trim() || "";
    dropMark.hidden = false;
    dropMark.style.left = `${bounds.left - base.left}px`;
    dropMark.style.width = `${bounds.width}px`;
    dropMark.style.top = `${(target.zone === "before" ? bounds.top - 3 : bounds.bottom + 1) - base.top}px`;
  }

  function selectLink(childId) {
    state.selectedLinkId = childId || "";
    if (childId) {
      state.selected = new Set();
      state.primary = ROOT_ID;
      renderSelection();
    }
    links.querySelectorAll(".mindmap-link").forEach((path, index) => {
      const hit = path.nextElementSibling;
      path.classList.toggle("selected", Boolean(childId) && hit?.dataset.linkId === childId);
    });
  }

  // Dragging an area card's corner resizes its image.
  function startResize(event, nodeId) {
    const node = state.nodes.find((item) => item.id === nodeId);
    const image = cards.querySelector(`.mindmap-card[data-node-id="${CSS.escape(nodeId)}"] .mindmap-card-image`);
    if (!node || !image) return;
    event.preventDefault();
    event.stopPropagation();
    const startX = event.clientX;
    const startWidth = image.getBoundingClientRect().width / state.zoom;
    let width = startWidth;
    const maxWidth = node.video ? 960 : 640;
    // A video's player would take the pointer from the drag.
    root.classList.add("resizing");
    const move = (moveEvent) => {
      width = Math.max(60, Math.min(maxWidth, startWidth + (moveEvent.clientX - startX) / state.zoom));
      image.style.width = `${width}px`;
    };
    const up = () => {
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerup", up, true);
      root.classList.remove("resizing");
      if (Math.abs(width - startWidth) >= 2) updateNode(nodeId, { imageWidth: Math.round(width) });
    };
    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerup", up, true);
  }

  // Dragging a card's bottom-right corner sets its width (kept on the card).
  function startWidthResize(event, nodeId) {
    const node = state.nodes.find((item) => item.id === nodeId);
    const card = cards.querySelector(`.mindmap-card[data-node-id="${CSS.escape(nodeId)}"]`);
    if (!node || !card) return;
    event.preventDefault();
    event.stopPropagation();
    const startX = event.clientX;
    const startWidth = card.getBoundingClientRect().width / state.zoom;
    let width = startWidth;
    card.classList.add("sized");
    const move = (moveEvent) => {
      width = Math.max(60, Math.min(600, startWidth + (moveEvent.clientX - startX) / state.zoom));
      card.style.width = `${width}px`;
    };
    const up = () => {
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerup", up, true);
      if (Math.abs(width - startWidth) >= 2) updateNode(nodeId, { width: Math.round(width) });
      else render();
    };
    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerup", up, true);
  }

  // ---- Right-click menu on a card
  const contextMenu = el("div", "mindmap-context-menu");
  contextMenu.hidden = true;
  contextMenu.setAttribute("role", "menu");
  root.append(contextMenu);

  function isUnderline(node) {
    return state.annotations.get(node?.annotationId)?.style === "underline";
  }

  // A card's color: its highlight's (an underline is red), or for a typed
  // card the color picked for it.
  function getCardColor(node) {
    const annotation = state.annotations.get(node?.annotationId);
    if (annotation) return annotation.style === "underline" ? "red" : annotation.color || "none";
    return HIGHLIGHT_COLORS.includes(node?.color) ? node.color : "none";
  }

  // A short message at the bottom of the panel, like the Library's notices.
  let toast = null;
  let toastTimer = 0;
  function showToast(text) {
    if (!toast) {
      toast = el("div", "mindmap-toast");
      toast.setAttribute("role", "status");
      root.append(toast);
    }
    toast.textContent = text;
    toast.classList.remove("hiding");
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.classList.add("hiding");
      toastTimer = setTimeout(() => { toast.hidden = true; }, 200);
    }, 2600);
  }

  // ⌥⌘C copies a card's look (color, light background or not, dark or light,
  // handwritten or regular font); ⌘V pastes it onto the selected cards.
  let copiedFormat = null;

  function copyFormat() {
    const node = state.nodes.find((item) => item.id === state.primary) || state.nodes.find((item) => state.selected.has(item.id));
    if (!node) return;
    copiedFormat = {
      color: getCardColor(node),
      tinted: Boolean(node.tinted) && node.theme !== "dark",
      plain: Boolean(node.plain),
      theme: !node.annotationId && node.theme === "dark" ? "dark" : "light",
      handwritten: !node.annotationId && Boolean(node.handwritten)
    };
    const card = cards.querySelector(`.mindmap-card[data-node-id="${CSS.escape(node.id)}"]`);
    const paste = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent) ? "⌘V" : "Ctrl+V";
    showToast(`Style copied. Select cards and press ${paste} to paste it.`);
    card?.classList.add("format-copied");
    setTimeout(() => card?.classList.remove("format-copied"), 600);
  }

  async function pasteFormat() {
    if (!copiedFormat) return;
    const format = copiedFormat;
    const now = Date.now();
    const putNodes = [];
    const putAnnotations = [];
    for (const id of getActionIds()) {
      const node = state.nodes.find((item) => item.id === id);
      if (!node) continue;
      const next = { ...node, tinted: format.tinted, plain: format.plain };
      const annotation = state.annotations.get(node.annotationId);
      if (annotation) {
        // A highlight's card takes the color by recoloring the highlight;
        // underlines stay red, and a highlight always has some color.
        if (annotation.style !== "underline" && format.color !== "none" && annotation.color !== format.color) {
          putAnnotations.push({ ...annotation, color: format.color, updatedAt: now });
        }
      } else {
        next.color = format.color === "none" ? "" : format.color;
        next.theme = format.theme;
        next.handwritten = format.handwritten;
      }
      const changed = ["tinted", "plain", "color", "theme", "handwritten"].some((key) => (next[key] || "") !== (node[key] || ""));
      if (changed) putNodes.push({ ...next, updatedAt: now });
    }
    if (putNodes.length || putAnnotations.length) await commit({ putNodes, putAnnotations });
  }

  // Recolors cards; a card from a highlight recolors the highlight itself,
  // so the PDF changes with it. Underlines stay red.
  async function setCardsColor(targets, color) {
    const now = Date.now();
    const putNodes = [];
    const putAnnotations = [];
    for (const node of targets) {
      const annotation = state.annotations.get(node.annotationId);
      if (annotation) {
        if (annotation.style === "underline" || color === "none" || annotation.color === color) continue;
        putAnnotations.push({ ...annotation, color, updatedAt: now });
      } else if ((node.color || "none") !== color) {
        putNodes.push({ ...node, color: color === "none" ? "" : color, updatedAt: now });
      }
    }
    if (putNodes.length || putAnnotations.length) await commit({ putNodes, putAnnotations });
  }

  function hideContextMenu() {
    contextMenu.hidden = true;
  }

  function showContextMenu(nodeId, clientX, clientY) {
    const node = state.nodes.find((item) => item.id === nodeId);
    if (!node) return;
    if (!state.selected.has(nodeId)) selectOnly(nodeId);
    const hasChildren = getChildren(state.nodes, nodeId).length > 0;
    const annotation = state.annotations.get(node.annotationId);
    // Grouped: what the card says, how it shows, how it looks, where it came from.
    const groups = [
      [
        { icon: "heading", label: node.title ? "Edit title" : "Add title", run: () => startTitleEditing(nodeId) },
        node.title ? { icon: "eraser", label: "Remove title", run: () => updateNode(nodeId, { title: "" }) } : null,
        annotation?.kind === "text"
          ? { icon: "message-square-text", label: annotation.note ? "Edit comment" : "Add comment", run: () => startCommentEditing(nodeId) }
          : null,
        annotation?.kind === "area" && state.images.get(annotation.id)?.dataUrl
          ? { icon: "pen-line", label: "Draw", run: () => startMapInk(nodeId) }
          : null
      ],
      [
        node.annotationId || node.text
          ? { icon: node.folded ? "unfold-vertical" : "fold-vertical", label: node.folded ? "Unfold text" : "Fold text", run: () => updateNode(nodeId, { folded: !node.folded }) }
          : null,
        hasChildren
          ? { icon: node.collapsed ? "chevrons-up-down" : "chevrons-down-up", label: node.collapsed ? "Show cards under it" : "Hide cards under it", run: () => toggleCollapsed(nodeId) }
          : null
      ],
      // Style, for cards typed by hand.
      node.annotationId ? [] : [
        { icon: node.theme === "dark" ? "sun" : "moon", label: node.theme === "dark" ? "Light background" : "Dark background", run: () => updateNode(nodeId, node.theme === "dark" ? { theme: "light" } : { theme: "dark", tinted: false }) },
        { icon: node.handwritten ? "type" : "pen-line", label: node.handwritten ? "Regular font" : "Handwritten font", run: () => updateNode(nodeId, { handwritten: !node.handwritten }) }
      ],
      [
        state.selected.size > 1 ? { icon: "group", label: "Group (⌘G)", run: () => void groupSelected() } : null,
        node.isGroup ? { icon: "square-dashed", label: "Ungroup (⇧⌘G)", run: () => void ungroupSelected() } : null,
        Number(node.dy) || Number(node.dx) ? { icon: "rotate-ccw-clock", label: "Reset position", run: () => updateNode(nodeId, { dy: 0, dx: 0 }) } : null,
        Number(node.width) ? { icon: "rotate-ccw-clock", label: "Reset width", run: () => updateNode(nodeId, { width: 0 }) } : null,
        node.annotationId ? { icon: "external-link", label: "Go to PDF", run: () => jumpTo(nodeId) } : null
      ],
      // A subsection (or deeper) heading the section map made: the headings under it.
      String(node.sectionKey || "").includes("/")
        ? [{ icon: "list", label: "Find headings under it", run: () => mapSubheadings(nodeId) }]
        : []
    ].map((group) => group.filter(Boolean)).filter((group) => group.length);
    // First the card's color, which is its highlight's color (changing it
    // recolors the highlight in the PDF), then its style: plain, or with a
    // light background of that color. Both apply to every selected card.
    const targets = (state.selected.has(nodeId) ? [...state.selected] : [nodeId])
      .map((id) => state.nodes.find((item) => item.id === id)).filter(Boolean);
    const currentColor = getCardColor(node);
    const swatches = el("div", "mindmap-context-swatches");
    const colorName = el("div", "mindmap-context-color-name");
    colorName.textContent = getColorLabel(currentColor, state.colorLabels);
    swatches.setAttribute("role", "group");
    swatches.setAttribute("aria-label", "Card color");
    // An underline is always red; a typed card can also have no color.
    const colorChoices = isUnderline(node) ? [] : [...(node.annotationId ? [] : ["none"]), ...HIGHLIGHT_COLORS];
    for (const color of colorChoices) {
      const swatch = el("button", "mindmap-context-swatch");
      swatch.type = "button";
      swatch.dataset.color = color;
      swatch.setAttribute("aria-label", getColorLabel(color, state.colorLabels));
      // The name under the swatches says what the color pointed at means.
      swatch.addEventListener("pointerenter", () => { colorName.textContent = getColorLabel(color, state.colorLabels); });
      swatch.addEventListener("pointerleave", () => { colorName.textContent = getColorLabel(currentColor, state.colorLabels); });
      const active = currentColor === color;
      swatch.classList.toggle("active", active);
      swatch.setAttribute("aria-pressed", String(active));
      swatch.addEventListener("click", () => {
        hideContextMenu();
        setCardsColor(targets, color);
      });
      swatches.append(swatch);
    }
    const styles = el("div", "mindmap-context-styles");
    styles.setAttribute("role", "group");
    styles.setAttribute("aria-label", "Card style");
    styles.dataset.color = currentColor;
    // Default, a light background of the color, or only the text: no
    // background and no frame, as if written on the canvas.
    for (const [style, label] of [["default", "Default"], ["tinted", "Light background"], ["plain", "Text only"]]) {
      const tinted = style === "tinted";
      const plain = style === "plain";
      const option = el("button", "mindmap-context-style");
      option.type = "button";
      option.classList.toggle("tinted", tinted);
      option.classList.toggle("plain", plain);
      const current = node.plain ? "plain" : node.tinted && node.theme !== "dark" ? "tinted" : node.theme === "dark" ? "" : "default";
      const active = current === style;
      option.classList.toggle("active", active);
      option.setAttribute("aria-pressed", String(active));
      option.textContent = label;
      option.addEventListener("click", () => {
        hideContextMenu();
        const now = Date.now();
        const putNodes = targets.map((item) => ({ ...item, tinted, plain, ...((tinted || plain) && item.theme === "dark" ? { theme: "light" } : {}), updatedAt: now }));
        if (putNodes.length) commit({ putNodes });
      });
      styles.append(option);
    }
    const menuHead = colorChoices.length ? [swatches, colorName, styles] : [styles];
    openContextMenu([...menuHead, el("div", "mindmap-context-separator")], groups, clientX, clientY);
  }

  // The title's menu: its short note and its text.
  function showRootContextMenu(clientX, clientY) {
    selectOnly(ROOT_ID);
    const groups = [[
      state.inLibrary
        ? { icon: "message-square-text", label: state.shortNote ? "Edit short note" : "Add short note", run: () => startShortNoteEditing() }
        : null,
      { icon: "heading", label: "Edit title", run: () => startEditing(ROOT_ID) }
    ].filter(Boolean)];
    openContextMenu([], groups, clientX, clientY);
  }

  function openContextMenu(head, groups, clientX, clientY) {
    const elements = [...head];
    groups.forEach((group, index) => {
      if (index) elements.push(el("div", "mindmap-context-separator"));
      for (const item of group) {
        const button = el("button", "mindmap-context-item");
        button.type = "button";
        const icon = el("span", "mindmap-context-icon");
        icon.setAttribute("aria-hidden", "true");
        const url = `url("${new URL(`../assets/icons/${item.icon}.svg`, import.meta.url).href}")`;
        icon.style.maskImage = url;
        icon.style.webkitMaskImage = url;
        const label = el("span");
        label.textContent = item.label;
        button.append(icon, label);
        button.addEventListener("click", () => {
          hideContextMenu();
          item.run();
        });
        elements.push(button);
      }
    });
    contextMenu.replaceChildren(...elements);
    contextMenu.hidden = false;
    const base = root.getBoundingClientRect();
    const left = Math.min(clientX - base.left, base.width - contextMenu.offsetWidth - 6);
    const top = Math.min(clientY - base.top, base.height - contextMenu.offsetHeight - 6);
    contextMenu.style.left = `${Math.max(6, left)}px`;
    contextMenu.style.top = `${Math.max(6, top)}px`;
  }

  function startTitleEditing(nodeId, caret = "end") {
    state.shortNoteEditing = false;
    state.editingId = null;
    state.commentEditingId = "";
    state.titleEditingId = nodeId;
    state.editCaret = caret;
    render();
  }

  canvas.addEventListener("contextmenu", (event) => {
    const element = getNodeElement(event.target);
    if (!element) {
      // A blank spot: the paper's video can be embedded there.
      if (state.view !== "map" || !state.inLibrary || !state.videoUrl) return;
      event.preventDefault();
      const point = toMapPoint(event.clientX, event.clientY);
      openContextMenu([], [[{ icon: "video", label: "Add video", run: () => void addVideoCard(point.x, point.y) }]], event.clientX, event.clientY);
      return;
    }
    event.preventDefault();
    if (element.dataset.nodeId === ROOT_ID) showRootContextMenu(event.clientX, event.clientY);
    else showContextMenu(element.dataset.nodeId, event.clientX, event.clientY);
  });
  document.addEventListener("pointerdown", (event) => {
    if (!contextMenu.contains(event.target)) hideContextMenu();
    // A press off the card being drawn on puts the pen away.
    if (state.inkNodeId && !event.target.closest?.(".pt-ink-layer.writing, .pt-ink-bar")) stopMapInk();
  }, true);

  // Panning the map: the middle mouse button, or space held, drags it
  // anywhere (a trackpad scroll pans too). A plain drag on blank canvas
  // draws a selection box instead.
  let spaceHeld = false;
  let spacePanned = false;
  const marquee = el("div", "mindmap-marquee");
  marquee.hidden = true;
  root.append(marquee, lassoOverlay);

  function startPan(event) {
    event.preventDefault();
    const start = { x: event.clientX, y: event.clientY, pan: { ...state.pan } };
    root.classList.add("panning");
    const move = (moveEvent) => {
      spacePanned = true;
      state.pan = { x: start.pan.x + moveEvent.clientX - start.x, y: start.pan.y + moveEvent.clientY - start.y };
      applyTransform();
    };
    const up = () => {
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", up, true);
      root.classList.remove("panning");
    };
    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", up, true);
  }

  // Cards the box touches are selected; with shift (or ⌘/ctrl) they are
  // added to the cards already selected.
  function startMarquee(event) {
    const start = { x: event.clientX, y: event.clientY };
    const additive = event.shiftKey || event.metaKey || event.ctrlKey;
    const base = additive ? new Set(state.selected) : new Set();
    const baseStrokes = additive ? new Set(state.selectedStrokes) : new Set();
    let active = false;
    const move = (moveEvent) => {
      if (!active && Math.hypot(moveEvent.clientX - start.x, moveEvent.clientY - start.y) < DRAG_THRESHOLD) return;
      active = true;
      const box = {
        left: Math.min(start.x, moveEvent.clientX),
        right: Math.max(start.x, moveEvent.clientX),
        top: Math.min(start.y, moveEvent.clientY),
        bottom: Math.max(start.y, moveEvent.clientY)
      };
      const bounds = root.getBoundingClientRect();
      marquee.hidden = false;
      Object.assign(marquee.style, {
        left: `${box.left - bounds.left}px`,
        top: `${box.top - bounds.top}px`,
        width: `${box.right - box.left}px`,
        height: `${box.bottom - box.top}px`
      });
      const hits = [...cards.querySelectorAll(".mindmap-card:not(.mindmap-root)")].filter((card) => {
        const rect = card.getBoundingClientRect();
        return rect.right >= box.left && rect.left <= box.right && rect.bottom >= box.top && rect.top <= box.bottom;
      }).map((card) => card.dataset.nodeId);
      state.selected = new Set([...base, ...hits]);
      state.primary = hits.at(-1) || [...state.selected].at(-1) || ROOT_ID;
      // Pen strokes the box touches are selected with the cards.
      state.selectedStrokes = new Set([...baseStrokes, ...strokesInRect(box)]);
      renderSelection();
    };
    const up = () => {
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", up, true);
      marquee.hidden = true;
      // A click on blank canvas (no box drawn) selects the title, as before.
      if (!active) {
        if (!additive) selectOnly(ROOT_ID);
        return;
      }
      persistSelection();
    };
    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", up, true);
  }

  function attachPointerHandling(surface, { pannable }) {
    surface.addEventListener("pointerdown", (event) => {
      if ((event.button !== 0 && event.button !== 1) || event.target.closest("button, textarea, input")) return;
      surface.focus({ preventScroll: true });
      hideContextMenu();
      // While the pen is on, a finger pans the map; only the pencil writes.
      const fingerOnInk = event.pointerType === "touch" && event.target.closest?.(".pt-ink-layer.writing");
      if (pannable && (event.button === 1 || spaceHeld || fingerOnInk)) {
        startPan(event);
        return;
      }
      if (event.button !== 0) return;
      const linkHit = event.target.closest?.(".mindmap-link-hit");
      if (linkHit) {
        selectLink(linkHit.dataset.linkId);
        return;
      }
      if (state.selectedLinkId) selectLink("");
      const widthHandle = event.target.closest?.("[data-resize-width]");
      if (widthHandle) {
        startWidthResize(event, widthHandle.dataset.resizeWidth);
        return;
      }
      const resizeHandle = event.target.closest?.("[data-resize]");
      if (resizeHandle) {
        startResize(event, resizeHandle.dataset.resize);
        return;
      }
      // A pen stroke on the map: clicked, it is selected; dragged, it moves
      // (with the cards selected along with it).
      const strokeHitHere = pannable ? hitStroke(event.clientX, event.clientY) : null;
      if (strokeHitHere) {
        const additive = event.shiftKey || event.metaKey || event.ctrlKey;
        if (additive && state.selectedStrokes.has(strokeHitHere.id)) {
          state.selectedStrokes.delete(strokeHitHere.id);
          renderSelection();
          return;
        }
        if (!state.selectedStrokes.has(strokeHitHere.id)) selectStrokes([strokeHitHere.id], { additive });
        startStrokeDrag(event);
        return;
      }
      const element = getNodeElement(event.target);
      const start = { x: event.clientX, y: event.clientY, pan: { ...state.pan } };
      const nodeId = element ? element.dataset.nodeId : null;
      if (nodeId === null && pannable) {
        startMarquee(event);
        return;
      }
      let dragging = false;
      let dragIds = [];
      let movingIds = new Set();
      let movingElements = [];
      // Cards of floating trees move freely; cards in the paper's tree only
      // move up and down.
      let freeIds = new Set();
      let allFloating = false;
      // Cards inside a dragged frame: they go along, freely.
      let frameMemberIds = new Set();
      let frameStrokeIds = new Set();
      // The strokes that move: the selected ones and those inside dragged frames.
      const movingStrokeIds = () => new Set([...state.selectedStrokes, ...frameStrokeIds]);
      let target = null;

      const move = (moveEvent) => {
        const dx = moveEvent.clientX - start.x;
        const dy = moveEvent.clientY - start.y;
        if (!dragging && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
        if (nodeId === null) {
          if (!pannable) return;
          dragging = true;
          state.pan = { x: start.pan.x + dx, y: start.pan.y + dy };
          applyTransform();
          return;
        }
        if (nodeId === ROOT_ID) return;
        if (!dragging) {
          dragging = true;
          if (!state.selected.has(nodeId)) selectOnly(nodeId);
          dragIds = getActionIds();
          // The cards themselves (with the cards under them) follow the pointer.
          const floatingDragged = dragIds.filter((id) => isFloating(state.nodes.find((node) => node.id === id)));
          frameMemberIds = getFrameMemberIds(dragIds);
          frameStrokeIds = getFrameStrokeIds(dragIds);
          const floatingMembers = [...frameMemberIds].filter((id) => isFloating(state.nodes.find((node) => node.id === id)));
          freeIds = new Set(collectDeletion(state.nodes, [...floatingDragged, ...floatingMembers]).nodeIds);
          frameMemberIds.forEach((id) => freeIds.add(id));
          // A floating card brings its little tree along; a card in the paper's
          // tree moves alone (every selected card, even one under another).
          movingIds = new Set([...freeIds, ...[...state.selected].filter((id) => !isFloating(state.nodes.find((node) => node.id === id)) && !freeIds.has(id))]);
          allFloating = floatingDragged.length === dragIds.length;
          movingElements = [...cards.querySelectorAll(".mindmap-card")].filter((card) => movingIds.has(card.dataset.nodeId));
          movingElements.forEach((card) => card.classList.add("moving"));
          root.classList.add("dragging");
        }
        lastPointer = { x: moveEvent.clientX, y: moveEvent.clientY, alt: moveEvent.altKey, shift: moveEvent.shiftKey };
        followPointer();
        // Near the canvas edge the map scrolls, so there is always room to drop.
        const bounds = canvas.getBoundingClientRect();
        const edge = 32;
        autoPan = {
          x: moveEvent.clientX < bounds.left + edge ? 1 : moveEvent.clientX > bounds.right - edge ? -1 : 0,
          y: moveEvent.clientY < bounds.top + edge ? 1 : moveEvent.clientY > bounds.bottom - edge ? -1 : 0
        };
        if ((autoPan.x || autoPan.y) && !autoPanFrame) autoPanFrame = requestAnimationFrame(stepAutoPan);
      };
      let lastPointer = null;
      let autoPan = { x: 0, y: 0 };
      let autoPanFrame = 0;
      // How far the map has scrolled under the dragged cards since the drag began.
      let panShift = { x: 0, y: 0 };
      const followPointer = () => {
        if (!lastPointer) return;
        const dx = lastPointer.x - start.x - panShift.x;
        const dy = lastPointer.y - start.y - panShift.y;
        // With Shift (moving a card to a new parent) tree cards follow sideways too.
        const offsetOf = (id) => ({ x: freeIds.has(id) || lastPointer.shift ? dx / state.zoom : 0, y: dy / state.zoom });
        movingElements.forEach((card) => {
          const offset = offsetOf(card.dataset.nodeId);
          card.style.transform = `translate(${offset.x}px, ${offset.y}px)`;
        });
        redrawLinksForMove(movingIds, offsetOf);
        showStrokeShift(movingStrokeIds(), dx / state.zoom, dy / state.zoom);
        // A frame only moves (with its cards); it does not join another card.
        target = frameMemberIds.size || frameStrokeIds.size || dragIds.some((id) => isFrameGroup(state.nodes.find((node) => node.id === id)))
          ? { zone: "canvas", element: null }
          : getDragTarget(lastPointer.x, lastPointer.y, dragIds, allFloating, lastPointer.alt, lastPointer.shift);
        showDropMark(target);
        // The dragged cards show they are about to join the card under them.
        const joining = target?.zone === "child" && target.element;
        movingElements.forEach((card) => {
          card.classList.toggle("joining", Boolean(joining));
          if (joining) card.style.setProperty("--join-ring", getComputedStyle(target.element).getPropertyValue("--ring").trim());
        });
      };
      const stepAutoPan = () => {
        autoPanFrame = 0;
        if (!dragging || (!autoPan.x && !autoPan.y)) return;
        const step = 9;
        state.pan = { x: state.pan.x + autoPan.x * step, y: state.pan.y + autoPan.y * step };
        panShift = { x: panShift.x + autoPan.x * step, y: panShift.y + autoPan.y * step };
        applyTransform();
        followPointer();
        autoPanFrame = requestAnimationFrame(stepAutoPan);
      };
      const up = (upEvent) => {
        window.removeEventListener("pointermove", move, true);
        window.removeEventListener("pointerup", up, true);
        window.removeEventListener("pointercancel", up, true);
        if (autoPanFrame) cancelAnimationFrame(autoPanFrame);
        autoPan = { x: 0, y: 0 };
        root.classList.remove("dragging");
        showDropMark(null);
        if (dragging) {
          const settle = () => {
            movingElements.forEach((card) => {
              card.style.transform = "";
              card.classList.remove("moving", "joining");
            });
            redrawLinksForMove(movingIds, () => ({ x: 0, y: 0 }));
            showStrokeShift(movingStrokeIds(), 0, 0);
          };
          if (nodeId === null) return;
          if (!target || upEvent.type === "pointercancel") return settle();
          if (target.zone === "canvas") {
            // Floating cards move where they were dropped; cards in the tree
            // keep the height they were dragged to, in their own column.
            const dx = (lastPointer.x - start.x - panShift.x) / state.zoom;
            const dy = (lastPointer.y - start.y - panShift.y) / state.zoom;
            const free = Boolean(lastPointer.shift);
            if (Math.hypot(allFloating || free || frameMemberIds.size || movingStrokeIds().size ? dx : 0, dy) < 2) return settle();
            moveDraggedCards(dragIds, dx, dy, { strokeIds: movingStrokeIds(), free, memberIds: frameMemberIds });
          } else {
            // The moved card is kept in view (say, after crossing to the other side).
            moveCards(dragIds, target.parentId, target.index, target.side).then(() => revealNode(nodeId));
          }
          return;
        }
        if (nodeId === null) {
          selectOnly(ROOT_ID);
        } else if (upEvent.shiftKey || upEvent.metaKey || upEvent.ctrlKey) {
          toggleSelected(nodeId);
        } else {
          selectOnly(nodeId);
        }
      };
      window.addEventListener("pointermove", move, true);
      window.addEventListener("pointerup", up, true);
      window.addEventListener("pointercancel", up, true);
    });

    surface.addEventListener("dblclick", (event) => {
      if (event.target.closest("button, textarea, [data-edit-key]")) return;
      const element = getNodeElement(event.target);
      if (!element) {
        // A blank spot: a new card floats there.
        const point = toMapPoint(event.clientX, event.clientY);
        // Written straight on the canvas: no background, handwritten.
        addFloatingCard(point.x, point.y - 14, { style: { plain: true, handwritten: true } });
        return;
      }
      const nodeId = element.dataset.nodeId;
      const node = state.nodes.find((item) => item.id === nodeId);
      const caret = { x: event.clientX, y: event.clientY };
      // The title is edited where it is double-clicked. A card made from a
      // highlight or underline goes to its place in the PDF; a typed card's
      // text is edited in place.
      if (nodeId === ROOT_ID && event.target.closest("[data-root-note]")) startShortNoteEditing(caret);
      else if (event.target.closest(".mindmap-card-header") && nodeId !== ROOT_ID) startTitleEditing(nodeId, caret);
      else if (node?.annotationId) jumpTo(nodeId);
      else startEditing(nodeId, { caret });
    });

    // A highlight dragged out of the Reader lands where it is dropped.
    surface.addEventListener("dragover", (event) => {
      if (!event.dataTransfer?.types.includes(ANNOTATION_DRAG_TYPE) || !state.inLibrary) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      showDropMark(getDropTarget(event.clientX, event.clientY));
    });
    surface.addEventListener("dragleave", (event) => {
      if (!surface.contains(event.relatedTarget)) showDropMark(null);
    });
    surface.addEventListener("drop", (event) => {
      const raw = event.dataTransfer?.getData(ANNOTATION_DRAG_TYPE);
      showDropMark(null);
      if (!raw || !state.inLibrary) return;
      event.preventDefault();
      let data = null;
      try {
        data = JSON.parse(raw);
      } catch {
        return;
      }
      const target = getDropTarget(event.clientX, event.clientY) || { parentId: state.primary, index: null };
      placeAnnotation(data.annotationId, target);
    });

    surface.addEventListener("keydown", handleKeydown);
  }

  // Puts a highlight's card where it was dropped (in the tree, or floating on
  // the canvas), making the card if it has none yet.
  async function placeAnnotation(annotationId, target) {
    await load({ keepHistory: false });
    if (!state.annotations.has(annotationId)) return;
    const existing = state.nodes.find((node) => node.annotationId === annotationId);
    if (target.zone === "canvas") {
      if (existing) {
        await floatCards([existing.id], target.x, target.y);
        selectOnly(existing.id);
      } else {
        await addFloatingCard(target.x, target.y, { annotationId });
      }
      return;
    }
    const { parentId, index, side = null } = target;
    if (existing) {
      if (existing.id === parentId || collectDeletion(state.nodes, [existing.id]).nodeIds.includes(parentId)) return;
      await moveCards([existing.id], parentId, index, side);
      selectOnly(existing.id);
    } else {
      await addCard("child", { annotationId, parentId, index, side });
    }
  }

  // A trackpad pinch arrives as ctrl + small pixel deltas and keeps the
  // original rate. A mouse wheel (⌘ or ctrl held) sends line/page steps or
  // ~100px per notch, which at that rate jumps ~2.7x per notch; it is
  // capped so one notch zooms about 10%.
  function wheelZoomFactor(event) {
    const delta = event.deltaMode === 1 ? event.deltaY * 33
      : event.deltaMode === 2 ? event.deltaY * 100
        : event.deltaY;
    const isPinch = event.ctrlKey && !event.metaKey && event.deltaMode === 0 && Math.abs(delta) < 50;
    if (isPinch) return Math.exp(-delta * 0.01);
    return Math.exp(-Math.max(-100, Math.min(100, delta)) * 0.001);
  }

  canvas.addEventListener("wheel", (event) => {
    event.preventDefault();
    if (event.ctrlKey || event.metaKey) {
      const bounds = canvas.getBoundingClientRect();
      const px = event.clientX - bounds.left;
      const py = event.clientY - bounds.top;
      const zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, state.zoom * wheelZoomFactor(event)));
      // Zoom around the pointer.
      state.pan = {
        x: px - ((px - state.pan.x) / state.zoom) * zoom,
        y: py - ((py - state.pan.y) / state.zoom) * zoom
      };
      state.zoom = zoom;
    } else {
      state.pan = { x: state.pan.x - event.deltaX, y: state.pan.y - event.deltaY };
    }
    applyTransform();
  }, { passive: false });

  // ------------------------------------------------------------ keyboard

  // The first-level card a card hangs from, whose side it grows to.
  function isOnLeftSide(nodeId) {
    let node = state.nodes.find((item) => item.id === nodeId);
    const seen = new Set();
    while (node?.parentId && !seen.has(node.id)) {
      seen.add(node.id);
      node = state.nodes.find((item) => item.id === node.parentId);
    }
    return Boolean(node && !isFloating(node) && node.side === "left");
  }

  function moveSelection(direction) {
    const firstLevel = getChildren(state.nodes, ROOT_ID);
    if (state.primary === ROOT_ID) {
      // From the title, left and right step into that side.
      const wanted = direction === "left" ? "left" : "right";
      const first = firstLevel.find((node) => (node.side === "left" ? "left" : "right") === wanted);
      if ((direction === "left" || direction === "right" || direction === "down") && first) {
        selectOnly(first.id);
        revealNode(first.id);
      }
      return;
    }
    // On the left side, "away from the title" is left.
    if (isOnLeftSide(state.primary) && (direction === "left" || direction === "right")) {
      direction = direction === "left" ? "right" : "left";
    }
    const position = getNodePosition(state.nodes, state.primary);
    if (!position) return;
    let next = null;
    // A floating card has no siblings or parent to step to.
    if (position.parentId === FLOATING_KEY && direction !== "right") return;
    // First-level cards step up and down among those on their own side.
    const sideOf = (node) => (node.side === "left" ? "left" : "right");
    const current = state.nodes.find((item) => item.id === state.primary);
    const siblings = position.parentId === ROOT_ID
      ? position.siblings.filter((node) => sideOf(node) === sideOf(current))
      : position.siblings;
    const index = siblings.findIndex((node) => node.id === state.primary);
    if (direction === "up") next = siblings[index - 1]?.id;
    else if (direction === "down") next = siblings[index + 1]?.id;
    else if (direction === "left") next = position.parentId;
    else if (direction === "right") {
      const node = state.nodes.find((item) => item.id === state.primary);
      if (node?.collapsed) return toggleCollapsed(node.id);
      next = getChildren(state.nodes, state.primary)[0]?.id;
    }
    if (next === undefined || next === null) return;
    selectOnly(next);
    revealNode(next);
  }

  function handleKeydown(event) {
    if (event.target.closest("textarea, input") || event.isComposing) return;
    const modifier = event.metaKey || event.ctrlKey;
    if (modifier && event.key.toLowerCase() === "z") {
      event.preventDefault();
      if (event.shiftKey) redo();
      else undo();
      return;
    }
    // event.code, since Option changes the letter a key types on a Mac.
    if (modifier && event.altKey && event.code === "KeyC") {
      event.preventDefault();
      copyFormat();
      return;
    }
    if (modifier && event.code === "KeyV" && copiedFormat) {
      event.preventDefault();
      pasteFormat();
      return;
    }
    if (modifier && !event.altKey && event.code === "KeyG") {
      event.preventDefault();
      if (event.shiftKey) void ungroupSelected();
      else void groupSelected();
      return;
    }
    if (modifier || event.altKey) return;
    const arrows = { ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right" };
    if (arrows[event.key]) {
      event.preventDefault();
      moveSelection(arrows[event.key]);
    } else if (event.key === "Tab") {
      event.preventDefault();
      addCard("child");
    } else if (event.key === "Enter") {
      event.preventDefault();
      // Several selected cards go to the AI chat as quotes.
      if (state.selected.size > 1) askAboutSelectedCards();
      else if (state.primary === ROOT_ID) addCard("child");
      else addCard("sibling");
    } else if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      if (event.repeat) return;
      if (state.selectedLinkId) disconnectLink(state.selectedLinkId);
      else if (state.selectedStrokes.size) deleteSelectedWithStrokes();
      else deleteSelected();
    } else if (event.key === "Escape") {
      hideContextMenu();
      stopMapInk();
      stopCanvasPen();
      selectLink("");
    } else if (event.key === " ") {
      // Held, space turns a drag into panning; tapped, it folds the card
      // (on release, so a pan does not also fold it).
      event.preventDefault();
      if (!event.repeat) {
        spaceHeld = true;
        spacePanned = false;
        root.classList.add("space-pan");
      }
    } else if (event.key === "p" || event.key === "P") {
      // P takes out the pen kit (Esc puts it away).
      event.preventDefault();
      if (!event.repeat) startCanvasPen();
    } else if (event.key === "F2") {
      event.preventDefault();
      startEditing(state.primary);
    }
  }

  attachPointerHandling(canvas, { pannable: true });
  const releaseSpace = () => {
    spaceHeld = false;
    root.classList.remove("space-pan");
  };
  canvas.addEventListener("keyup", (event) => {
    if (event.key !== " " || !spaceHeld) return;
    const fold = !spacePanned && state.primary !== ROOT_ID;
    releaseSpace();
    if (fold) toggleCollapsed(state.primary);
  });
  canvas.addEventListener("blur", releaseSpace);
  window.addEventListener("blur", releaseSpace);
  // Backspace/Delete (and ⌥⌘C / ⌘V for a card's look) act on what is
  // selected on the map wherever the focus went (a toolbar button, the pen
  // kit, the page around the panel), as long as the last click was on the
  // map and no text is being typed.
  let lastPressInMap = false;
  document.addEventListener("pointerdown", (event) => {
    lastPressInMap = root.contains(event.target);
  }, true);
  document.addEventListener("keydown", (event) => {
    const modifier = event.metaKey || event.ctrlKey;
    const formatKey = modifier && ((event.altKey && event.code === "KeyC") || (event.code === "KeyV" && copiedFormat) || (!event.altKey && event.code === "KeyG"));
    const typing = event.target?.closest?.("textarea, input, select, [contenteditable]:not([contenteditable='false'])");
    // Esc puts the pen kit away wherever the focus is (say, on its own bar).
    if (event.key === "Escape" && canvasPen && !typing && event.target !== canvas) {
      stopCanvasPen();
      return;
    }
    const penKey = (event.key === "p" || event.key === "P") && !modifier && !event.altKey;
    if (penKey && !event.defaultPrevented && !typing && event.target !== canvas && state.visible && state.view === "map" && lastPressInMap) {
      event.preventDefault();
      if (!event.repeat) startCanvasPen();
      return;
    }
    if (event.key !== "Backspace" && event.key !== "Delete" && !formatKey) return;
    if (event.defaultPrevented || event.target === canvas || event.isComposing) return;
    if (!state.visible || state.view !== "map" || !lastPressInMap) return;
    const target = event.target;
    if (target?.closest?.("textarea, input, select, [contenteditable]:not([contenteditable='false'])")) return;
    if (!state.selectedLinkId && !state.selectedStrokes.size && ![...state.selected].some((id) => id !== ROOT_ID)) return;
    handleKeydown(event);
  });

  // The short note can be changed in the Library (another tab): coming back
  // to this page picks the new one up.
  const refreshShortNote = async () => {
    if (!state.documentKey || !state.inLibrary || state.shortNoteEditing || document.hidden) return;
    const documentKey = state.documentKey;
    state.videoUrl = await getLibraryPaperVideoUrl(documentKey).catch(() => state.videoUrl);
    const note = await getLibraryPaperShortNote(documentKey).catch(() => state.shortNote);
    if (documentKey !== state.documentKey || state.shortNoteEditing || note === state.shortNote) return;
    state.shortNote = note;
    if (state.view === "map") render();
  };
  window.addEventListener("focus", () => void refreshShortNote());
  document.addEventListener("visibilitychange", () => void refreshShortNote());

  // An image pasted while the map is in use lands on the canvas as a card,
  // at the pointer (or the middle of the view). It is scaled down to keep
  // the synced map small.
  let lastCanvasPointer = null;
  canvas.addEventListener("pointermove", (event) => { lastCanvasPointer = { x: event.clientX, y: event.clientY }; });
  document.addEventListener("paste", (event) => {
    if (!state.visible || state.view !== "map" || !state.inLibrary || !lastPressInMap) return;
    if (event.target?.closest?.("textarea, input, select, [contenteditable]:not([contenteditable='false'])")) return;
    const file = [...(event.clipboardData?.items || [])].find((item) => item.kind === "file" && item.type.startsWith("image/"))?.getAsFile();
    if (!file) return;
    event.preventDefault();
    void pasteImage(file);
  });

  async function pasteImage(file) {
    try {
      const image = await shrinkImage(file, 900);
      const bounds = canvas.getBoundingClientRect();
      const inside = lastCanvasPointer && lastCanvasPointer.x >= bounds.left && lastCanvasPointer.x <= bounds.right &&
        lastCanvasPointer.y >= bounds.top && lastCanvasPointer.y <= bounds.bottom;
      const point = toMapPoint(inside ? lastCanvasPointer.x : bounds.left + bounds.width / 2, inside ? lastCanvasPointer.y : bounds.top + bounds.height / 2);
      const width = Math.min(260, image.width);
      const node = {
        ...createFloatingNode({ documentKey: state.documentKey, x: point.x - width / 2, y: point.y - (image.height * width / image.width) / 2 }),
        image,
        imageWidth: width
      };
      await commit({ putNodes: [node] }, { select: node.id });
    } catch (error) {
      onError?.(error);
    }
  }

  // A picture file as a data URL no wider or taller than `max` pixels.
  async function shrinkImage(file, max) {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, max / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvasElement = document.createElement("canvas");
    canvasElement.width = width;
    canvasElement.height = height;
    const context = canvasElement.getContext("2d");
    context.fillStyle = "#fff";
    context.fillRect(0, 0, width, height);
    context.drawImage(bitmap, 0, 0, width, height);
    bitmap.close?.();
    const type = file.type === "image/png" ? "image/png" : "image/jpeg";
    let dataUrl = canvasElement.toDataURL(type, 0.86);
    // A large PNG (a photo, say) is smaller as a JPEG.
    if (type === "image/png" && dataUrl.length > 400000) dataUrl = canvasElement.toDataURL("image/jpeg", 0.86);
    return { dataUrl, width, height };
  }

  // Cmd/Ctrl+Z works anywhere in the panel, not only on the focused canvas.
  root.addEventListener("keydown", (event) => {
    if (event.target === canvas || event.target.closest("textarea, input")) return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z") handleKeydown(event);
  });

  chrome.storage.local.get(TO_READ_REFERENCES_KEY).then((stored) => {
    state.toReadRefs = listCheckedReferences(stored?.[TO_READ_REFERENCES_KEY]);
    if (state.view === "kanban") render();
  }).catch(() => {});
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes[TO_READ_REFERENCES_KEY]) return;
    state.toReadRefs = listCheckedReferences(changes[TO_READ_REFERENCES_KEY].newValue);
    if (state.view === "kanban") render();
  });
  chrome.storage.local.get(TO_READ_PUSHED_KEY).then((stored) => {
    state.pushed = new Set(Object.keys(stored?.[TO_READ_PUSHED_KEY] || {}));
    if (state.view === "kanban") render();
  }).catch(() => {});
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes[TO_READ_PUSHED_KEY]) return;
    state.pushed = new Set(Object.keys(changes[TO_READ_PUSHED_KEY].newValue || {}));
    if (state.view === "kanban") render();
  });

  chrome.storage.local.get([VIEW_KEY, KANBAN_ORDER_KEY, KANBAN_DISPLAY_KEY]).then((stored) => {
    const display = stored?.[KANBAN_DISPLAY_KEY];
    // Both show unless turned off.
    state.kanbanDisplay = { titles: display?.titles !== false, comments: display?.comments !== false };
    const order = Array.isArray(stored?.[KANBAN_ORDER_KEY]) ? stored[KANBAN_ORDER_KEY] : [];
    // Columns missing from a saved order keep their default place at the end.
    state.kanbanOrder = [...order.filter((id) => KANBAN_COLUMNS.some((column) => column.id === id)),
      ...KANBAN_COLUMNS.map((column) => column.id).filter((id) => !order.includes(id))];
    if (stored?.[VIEW_KEY] === "kanban") state.view = "kanban";
    render();
  }).catch(() => {});

  // ------------------------------------------------------------ outside world

  async function handleMessage(message) {
    if (!state.documentKey) return;
    if (message?.type === "GOOGLE_SYNC_APPLIED") {
      await load({ keepHistory: false });
      return;
    }
    if (message?.documentKey !== state.documentKey) return;
    if (message.type === MessageType.READER_NOTES_CHANGED && message.source !== "panel") {
      await load({ external: true });
    } else if (message.type === MessageType.READER_ANNOTATION_FOCUSED) {
      await load({ external: true });
      if (message.addCard && !state.nodes.some((node) => node.annotationId === message.annotationId)) {
        onRequestShow?.();
        await addCard("child", { annotationId: message.annotationId });
        return;
      }
      const node = state.nodes.find((item) => item.annotationId === message.annotationId);
      if (!node) return;
      // A new highlight keeps its parent selected, so a run of highlights lands
      // under the same card; a click on an existing highlight selects its card.
      if (!message.created) {
        onRequestShow?.();
        selectOnly(node.id);
      }
      revealNode(node.id);
    }
  }

  return {
    handleMessage,
    // `document`: { documentKey, title, inLibrary } or null.
    async setDocument(document) {
      const nextKey = document?.documentKey || "";
      const changed = nextKey !== state.documentKey;
      state.documentKey = nextKey;
      state.title = document?.title || "";
      state.inLibrary = Boolean(document?.inLibrary);
      if (changed) {
        stopCanvasPen();
        state.mapInk = [];
        state.nodes = [];
        state.annotations = new Map();
        state.images = new Map();
        state.selected = new Set();
        state.primary = ROOT_ID;
        state.editingId = null;
        state.shortNoteEditing = false;
        state.shortNote = "";
        state.undo = [];
        state.redo = [];
        state.centered = false;
        state.rootAnchorY = null;
        state.loaded = false;
        state.zoom = 1;
        persistSelection();
      }
      if (nextKey) await load({ keepHistory: false });
      else render();
    },
    setVisible(visible) {
      state.visible = visible;
      if (visible) render();
    },
    isVisible: () => state.visible
  };
}
