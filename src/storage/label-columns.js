// Label columns: any number of named, user-made properties.
//
// The column list (with each column's type) and each label's color are a
// synced setting. A paper keeps every column's value as
// `labels: { [columnId]: string[] }`, whatever the column's type:
//   - "labels" (multi-select): the labels, oldest first;
//   - "checkbox": ["Yes"], ["No"], or [] when it is not set;
//   - "text": [text], or [] when empty.
// Values are read through the column's type, so switching a column's type
// keeps what papers stored, and switching back shows it again.
// The original "Label" column is always multi-select and also mirrors its
// first label into `paper.group`, which older code (archive lifecycle,
// mentions, table export) still reads.

export const LABEL_COLUMNS_STORAGE_KEY = "paperLabelColumnsV1";
export const DEFAULT_LABEL_COLUMN_ID = "label";
export const LABEL_TONE_COUNT = 10;
const MAX_LABEL_CHARS = 64;
const MAX_COLUMN_NAME_CHARS = 40;
export const MAX_TEXT_COLUMN_CHARS = 2000;

export const LABEL_COLUMN_TYPE = {
  LABELS: "labels",
  CHECKBOX: "checkbox",
  TEXT: "text"
};

export const LABEL_COLUMN_TYPE_OPTIONS = [
  { id: LABEL_COLUMN_TYPE.LABELS, label: "Multi-label" },
  { id: LABEL_COLUMN_TYPE.CHECKBOX, label: "Checkbox" },
  { id: LABEL_COLUMN_TYPE.TEXT, label: "Text" }
];

export function normalizeLabelColumnType(value) {
  return Object.values(LABEL_COLUMN_TYPE).includes(value) ? value : LABEL_COLUMN_TYPE.LABELS;
}

export function getLabelColumnType(settings, columnId) {
  if (columnId === DEFAULT_LABEL_COLUMN_ID) return LABEL_COLUMN_TYPE.LABELS;
  return normalizeLabelColumnType(settings?.columns?.find((column) => column.id === columnId)?.type);
}

export function normalizeLabelName(value) {
  return String(value || "").replace(/\s+/g, " ").trim().slice(0, MAX_LABEL_CHARS);
}

export function normalizeLabelList(values) {
  const seen = new Set();
  const labels = [];
  for (const value of Array.isArray(values) ? values : [values]) {
    const name = normalizeLabelName(value);
    const key = name.toLowerCase();
    if (!name || seen.has(key)) continue;
    seen.add(key);
    labels.push(name);
  }
  return labels;
}

export function normalizeLabelColumns(value) {
  const columns = [];
  const seen = new Set();
  for (const column of Array.isArray(value?.columns) ? value.columns : []) {
    const id = String(column?.id || "").trim();
    if (!/^[a-z][\w-]{0,40}$/i.test(id) || seen.has(id)) continue;
    seen.add(id);
    columns.push({
      id,
      name: normalizeColumnName(column.name) || "Labels",
      // The original column stays multi-select: archive and mentions read it as labels.
      type: id === DEFAULT_LABEL_COLUMN_ID ? LABEL_COLUMN_TYPE.LABELS : normalizeLabelColumnType(column.type)
    });
  }
  if (!seen.has(DEFAULT_LABEL_COLUMN_ID)) {
    columns.unshift({ id: DEFAULT_LABEL_COLUMN_ID, name: "Label", type: LABEL_COLUMN_TYPE.LABELS });
  }
  const colors = {};
  for (const [columnId, map] of Object.entries(value?.colors || {})) {
    if (!seen.has(columnId) && columnId !== DEFAULT_LABEL_COLUMN_ID) continue;
    colors[columnId] = {};
    for (const [label, tone] of Object.entries(map || {})) {
      if (isLabelTone(tone)) colors[columnId][normalizeLabelName(label).toLowerCase()] = tone;
    }
  }
  return { columns, colors };
}

export function normalizeColumnName(value) {
  return String(value || "").replace(/\s+/g, " ").trim().slice(0, MAX_COLUMN_NAME_CHARS);
}

export function createLabelColumnId() {
  return `labels-${crypto.randomUUID().slice(0, 8)}`;
}

// Tones by hue, red to purple: red, orange, tan, yellow, lime, green, teal,
// blue, purple, pink (pink sits past purple, on the way back to red).
const LABEL_TONE_HUE_ORDER = [7, 1, 8, 3, 9, 2, 6, 5, 0, 4];

export function getLabelToneHueRank(tone) {
  const rank = LABEL_TONE_HUE_ORDER.indexOf(tone);
  return rank < 0 ? null : rank;
}

export function isLabelTone(value) {
  return Number.isInteger(value) && value >= 0 && value < LABEL_TONE_COUNT;
}

// A paper's labels in one column, oldest first.
export function getPaperLabels(paper, columnId = DEFAULT_LABEL_COLUMN_ID) {
  const stored = paper?.labels?.[columnId];
  if (Array.isArray(stored)) return normalizeLabelList(stored);
  return columnId === DEFAULT_LABEL_COLUMN_ID ? normalizeLabelList(paper?.group || []) : [];
}

// What a paper stored for a column, untouched by any column type.
export function getStoredColumnValues(paper, columnId = DEFAULT_LABEL_COLUMN_ID) {
  const stored = paper?.labels?.[columnId];
  if (Array.isArray(stored)) return stored.map((value) => String(value ?? "")).filter((value) => value.trim());
  return columnId === DEFAULT_LABEL_COLUMN_ID ? normalizeLabelList(paper?.group || []) : [];
}

// A checkbox value is set by a lone yes-like or no-like value; anything else
// (say, labels kept from when the column was multi-select) reads as not set.
const YES_VALUES = new Set(["yes", "y", "true", "是", "✓"]);
const NO_VALUES = new Set(["no", "n", "false", "否", "✗"]);

export function getYesNoValue(values) {
  if (!Array.isArray(values) || values.length !== 1) return null;
  const value = String(values[0]).trim().toLowerCase();
  if (YES_VALUES.has(value)) return true;
  if (NO_VALUES.has(value)) return false;
  return null;
}

// true, false, or null when not set.
export function getPaperCheckbox(paper, columnId) {
  return getYesNoValue(getStoredColumnValues(paper, columnId));
}

export function getCheckboxStoredValues(value) {
  return value === true ? ["Yes"] : value === false ? ["No"] : [];
}

// Text columns show labels kept from another type joined by commas.
export function getPaperText(paper, columnId) {
  return getStoredColumnValues(paper, columnId).map((value) => value.trim()).join(", ");
}

export function normalizeColumnText(value) {
  return String(value || "").replace(/[\r\n]+/g, " ").trim().slice(0, MAX_TEXT_COLUMN_CHARS);
}

// The value a column's sort, search and export use, as text.
export function getPaperColumnDisplayValue(paper, columnId, type) {
  if (type === LABEL_COLUMN_TYPE.CHECKBOX) {
    const value = getPaperCheckbox(paper, columnId);
    return value === true ? "Yes" : value === false ? "No" : "";
  }
  if (type === LABEL_COLUMN_TYPE.TEXT) return getPaperText(paper, columnId);
  return getPaperLabels(paper, columnId).join(", ");
}

// Turning a text column into labels splits its text on commas, like Notion.
export function splitTextIntoLabels(values) {
  return normalizeLabelList(values.flatMap((value) => String(value).split(/[,，;；\n]/)));
}

// A copy of the paper record with one column's raw values replaced (text and checkbox columns).
export function withStoredColumnValues(paper, columnId, values) {
  if (columnId === DEFAULT_LABEL_COLUMN_ID) return withPaperLabels(paper, columnId, values);
  const next = (Array.isArray(values) ? values : [values]).map((value) => String(value ?? "")).filter((value) => value.trim());
  return { ...paper, labels: { ...(paper?.labels || {}), [columnId]: next } };
}

// A copy of the paper record with one column's labels replaced.
export function withPaperLabels(paper, columnId, labels) {
  const next = normalizeLabelList(labels);
  const record = { ...paper, labels: { ...(paper?.labels || {}), [columnId]: next } };
  if (columnId === DEFAULT_LABEL_COLUMN_ID) {
    record.group = next[0] || "";
    record.groupTone = null;
    record.labelState = "live";
  }
  return record;
}

// A label's color: its saved color, else the tone an older paper stored for
// it, else a stable color from its name.
export function getLabelTone(settings, columnId, label, legacyTone = null) {
  const saved = settings?.colors?.[columnId]?.[normalizeLabelName(label).toLowerCase()];
  if (isLabelTone(saved)) return saved;
  if (isLabelTone(Number(legacyTone)) && legacyTone !== null && legacyTone !== "") return Number(legacyTone);
  return getStableLabelTone(label);
}

// The color for a new label: the first one its column does not use yet; once
// every color is taken they repeat.
export function pickNewLabelTone(settings, columnId, existingLabels = []) {
  const used = new Set([
    ...existingLabels.map((label) => getLabelTone(settings, columnId, label)),
    ...Object.values(settings?.colors?.[columnId] || {})
  ]);
  for (let tone = 0; tone < LABEL_TONE_COUNT; tone += 1) {
    if (!used.has(tone)) return tone;
  }
  return existingLabels.length % LABEL_TONE_COUNT;
}

// Saves a color for each label that has none yet and is new to its column.
export function withTonesForNewLabels(settings, columnId, labels, existingLabels = []) {
  let next = settings;
  const existing = [...existingLabels];
  for (const label of normalizeLabelList(labels)) {
    const key = label.toLowerCase();
    if (isLabelTone(next.colors?.[columnId]?.[key])) continue;
    if (!existing.some((name) => name.toLowerCase() === key)) {
      next = withLabelTone(next, columnId, label, pickNewLabelTone(next, columnId, existing));
    }
    existing.push(label);
  }
  return next;
}

export function getStableLabelTone(label) {
  const text = normalizeLabelName(label).toLowerCase();
  let hash = 0;
  for (let index = 0; index < text.length; index += 1) {
    hash = (hash * 31 + text.charCodeAt(index)) >>> 0;
  }
  return hash % LABEL_TONE_COUNT;
}

export function withLabelTone(settings, columnId, label, tone) {
  const key = normalizeLabelName(label).toLowerCase();
  if (!key || !isLabelTone(tone)) return settings;
  return {
    ...settings,
    colors: { ...settings.colors, [columnId]: { ...(settings.colors?.[columnId] || {}), [key]: tone } }
  };
}

export function withoutLabelTone(settings, columnId, label) {
  const key = normalizeLabelName(label).toLowerCase();
  const columnColors = { ...(settings.colors?.[columnId] || {}) };
  delete columnColors[key];
  return { ...settings, colors: { ...settings.colors, [columnId]: columnColors } };
}

export async function readLabelColumns() {
  const stored = await chrome.storage.local.get(LABEL_COLUMNS_STORAGE_KEY);
  return normalizeLabelColumns(stored[LABEL_COLUMNS_STORAGE_KEY]);
}

export async function writeLabelColumns(settings) {
  const normalized = normalizeLabelColumns(settings);
  await chrome.storage.local.set({ [LABEL_COLUMNS_STORAGE_KEY]: normalized });
  return normalized;
}
