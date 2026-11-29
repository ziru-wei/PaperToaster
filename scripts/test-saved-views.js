import test from "node:test";
import assert from "node:assert/strict";
import {
  createFilterCondition,
  createFilterGroup,
  matchesViewFilters,
  normalizeViewFilters,
  countFilterRules,
  resolveFilterDate
} from "../src/dashboard/view-filters.js";
import {
  MAX_PINNED_VIEWS,
  canPinView,
  changeViewType,
  createDefaultSavedViews,
  getNextViewName,
  getSegmentedViews,
  moveView,
  normalizeSavedViews,
  resolveActiveViewId
} from "../src/dashboard/saved-views.js";

const TYPES = { title: "text", year: "number", added: "date", star: "checkbox", done: "checkbox", topic: "multi_select", figure: "files" };
const typeOf = (id) => TYPES[id] || null;
const paper = {
  title: "Deep RL for Robots", year: 2021, added: new Date(2026, 10, 1).getTime(),
  star: true, done: null, topic: ["RL", "Robotics"], figure: false
};
const valueOf = (record) => (id) => record[id];
const rule = (property, operator, value) => ({ ...createFilterCondition(property, typeOf(property)), operator, value });
const matches = (filters, record = paper, now = new Date(2026, 10, 8).getTime()) => matchesViewFilters(filters, valueOf(record), typeOf, now);

test("simple filters all have to match", () => {
  assert.equal(matches({ conditions: [rule("title", "contains", "rl"), rule("year", "greater_than_or_equal", "2020")], advanced: null }), true);
  assert.equal(matches({ conditions: [rule("title", "contains", "rl"), rule("year", "less_than", "2020")], advanced: null }), false);
});

test("text, number, checkbox, multi-select and files operators", () => {
  assert.equal(matches({ conditions: [rule("title", "starts_with", "deep")] }), true);
  assert.equal(matches({ conditions: [rule("title", "is", "deep rl for robots")] }), true);
  assert.equal(matches({ conditions: [rule("title", "does_not_contain", "robot")] }), false);
  assert.equal(matches({ conditions: [rule("year", "equals", "2021")] }), true);
  assert.equal(matches({ conditions: [rule("year", "is_empty", null)] }), false);
  assert.equal(matches({ conditions: [rule("star", "is", "yes")] }), true);
  assert.equal(matches({ conditions: [rule("done", "is", "unset")] }), true);
  assert.equal(matches({ conditions: [rule("done", "is_not", "yes")] }), true);
  assert.equal(matches({ conditions: [rule("topic", "contains", ["hci", "rl"])] }), true, "contains any selected label");
  assert.equal(matches({ conditions: [rule("topic", "does_not_contain", ["robotics"])] }), false);
  assert.equal(matches({ conditions: [rule("figure", "is_empty", null)] }), true);
});

test("dates compare by day, with relative values and ranges", () => {
  const now = new Date(2026, 10, 8, 15).getTime();
  assert.equal(resolveFilterDate("yesterday", now), new Date(2026, 10, 7).getTime());
  assert.equal(matches({ conditions: [rule("added", "is_within", "past_week")] }, paper, now), true, "a week ago is inside the past week");
  assert.equal(matches({ conditions: [rule("added", "is_within", "next_week")] }, paper, now), false);
  assert.equal(matches({ conditions: [rule("added", "is_within", "past_month")] }, paper, now), true);
  assert.equal(matches({ conditions: [rule("added", "is", "2026-11-01")] }, paper, now), true);
  assert.equal(matches({ conditions: [rule("added", "is_before", "one_week_ago")] }, paper, now), false);
  assert.equal(matches({ conditions: [rule("added", "is_on_or_before", "one_week_ago")] }, paper, now), true);
});

test("advanced filters join rules with and/or and nest groups", () => {
  const advanced = createFilterGroup([
    rule("year", "less_than", "2000"),
    createFilterGroup([rule("star", "is", "yes"), rule("topic", "contains", ["RL"])], "and")
  ], "or");
  assert.equal(matches({ conditions: [], advanced }), true);
  advanced.items[1].items[0] = rule("star", "is", "no");
  assert.equal(matches({ conditions: [], advanced }), false);
  assert.equal(countFilterRules({ conditions: [rule("title", "contains", "x")], advanced }), 4);
});

test("unfinished rules are ignored, like Notion", () => {
  assert.equal(matches({ conditions: [rule("title", "contains", "")] }), true);
  assert.equal(matches({ conditions: [], advanced: createFilterGroup([rule("topic", "contains", [])]) }), true);
});

test("filters refit to property types and drop deleted properties", () => {
  const normalized = normalizeViewFilters({
    conditions: [
      { property: "gone", operator: "contains", value: "x" },
      { property: "topic", operator: "starts_with", value: "x" },
      { property: "added", operator: "is", value: "not a date" }
    ],
    advanced: { type: "group", conjunction: "or", items: [{ type: "group", items: [{ type: "group", items: [{ type: "group", items: [] }] }] }] }
  }, typeOf);
  assert.equal(normalized.conditions.length, 2);
  assert.deepEqual([normalized.conditions[0].operator, normalized.conditions[0].value], ["contains", []]);
  assert.equal(normalized.conditions[1].value, "today");
  assert.equal(normalized.advanced.conjunction, "or");
  assert.equal(normalized.advanced.items[0].items[0].items.length, 0, "groups nest three levels deep at most");
});

test("the first load turns the three layouts into pinned views", () => {
  const { views } = normalizeSavedViews(createDefaultSavedViews({ viewSettings: { list: { sort: "title" } } }));
  assert.deepEqual(views.map((view) => [view.type, view.name, view.pinned]), [["cards", "Board", true], ["list", "List", true], ["gallery", "Gallery", true]]);
  assert.equal(views[1].settings.sort, "title");
  assert.equal(resolveActiveViewId(views, "missing", "gallery"), "view-gallery");
});

test("at most five views stay pinned; an open unpinned view shows at the end", () => {
  const raw = { views: Array.from({ length: 7 }, (_, index) => ({ id: `v${index}`, name: `V${index}`, type: "list", pinned: true })) };
  const { views } = normalizeSavedViews(raw);
  assert.equal(views.filter((view) => view.pinned).length, MAX_PINNED_VIEWS);
  assert.equal(canPinView(views, "v6"), false);
  assert.equal(canPinView(views, "v0"), true);
  const segments = getSegmentedViews(views, "v6");
  assert.equal(segments.length, MAX_PINNED_VIEWS + 1);
  assert.equal(segments.at(-1).temporary, true);
  assert.deepEqual(moveView(views, "v6", 0).slice(0, 2).map((view) => view.id), ["v6", "v0"]);
  assert.equal(getNextViewName([{ name: "List" }, { name: "List 2" }], "list"), "List 3");
});

test("a view changes layout, keeps its settings and remembers the layout it left", () => {
  const list = {
    id: "v1", name: "List", type: "list", pinned: true,
    settings: { sort: "title", sortDirection: "asc", groupMode: "label" },
    properties: [{ id: "title", visible: true }, { id: "figure", visible: false }],
    filters: { conditions: [{ id: "c1" }], advanced: null }
  };
  const other = { id: "v2", name: "Reading", type: "cards", pinned: true, settings: { organizeBy: "label" }, properties: [], filters: {} };
  const asGallery = changeViewType([list, other], "v1", "gallery")[0];
  assert.equal(asGallery.type, "gallery");
  assert.equal(asGallery.name, "Gallery");
  assert.equal(asGallery.settings.sort, "title");
  assert.deepEqual(asGallery.filters, list.filters);
  assert.equal(asGallery.properties.find((property) => property.id === "figure").visible, true);
  assert.deepEqual(asGallery.layouts.list.properties, list.properties);

  const asBoard = changeViewType([asGallery], "v1", "cards")[0];
  const backToList = changeViewType([{ ...asBoard, settings: { ...asBoard.settings, organizeBy: "label:topic" } }], "v1", "list")[0];
  assert.deepEqual(backToList.properties, list.properties);
  assert.equal(backToList.settings.organizeBy, undefined);
  assert.equal(backToList.layouts.cards.organizeBy, "label:topic");
  assert.equal(changeViewType([backToList], "v1", "cards")[0].settings.organizeBy, "label:topic");

  // A name the user chose stays; an unknown type or the same type changes nothing.
  const named = changeViewType([other], "v2", "list")[0];
  assert.equal(named.name, "Reading");
  const views = [other];
  assert.equal(changeViewType(views, "v2", "cards"), views);
  assert.equal(changeViewType(views, "v2", "table"), views);
});

test("layouts a view left survive normalizing", () => {
  const { views } = normalizeSavedViews({ views: [{
    id: "v1", name: "Board", type: "cards", pinned: true,
    layouts: { list: { properties: [{ id: "title" }], organizeBy: 3 }, cards: { properties: [] }, table: {} }
  }] });
  assert.deepEqual(views[0].layouts, { list: { properties: [{ id: "title" }] } });
});

import { mergeSavedViews, mergeSavedViewsValue } from "../src/dashboard/saved-views.js";
import { mergeSavedViewsEntry } from "../src/sync/google-sync.js";

const view = (id, extra = {}) => ({ id, name: id, type: "list", pinned: true, settings: {}, properties: [], filters: {}, ...extra });

test("saved views merge view by view, newest edit of each wins", () => {
  const local = normalizeSavedViews({ views: [view("a", { name: "A local", updatedAt: 20 }), view("b", { name: "B local", updatedAt: 5 })], savedAt: 20 });
  const incoming = normalizeSavedViews({ views: [view("a", { name: "A remote", updatedAt: 10 }), view("b", { name: "B remote", updatedAt: 15 }), view("c", { updatedAt: 15 })], savedAt: 15 });
  const merged = mergeSavedViews(local, incoming);
  assert.deepEqual(merged.views.map((item) => item.name), ["A local", "B remote", "c"]);
  assert.equal(merged.savedAt, 20);
});

test("a view deleted on one device stays deleted unless edited after", () => {
  const local = normalizeSavedViews({ views: [view("a", { updatedAt: 1 }), view("b", { updatedAt: 1 })], deleted: {} });
  const incoming = normalizeSavedViews({ views: [view("a", { updatedAt: 1 })], deleted: { b: 10 } });
  assert.deepEqual(mergeSavedViews(local, incoming).views.map((item) => item.id), ["a"]);
  const edited = normalizeSavedViews({ views: [view("a", { updatedAt: 1 }), view("b", { updatedAt: 30 })] });
  assert.deepEqual(mergeSavedViews(edited, incoming).views.map((item) => item.id), ["a", "b"]);
});

test("untouched default views never replace synced ones", () => {
  const fresh = { views: [view("view-list", { name: "List" })] };
  const synced = { views: [view("view-list", { name: "My table", updatedAt: 50 })], savedAt: 50 };
  assert.equal(mergeSavedViewsValue(fresh, synced).views[0].name, "My table");
  assert.equal(mergeSavedViewsValue(synced, fresh).views[0].name, "My table");
});

test("sync joins saved views from every replica and re-stamps the join", () => {
  const id = JSON.stringify(["settings", "dashboardSavedViewsV1"]);
  const mine = { [id]: { clock: 100, deviceId: "a", deleted: false, value: { views: [view("x", { name: "X mine", updatedAt: 90 }), view("y", { updatedAt: 1 })] } } };
  const theirs = { [id]: { clock: 50, deviceId: "b", deleted: false, value: { views: [view("x", { updatedAt: 1 }), view("y", { name: "Y theirs", updatedAt: 40 })] } } };
  const out = mergeSavedViewsEntry({ [id]: mine[id] }, [mine, theirs], "a");
  assert.deepEqual(out[id].value.views.map((item) => item.name), ["X mine", "Y theirs"]);
  assert.ok(out[id].clock > 100);
  // Already joined: nothing changes.
  const again = mergeSavedViewsEntry(out, [out, theirs], "a");
  assert.equal(again[id], out[id]);
});
