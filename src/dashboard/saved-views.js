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
      filters: item.filters && typeof item.filters === "object" ? item.filters : createEmptyFilters()
    }));
  }
  return { views };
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
