// Saved views, like Notion's database views. Each view has a layout type
// (Board, List or Gallery) and keeps its own sort, grouping, properties and
// filters; changes save into the active view as they happen. Pinned views sit
// in the segmented control at the top; the rest wait in its views menu.
//
// The view list is a synced setting. Which view is open is kept per device.

import { PAPER_VIEW, PAPER_VIEW_OPTIONS } from "./paper-properties.js";
import { createEmptyFilters } from "./view-filters.js";

export const SAVED_VIEWS_STORAGE_KEY = "dashboardSavedViewsV1";
export const ACTIVE_VIEW_STORAGE_KEY = "dashboardActiveViewId";
export const MAX_PINNED_VIEWS = 5;
const MAX_VIEW_NAME_CHARS = 40;

export function createViewId() {
  return `view-${Math.random().toString(36).slice(2, 10)}`;
}

export function getViewTypeLabel(type) {
  return PAPER_VIEW_OPTIONS.find((option) => option.id === type)?.label || "View";
}

export function normalizeViewName(value) {
  return String(value || "").replace(/\s+/g, " ").trim().slice(0, MAX_VIEW_NAME_CHARS);
}

// "List", then "List 2", "List 3"… for the next new view of a type.
export function getNextViewName(views, type) {
  const base = getViewTypeLabel(type);
  const names = new Set(views.map((view) => view.name.toLowerCase()));
  if (!names.has(base.toLowerCase())) return base;
  for (let index = 2; ; index += 1) {
    if (!names.has(`${base} ${index}`.toLowerCase())) return `${base} ${index}`;
  }
}

export function countPinnedViews(views) {
  return views.filter((view) => view.pinned).length;
}

export function canPinView(views, viewId) {
  const view = views.find((item) => item.id === viewId);
  return Boolean(view && (view.pinned || countPinnedViews(views) < MAX_PINNED_VIEWS));
}

// `normalizeView` fills in a view's settings, properties and filters for its type.
export function normalizeSavedViews(value, normalizeView = (view) => view) {
  const views = [];
  const seen = new Set();
  let pinned = 0;
  for (const item of Array.isArray(value?.views) ? value.views : []) {
    const id = String(item?.id || "").trim();
    if (!/^[\w-]{1,64}$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    const type = Object.values(PAPER_VIEW).includes(item.type) ? item.type : PAPER_VIEW.CARDS;
    // Beyond the limit (say, after two devices pinned at once) views unpin.
    const isPinned = Boolean(item.pinned) && pinned < MAX_PINNED_VIEWS;
    if (isPinned) pinned += 1;
    views.push(normalizeView({
      id,
      name: normalizeViewName(item.name) || getViewTypeLabel(type),
      type,
      pinned: isPinned,
      settings: item.settings && typeof item.settings === "object" ? item.settings : {},
      properties: Array.isArray(item.properties) ? item.properties : [],
      filters: item.filters && typeof item.filters === "object" ? item.filters : createEmptyFilters(),
      layouts: normalizeViewLayouts(item.layouts, type),
      updatedAt: toTime(item.updatedAt)
    }));
  }
  return {
    views,
    savedAt: toTime(value?.savedAt),
    orderedAt: toTime(value?.orderedAt),
    deleted: normalizeDeletedViews(value?.deleted)
  };
}

function toTime(value) {
  const time = Number(value);
  return Number.isFinite(time) && time > 0 ? Math.round(time) : 0;
}

// Deleted views are remembered by id and time, so a device that still has
// one doesn't bring it back when the two copies merge.
function normalizeDeletedViews(value) {
  const deleted = {};
  for (const [id, time] of Object.entries(value && typeof value === "object" ? value : {})) {
    if (/^[\w-]{1,64}$/.test(id) && toTime(time)) deleted[id] = toTime(time);
  }
  return deleted;
}

// Joins two copies of the view list (this device's and one that arrived
// through sync) view by view: each view keeps its most recently edited
// copy, so a change made on one device doesn't undo a different view
// changed on another. Both arguments are normalized lists.
export function mergeSavedViews(local, incoming) {
  const deleted = { ...local.deleted };
  for (const [id, time] of Object.entries(incoming.deleted)) deleted[id] = Math.max(deleted[id] || 0, time);
  const localById = new Map(local.views.map((view) => [view.id, view]));
  const incomingById = new Map(incoming.views.map((view) => [view.id, view]));
  const pick = (id) => {
    const mine = localById.get(id);
    const theirs = incomingById.get(id);
    const view = !mine ? theirs : !theirs ? mine : mine.updatedAt > theirs.updatedAt ? mine : theirs;
    return deleted[id] && deleted[id] >= view.updatedAt ? null : view;
  };
  const [first, second] = local.orderedAt > incoming.orderedAt ? [local, incoming] : [incoming, local];
  const ids = [...new Set([...first.views, ...second.views].map((view) => view.id))];
  const views = ids.map(pick).filter(Boolean);
  // Pins past the limit (each device pinned one more) fall off the end.
  let pinned = 0;
  return {
    views: views.map((view) => {
      if (!view.pinned) return view;
      pinned += 1;
      return pinned <= MAX_PINNED_VIEWS ? view : { ...view, pinned: false };
    }),
    savedAt: Math.max(local.savedAt, incoming.savedAt),
    orderedAt: Math.max(local.orderedAt, incoming.orderedAt),
    deleted
  };
}

// What a view remembers of the layouts it has left, so switching back
// restores them: that layout's properties and the board's "organized by".
function normalizeViewLayouts(value, activeType) {
  const layouts = {};
  for (const type of Object.values(PAPER_VIEW)) {
    const layout = value?.[type];
    if (type === activeType || !layout || typeof layout !== "object") continue;
    layouts[type] = {
      ...(Array.isArray(layout.properties) ? { properties: layout.properties } : {}),
      ...(typeof layout.organizeBy === "string" ? { organizeBy: layout.organizeBy } : {})
    };
  }
  return layouts;
}

// A view whose name was made from its layout ("List", "List 2") follows a
// change of layout; a name the user chose stays.
function isGeneratedViewName(name, type) {
  const base = getViewTypeLabel(type).toLowerCase();
  const value = String(name || "").trim().toLowerCase();
  return value === base || new RegExp(`^${base} \\d+$`).test(value);
}

// Changes a view's layout type, like Notion's "Layout" option. Sort, grouping
// and filters carry over. The layout being left is remembered; the new one
// gets back what it had, or the current properties the first time.
export function changeViewType(views, viewId, type) {
  const view = views.find((item) => item.id === viewId);
  if (!view || view.type === type || !Object.values(PAPER_VIEW).includes(type)) return views;
  const layouts = { ...(view.layouts || {}) };
  layouts[view.type] = {
    properties: view.properties,
    ...(view.settings?.organizeBy ? { organizeBy: view.settings.organizeBy } : {})
  };
  const restored = layouts[type];
  delete layouts[type];
  let properties = restored?.properties || view.properties;
  // A gallery is for covers: the first time a view becomes one, show them.
  if (!restored?.properties && type === PAPER_VIEW.GALLERY) {
    properties = properties.map((property) => property.id === "figure" ? { ...property, visible: true } : property);
    if (!properties.some((property) => property.id === "figure")) properties = [...properties, { id: "figure", visible: true }];
  }
  const settings = { ...(view.settings || {}) };
  delete settings.organizeBy;
  if (restored?.organizeBy) settings.organizeBy = restored.organizeBy;
  const others = views.filter((item) => item.id !== viewId);
  const name = isGeneratedViewName(view.name, view.type) ? getNextViewName(others, type) : view.name;
  return views.map((item) => item.id === viewId ? { ...view, name, type, properties, settings, layouts } : item);
}

// The first time views load, the three layouts become three pinned views
// that keep each layout's sort, grouping and properties.
export function createDefaultSavedViews({ viewSettings = {}, viewProperties = {} } = {}) {
  return {
    views: PAPER_VIEW_OPTIONS.map((option) => ({
      id: `view-${option.id}`,
      name: option.label,
      type: option.id,
      pinned: true,
      settings: viewSettings[option.id] || {},
      properties: viewProperties[option.id] || [],
      filters: createEmptyFilters()
    }))
  };
}

// The view to open: the remembered one if it still exists, else the first pinned one.
export function resolveActiveViewId(views, preferredId, legacyType = "") {
  if (views.some((view) => view.id === preferredId)) return preferredId;
  const byType = legacyType ? views.find((view) => view.type === legacyType && view.pinned) : null;
  return (byType || views.find((view) => view.pinned) || views[0])?.id || "";
}

// What the segmented control shows: pinned views in order, then the open
// view if it is not pinned.
export function getSegmentedViews(views, activeViewId) {
  const pinned = views.filter((view) => view.pinned);
  const active = views.find((view) => view.id === activeViewId);
  return active && !active.pinned ? [...pinned, { ...active, temporary: true }] : pinned;
}

export function moveView(views, viewId, targetIndex) {
  const from = views.findIndex((view) => view.id === viewId);
  if (from < 0) return views;
  const next = [...views];
  const [view] = next.splice(from, 1);
  next.splice(Math.max(0, Math.min(targetIndex, next.length)), 0, view);
  return next;
}

// mergeSavedViews on two stored values, for the sync layer.
export function mergeSavedViewsValue(localValue, incomingValue) {
  const local = normalizeSavedViews(localValue);
  const incoming = normalizeSavedViews(incomingValue);
  if (!local.views.length) return incomingValue;
  if (!incoming.views.length) return localValue;
  return mergeSavedViews(local, incoming);
}
