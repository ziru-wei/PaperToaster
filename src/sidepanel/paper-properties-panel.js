// The paper's properties at the top of the note panel, listed like a Notion
// page: one row per property (icon, name, value). Rows can be hidden and
// added back ("+ Add a property"); which ones show is a synced setting.
// Under the rows, the paper's video plays when it has one.

import { notifyLibraryPaperActivityChanged } from "./paper-actions-controller.js";
import {
  getLibraryPaperSummary,
  listLibraryPaperGroups,
  setLibraryPaperColumnValues,
  setLibraryPaperLabels,
  setLibraryPaperStarred,
  setLibraryPaperVideoUrl
} from "../storage/library-store.js";
import {
  LABEL_COLUMN_TYPE,
  MAX_TEXT_COLUMN_CHARS,
  getCheckboxStoredValues,
  getPaperCheckbox,
  getPaperLabels,
  getPaperText,
  normalizeLabelColumns,
  readLabelColumns,
  withLabelTone,
  withTonesForNewLabels,
  writeLabelColumns
} from "../storage/label-columns.js";
import {
  createPaperCheckboxControl,
  createPaperLabelControl,
  createPaperTextControl,
  getPaperLabelOptions
} from "../components/paper-label-control.js";
import { PAPER_METADATA_STORE, openPaperDatabase, requestToPromise } from "../storage/paper-database.js";
import { createVideoEmbed, normalizePaperVideoUrl } from "../shared/video-embed.js";
import { abbreviateVenue } from "../dashboard/venue-abbreviation.js";
import { attachShortNoteEditor } from "../dashboard/short-note-editor.js";

export const NOTE_PANEL_PROPERTIES_KEY = "notePanelPropertiesV1";

// Label columns join as "column:<id>" after the bibliographic rows.
const FIXED_PROPERTIES = [
  { id: "shortNote", label: "Short note", icon: "sticky-note" },
  { id: "authors", label: "Authors", icon: "users" },
  { id: "year", label: "Year", icon: "calendar" },
  { id: "venue", label: "Venue", icon: "landmark" },
  { id: "citations", label: "Citations", icon: "quote" },
  { id: "columns" },
  { id: "star", label: "Star", icon: "star-outline" },
  { id: "video", label: "Video", icon: "video" },
  { id: "source", label: "Source", icon: "external-link" },
  { id: "doi", label: "DOI", icon: "external-link" },
  { id: "added", label: "Added", icon: "calendar-plus" },
  { id: "messages", label: "Messages", icon: "messages-square" },
  { id: "pages", label: "Pages", icon: "book-open" }
];
const DEFAULT_HIDDEN = ["star", "source", "doi", "added", "messages", "pages"];

const panels = new Set();
const cache = new Map();
let visibility = null;

// `documentKey`: the paper shown. Returns the panel element, filled from the
// last known values right away and refreshed from storage.
// `shortNote` / `onShortNoteCommit(text)`: the short note row, saved by the
// notebook's owner like the rest of the paper's note.
export function createPaperPropertiesPanel({ documentKey, shortNote = "", onShortNoteCommit, onError } = {}) {
  const panel = document.createElement("div");
  panel.className = "note-properties";
  panel.setAttribute("aria-label", "Paper properties");
  if (!documentKey) {
    panel.hidden = true;
    return panel;
  }
  // Panels dropped by an earlier render of the notebook are let go.
  for (const old of [...panels]) if (old.loaded && !old.panel.isConnected) panels.delete(old);
  const entry = { panel, documentKey, shortNote, onShortNoteCommit, onError, menuOpen: false, loaded: false };
  panels.add(entry);
  if (cache.has(documentKey)) renderPanel(entry);
  void reload(entry);
  return panel;
}

// The short note changed elsewhere: show it unless it is being typed in.
export function updatePanelShortNote(container, shortNote) {
  for (const entry of panels) {
    if (!container.contains(entry.panel) || entry.shortNote === shortNote) continue;
    entry.shortNote = shortNote;
    renderPanel(entry);
  }
}

// Called when the paper changed elsewhere (the Library, another view).
export function refreshPaperPropertiesPanels(documentKey = "") {
  for (const entry of [...panels]) {
    if (!documentKey || entry.documentKey === documentKey) void reload(entry);
  }
}

async function reload(entry) {
  try {
    const data = await loadPaperData(entry.documentKey);
    cache.set(entry.documentKey, data);
    entry.loaded = true;
    if (!visibility) visibility = normalizeVisibility((await chrome.storage.local.get(NOTE_PANEL_PROPERTIES_KEY))[NOTE_PANEL_PROPERTIES_KEY]);
    renderPanel(entry);
  } catch (error) {
    console.debug("[Paper Toaster] Could not load paper properties", error);
  }
}

async function loadPaperData(documentKey) {
  const paper = await getLibraryPaperSummary(documentKey);
  const scope = paper?.archivedAt ? "archive" : "board";
  const db = await openPaperDatabase();
  const [papers, settings, metadata] = await Promise.all([
    listLibraryPaperGroups({ scope }).catch(() => []),
    readLabelColumns().catch(() => normalizeLabelColumns()),
    requestToPromise(db.transaction(PAPER_METADATA_STORE, "readonly").objectStore(PAPER_METADATA_STORE).get(documentKey)).catch(() => null)
  ]);
  return { paper, papers, settings, metadata, scope };
}

function normalizeVisibility(value) {
  const hidden = Array.isArray(value?.hidden) ? value.hidden.map(String) : DEFAULT_HIDDEN;
  const shown = Array.isArray(value?.shown) ? value.shown.map(String) : [];
  return { hidden: [...new Set(hidden)], shown: [...new Set(shown)], updatedAt: Number(value?.updatedAt) || 0 };
}

// A property shows unless hidden. Label columns added later show by default.
const isShown = (id) => !visibility?.hidden.includes(id);

async function setShown(id, shown) {
  const current = visibility || normalizeVisibility(null);
  visibility = {
    hidden: shown ? current.hidden.filter((item) => item !== id) : [...new Set([...current.hidden, id])],
    shown: shown ? [...new Set([...current.shown, id])] : current.shown.filter((item) => item !== id),
    updatedAt: Date.now()
  };
  for (const entry of panels) renderPanel(entry);
  await chrome.storage.local.set({ [NOTE_PANEL_PROPERTIES_KEY]: visibility });
}

// The choice syncs between devices: take it up when it changes.
chrome.storage?.onChanged?.addListener((changes, area) => {
  if (area !== "local" || !changes[NOTE_PANEL_PROPERTIES_KEY]) return;
  visibility = normalizeVisibility(changes[NOTE_PANEL_PROPERTIES_KEY].newValue);
  for (const entry of panels) renderPanel(entry);
});

function getProperties(data) {
  return FIXED_PROPERTIES.flatMap((property) => {
    if (property.id !== "columns") return [property];
    return (data.settings?.columns || []).map((column) => ({
      id: `column:${column.id}`,
      label: column.name || "Label",
      icon: column.type === LABEL_COLUMN_TYPE.CHECKBOX ? "square-check" : column.type === LABEL_COLUMN_TYPE.TEXT ? "type" : "tag",
      column
    }));
  });
}

function renderPanel(entry) {
  const { panel, documentKey } = entry;
  const data = cache.get(documentKey);
  if (!data?.paper) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;
  // A row being typed in keeps its caret: wait for it to finish.
  if (panel.querySelector(".note-property-input, .paper-short-note-editable.editing")) return;
  const properties = getProperties(data);
  const rows = properties.filter((property) => isShown(property.id)).map((property) => createRow(entry, data, property));
  const hidden = properties.filter((property) => !isShown(property.id));
  const footer = document.createElement("div");
  footer.className = "note-properties-footer";
  if (hidden.length) footer.append(createAddButton(entry, hidden));
  const video = normalizePaperVideoUrl(data.paper.videoUrl) && isShown("video") ? createVideoEmbed(data.paper.videoUrl, { className: "note-properties-video" }) : null;
  panel.replaceChildren(...rows, footer, ...(video ? [video] : []));
}

function createIcon(name, className = "note-property-icon") {
  const icon = document.createElement("span");
  icon.className = `icon-mask ${className}`;
  icon.setAttribute("aria-hidden", "true");
  const url = `url("${new URL(`../assets/icons/${name}.svg`, import.meta.url).href}")`;
  icon.style.maskImage = url;
  icon.style.webkitMaskImage = url;
  return icon;
}

function createRow(entry, data, property) {
  const row = document.createElement("div");
  row.className = "note-property";
  row.dataset.propertyId = property.id;
  const name = document.createElement("div");
  name.className = "note-property-name";
  const label = document.createElement("span");
  label.className = "note-property-label";
  label.textContent = property.label;
  name.append(createIcon(property.icon), label);
  const value = document.createElement("div");
  value.className = "note-property-value";
  fillValue(entry, data, property, value);
  const hide = document.createElement("button");
  hide.type = "button";
  hide.className = "note-property-hide";
  hide.setAttribute("aria-label", `Hide ${property.label}`);
  hide.append(createIcon("eye-closed", "note-property-hide-icon"));
  hide.addEventListener("click", (event) => {
    event.stopPropagation();
    void setShown(property.id, false);
  });
  row.append(name, value, hide);
  return row;
}

function setEmpty(value, text = "Empty") {
  value.classList.add("empty");
  value.textContent = text;
}

function fillValue(entry, data, property, value) {
  const { paper, metadata } = data;
  const text = (content) => (content ? (value.textContent = content) : setEmpty(value));
  switch (property.id) {
    case "shortNote":
      return fillShortNote(entry, value);
    case "authors":
      return text((metadata?.authors || []).filter(Boolean).join(", "));
    case "year":
      return text(metadata?.year ? String(metadata.year) : "");
    case "venue": {
      const venue = String(metadata?.venue || "");
      text(abbreviateVenue(venue) || venue);
      if (venue && abbreviateVenue(venue) !== venue) value.setAttribute("aria-label", venue);
      return;
    }
    case "citations":
      return text(Number.isFinite(metadata?.citationCount) ? metadata.citationCount.toLocaleString() : "");
    case "star":
      return value.append(createStarToggle(entry, data));
    case "video":
      return fillEditableLink(entry, data, value);
    case "source":
      return paper.canonicalUrl ? value.append(createLink(paper.canonicalUrl, paper.domain || paper.canonicalUrl)) : setEmpty(value);
    case "doi":
      return metadata?.doi ? value.append(createLink(`https://doi.org/${metadata.doi}`, metadata.doi)) : setEmpty(value);
    case "added":
      return text(paper.parsedAt ? new Date(paper.parsedAt).toLocaleDateString([], { year: "numeric", month: "short", day: "numeric" }) : "");
    case "messages":
      return text(String(Number(paper.messageCount) || 0));
    case "pages":
      return text(paper.pageCount ? String(paper.pageCount) : "");
    default:
      if (property.column) return value.append(createColumnControl(entry, data, property.column));
      return setEmpty(value);
  }
}

// Edited in place with the Library's editor: Enter saves, Shift+Enter adds a
// line, "- " makes a bullet, Tab nests it.
function fillShortNote(entry, value) {
  value.classList.add("editable", "note-property-short-note");
  const text = document.createElement("span");
  text.className = "note-property-short-note-text";
  value.append(text);
  const editor = attachShortNoteEditor(text, {
    value: entry.shortNote,
    placeholder: "Add a short note",
    maxLength: 500,
    onSave: (next) => {
      entry.shortNote = next;
      return entry.onShortNoteCommit?.(next);
    }
  });
  // A click anywhere in the value edits, not only on the text.
  value.addEventListener("click", (event) => {
    if (event.target === text || editor.isEditing()) return;
    editor.startEditing();
  });
}

function createLink(href, label) {
  const link = document.createElement("a");
  link.className = "note-property-link";
  link.href = href;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.textContent = label;
  return link;
}

function createStarToggle(entry, data) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "note-property-star";
  const starred = Boolean(data.paper.isStarred);
  button.classList.toggle("starred", starred);
  button.setAttribute("aria-pressed", String(starred));
  button.setAttribute("aria-label", starred ? "Unstar paper" : "Star paper");
  button.append(createIcon(starred ? "star" : "star-outline", "note-property-star-icon"));
  button.disabled = Boolean(data.paper.archivedAt);
  button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      await setLibraryPaperStarred(entry.documentKey, !starred, { canonicalUrl: data.paper.canonicalUrl, title: data.paper.title });
      notifyLibraryPaperActivityChanged(entry.documentKey);
      refreshPaperPropertiesPanels(entry.documentKey);
    } catch (error) {
      entry.onError?.(error);
      button.disabled = false;
    }
  });
  return button;
}

// The video link: shown as a link, edited in place on click.
function fillEditableLink(entry, data, value) {
  const href = normalizePaperVideoUrl(data.paper.videoUrl);
  value.classList.add("editable");
  if (href) {
    const link = createLink(href, href.replace(/^https?:\/\/(www\.)?/, ""));
    link.addEventListener("click", (event) => event.stopPropagation());
    value.append(link);
  } else {
    setEmpty(value, "Paste a video link");
  }
  value.addEventListener("click", () => {
    if (value.querySelector("input")) return;
    const input = document.createElement("input");
    input.type = "url";
    input.className = "note-property-input";
    input.value = href;
    input.placeholder = "https://youtu.be/…";
    input.spellcheck = false;
    input.setAttribute("aria-label", "Video link");
    let done = false;
    const finish = async (save) => {
      if (done) return;
      done = true;
      const next = normalizePaperVideoUrl(input.value);
      input.remove();
      if (save && next !== href) {
        try {
          await setLibraryPaperVideoUrl(entry.documentKey, next, { canonicalUrl: data.paper.canonicalUrl, title: data.paper.title });
          data.paper.videoUrl = next;
          notifyLibraryPaperActivityChanged(entry.documentKey);
        } catch (error) {
          entry.onError?.(error);
        }
      }
      renderPanel(entry);
    };
    input.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.isComposing) return;
      if (event.key === "Enter") {
        event.preventDefault();
        void finish(true);
      } else if (event.key === "Escape") {
        event.preventDefault();
        void finish(false);
      }
    });
    input.addEventListener("blur", () => void finish(true));
    value.classList.remove("empty");
    value.replaceChildren(input);
    input.focus();
    input.select();
  });
}

function createColumnControl(entry, data, column) {
  const { paper, papers, settings, scope } = data;
  const labelPaper = {
    documentKey: entry.documentKey,
    canonicalUrl: paper.canonicalUrl || "",
    title: paper.title || "",
    group: paper.group || "",
    groupTone: paper.groupTone ?? null,
    labels: paper.labels || {},
    labelState: paper.labelState || "live"
  };
  const fallback = { canonicalUrl: labelPaper.canonicalUrl, title: labelPaper.title };
  const afterChange = () => {
    notifyLibraryPaperActivityChanged(entry.documentKey);
    refreshPaperPropertiesPanels(entry.documentKey);
  };
  const saveValues = (values) => setLibraryPaperColumnValues(entry.documentKey, column.id, values, fallback)
    .then(afterChange)
    .catch((error) => entry.onError?.(error));
  if (column.type === LABEL_COLUMN_TYPE.CHECKBOX) {
    return createPaperCheckboxControl({
      value: getPaperCheckbox(labelPaper, column.id),
      columnName: column.name,
      display: "list",
      onChange: (value) => saveValues(getCheckboxStoredValues(value))
    });
  }
  if (column.type === LABEL_COLUMN_TYPE.TEXT) {
    return createPaperTextControl({
      value: getPaperText(labelPaper, column.id),
      columnName: column.name,
      maxLength: MAX_TEXT_COLUMN_CHARS,
      onChange: (text) => saveValues(text ? [text] : [])
    });
  }
  const appearance = scope === "archive" || labelPaper.labelState === "dead" ? "gray" : "colored";
  return createPaperLabelControl({
    paper: { ...labelPaper, documentKey: `note:${entry.documentKey}` },
    columnId: column.id,
    columnName: column.name,
    labels: getPaperLabels(labelPaper, column.id),
    options: getPaperLabelOptions(papers, { columnId: column.id, settings, appearance }),
    appearance,
    onChangeLabels: async (labels) => {
      try {
        const latest = await readLabelColumns();
        const existing = [...new Set(papers.flatMap((item) => getPaperLabels(item, column.id)))];
        const next = withTonesForNewLabels(latest, column.id, labels, existing);
        if (next !== latest) await writeLabelColumns(next);
        await setLibraryPaperLabels(entry.documentKey, column.id, labels, fallback);
        afterChange();
      } catch (error) {
        entry.onError?.(error);
      }
    },
    onSetLabelTone: (name, tone) => writeLabelColumns(withLabelTone(settings, column.id, name, tone)).then(afterChange)
  });
}

// "+ Add a property": a short menu of the hidden ones.
function createAddButton(entry, hidden) {
  const wrap = document.createElement("div");
  wrap.className = "note-properties-add";
  const button = document.createElement("button");
  button.type = "button";
  button.className = "note-properties-add-button";
  button.textContent = "+ Add a property";
  button.setAttribute("aria-expanded", String(entry.menuOpen));
  const menu = document.createElement("div");
  menu.className = "click-menu note-properties-menu";
  menu.setAttribute("role", "menu");
  menu.hidden = !entry.menuOpen;
  for (const property of hidden) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "click-menu-item note-properties-menu-item";
    item.setAttribute("role", "menuitem");
    const label = document.createElement("span");
    label.textContent = property.label;
    item.append(createIcon(property.icon), label);
    item.addEventListener("click", (event) => {
      event.stopPropagation();
      entry.menuOpen = false;
      void setShown(property.id, true);
    });
    menu.append(item);
  }
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    entry.menuOpen = !entry.menuOpen;
    menu.hidden = !entry.menuOpen;
    button.setAttribute("aria-expanded", String(entry.menuOpen));
    if (entry.menuOpen) {
      const close = (closeEvent) => {
        if (wrap.contains(closeEvent.target)) return;
        entry.menuOpen = false;
        menu.hidden = true;
        button.setAttribute("aria-expanded", "false");
        document.removeEventListener("pointerdown", close, true);
      };
      document.addEventListener("pointerdown", close, true);
    }
  });
  wrap.append(button, menu);
  return wrap;
}
