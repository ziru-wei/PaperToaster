import test from "node:test";
import assert from "node:assert/strict";
import {
  collectDeletion,
  createNodeAt,
  flattenTree,
  getChildren,
  getNodePosition,
  moveNode
} from "../src/mindmap/mindmap-model.js";
import { layoutMindMap } from "../src/mindmap/mindmap-layout.js";
import { clientRectsToPageRects, containsPoint, mergeLineRects, pdfRectToPercentBox } from "../src/reader/reader-geometry.js";
import { getDocumentMemoryKey, getReaderSourceUrl, normalizeDocumentUrl } from "../src/storage/document-key.js";
import { getReferencedPdfHashes } from "../src/sync/pdf-sync.js";
import { entryId, validateReplica, SYNC_SCHEMA, SYNC_VERSION } from "../src/sync/sync-model.js";

function buildTree() {
  let nodes = [];
  const add = (parentId, text, annotationId = "") => {
    const node = createNodeAt(nodes, { documentKey: "doc", parentId, text, annotationId, now: nodes.length + 1 });
    nodes = [...nodes, node];
    return node;
  };
  const a = add("", "a", "ann-a");
  const b = add("", "b");
  const a1 = add(a.id, "a1", "ann-a1");
  const a2 = add(a.id, "a2");
  return { nodes, a, b, a1, a2 };
}

test("new cards go to the end, or between their neighbors", () => {
  const { nodes, a, b } = buildTree();
  assert.deepEqual(getChildren(nodes, "").map((node) => node.text), ["a", "b"]);
  const between = createNodeAt(nodes, { documentKey: "doc", parentId: "", index: 1, text: "mid" });
  assert.ok(between.order > a.order && between.order < b.order);
  assert.deepEqual(getChildren([...nodes, between], "").map((node) => node.text), ["a", "mid", "b"]);
});

test("a card moves with one changed record and never into its own subtree", () => {
  const { nodes, a, b, a1 } = buildTree();
  assert.equal(moveNode(nodes, a.id, a1.id), null);
  assert.equal(moveNode(nodes, a.id, a.id), null);
  const moved = moveNode(nodes, b.id, a.id, 0);
  const next = nodes.map((node) => node.id === b.id ? moved : node);
  assert.deepEqual(getChildren(next, a.id).map((node) => node.text), ["b", "a1", "a2"]);
  assert.deepEqual(getNodePosition(next, b.id).index, 0);
});

test("deleting a card takes its children and their highlights", () => {
  const { nodes, a } = buildTree();
  const deletion = collectDeletion(nodes, [a.id]);
  assert.equal(deletion.nodeIds.length, 3);
  assert.deepEqual(deletion.annotationIds.sort(), ["ann-a", "ann-a1"]);
});

test("collapsed cards hide their children, and orphans hang under the root", () => {
  const { nodes, a } = buildTree();
  const collapsed = nodes.map((node) => node.id === a.id ? { ...node, collapsed: true } : node);
  assert.deepEqual(flattenTree(collapsed).map((row) => row.node.text), ["a", "b"]);
  const orphan = { ...nodes[2], id: "orphan", parentId: "gone", text: "orphan" };
  assert.ok(getChildren([...nodes, orphan], "").some((node) => node.id === "orphan"));
});

test("the layout puts children to the right and centers a parent on them", () => {
  const children = { "": ["a", "b"], a: ["a1", "a2"], b: [], a1: [], a2: [] };
  const layout = layoutMindMap({ rootId: "", getChildren: (id) => children[id], getSize: () => ({ width: 100, height: 30 }) });
  const box = (id) => layout.boxes.get(id);
  assert.ok(box("a").x > box("").x + 100 && box("a1").x > box("a").x + 100);
  assert.equal(box("a").y + 15, (box("a1").y + box("a2").y + 30) / 2);
  assert.ok(box("b").y >= box("a2").y + 30, "subtrees do not overlap");
  assert.equal(layout.links.length, 4);
});

const viewport = {
  width: 612, height: 792,
  convertToPdfPoint: (x, y) => [x, 792 - y],
  convertToViewportPoint: (x, y) => [x, 792 - y]
};

test("selection rectangles become one PDF rectangle per line", () => {
  const pages = [{ pageNumber: 2, bounds: { left: 100, top: 50, right: 712, bottom: 842, width: 612, height: 792 }, clientLeft: 0, clientTop: 0, viewport }];
  const client = [
    { left: 172, top: 150, width: 100, height: 12 },
    { left: 274, top: 150, width: 80, height: 12 },
    { left: 172, top: 166, width: 60, height: 12 },
    { left: 100, top: 50, width: 612, height: 400 },
    { left: 0, top: 0, width: 0, height: 12 }
  ];
  const rects = mergeLineRects(clientRectsToPageRects(client, pages));
  assert.equal(rects.length, 2);
  assert.deepEqual([rects[0].page, Math.round(rects[0].x1), Math.round(rects[0].x2)], [2, 72, 254]);
  assert.equal(Math.round(rects[0].y2), 692);
  const box = pdfRectToPercentBox(rects[0], viewport);
  assert.ok(Math.abs(box.left - (72 / 612) * 100) < 0.01 && Math.abs(box.top - (100 / 792) * 100) < 0.01);
  assert.equal(containsPoint(rects[0], 100, 690), true);
  assert.equal(containsPoint(rects[0], 100, 600), false);
});

test("a Reader address stands for the paper it shows", () => {
  globalThis.chrome = { runtime: { getURL: (path) => `chrome-extension://abc/${path}` } };
  const reader = "chrome-extension://abc/src/reader/reader.html?src=https://arxiv.org/pdf/2101.00001v2";
  assert.equal(getReaderSourceUrl(reader), "https://arxiv.org/pdf/2101.00001v2");
  assert.equal(getDocumentMemoryKey(reader), "arxiv:2101.00001v2");
  assert.equal(normalizeDocumentUrl(reader), "https://arxiv.org/pdf/2101.00001v2");
  assert.equal(getReaderSourceUrl(`chrome-extension://abc/src/reader/reader.html?src=${encodeURIComponent("https://x.org/a.pdf?a=1&b=2")}`), "https://x.org/a.pdf?a=1&b=2");
  assert.equal(getReaderSourceUrl("https://evil.example/src/reader/reader.html?src=https://x.org/a.pdf"), "");
  delete globalThis.chrome;
});

test("annotations, cards and maps sync; a map's PDF counts as needed", () => {
  const sha = "a".repeat(64);
  const entries = {
    [entryId("paperAnnotations", "ann-1")]: { clock: 1, deviceId: "d", deleted: false, value: { id: "ann-1", documentKey: "doc" } },
    [entryId("mindMapNodes", "node-1")]: { clock: 1, deviceId: "d", deleted: false, value: { id: "node-1", documentKey: "doc" } },
    [entryId("mindMaps", "doc")]: { clock: 1, deviceId: "d", deleted: false, value: { documentKey: "doc", pdfSha256: sha } },
    [entryId("mindMaps", "old")]: { clock: 1, deviceId: "d", deleted: true }
  };
  validateReplica({ schema: SYNC_SCHEMA, version: SYNC_VERSION, deviceId: "d", entries });
  assert.deepEqual([...getReferencedPdfHashes(entries)], [sha]);
});

test("orphan cards float outside the tree and can rejoin it", async () => {
  const { createFloatingNode, floatNode, getChildren, getFloatingNodes, moveNode, FLOATING_KEY, getNodePosition } = await import("../src/mindmap/mindmap-model.js");
  const { nodes, a } = buildTree();
  const orphan = createFloatingNode({ documentKey: "doc", x: 300.4, y: 40.6, text: "loose" });
  let all = [...nodes, orphan];
  assert.deepEqual(getChildren(all, "").map((node) => node.text), ["a", "b"], "orphans are not the root's children");
  assert.deepEqual(getFloatingNodes(all).map((node) => [node.text, node.x, node.y]), [["loose", 300, 41]]);
  assert.equal(getNodePosition(all, orphan.id).parentId, FLOATING_KEY);
  const joined = moveNode(all, orphan.id, a.id);
  assert.equal(joined.floating, false);
  all = all.map((node) => node.id === orphan.id ? joined : node);
  assert.ok(getChildren(all, a.id).some((node) => node.id === orphan.id));
  const freed = floatNode(all, a.id, 10, 20);
  all = all.map((node) => node.id === a.id ? freed : node);
  assert.deepEqual(getChildren(all, "").map((node) => node.text), ["b"]);
  assert.equal(getChildren(all, a.id).length, 3, "a freed card keeps its subtree");
});

test("underlines are always red and areas never underline", async () => {
  const { normalizeAnnotation } = await import("../src/storage/reader-notes-store.js").catch(() => ({}));
  if (!normalizeAnnotation) return;
  assert.equal(normalizeAnnotation({ kind: "text", style: "underline", color: "green", rects: [] }).color, "red");
  const area = normalizeAnnotation({ kind: "area", style: "underline", color: "cyan", rects: [] });
  assert.deepEqual([area.style, area.color], ["fill", "cyan"]);
  assert.equal(normalizeAnnotation({ kind: "text", style: "outline", color: "gray", rects: [] }).style, "fill");
});

test("first-level cards on the left grow leftward, mirrored around the title", async () => {
  const { layoutTwoSidedMindMap } = await import("../src/mindmap/mindmap-layout.js");
  const kids = { r: ["a", "b", "c"], a: ["a1"], b: [], c: ["c1", "c2"], a1: [], c1: [], c2: [] };
  const layout = layoutTwoSidedMindMap({ rootId: "r", getChildren: (id) => kids[id], getSize: () => ({ width: 100, height: 30 }), isLeft: (id) => id === "c" });
  const box = (id) => layout.boxes.get(id);
  assert.ok(box("a").x > box("r").x + 100, "right side grows right");
  assert.ok(box("c").x + 100 < box("r").x, "left side grows left");
  assert.ok(box("c1").x + 100 < box("c").x, "a left card's children go further left");
  assert.equal(box("c").y + 15, box("r").y + 15, "a lone left card is centered on the title");
  const rootToC = layout.links.find((link) => link.to === "c");
  assert.deepEqual([rootToC.x1, rootToC.x2], [box("r").x, box("c").x + 100], "left links run from the title's left edge to the card's right edge");
  assert.ok(layout.minX < 0);
});

test("to-read files: one per ticked reference, pushed survives rewrites, unticking trashes", async () => {
  const { buildToReadMarkdown, parsePushed, syncToReadFolder, TO_READ_PUSHED_KEY, collectReferences } = await import("../src/sync/to-read-export.js");
  const { TO_READ_REFERENCES_KEY } = await import("../src/storage/to-read-references.js");
  const md = buildToReadMarkdown({ reference: {
    title: "A \"quoted\" paper", authors: ["Ann A", "Bo B"], year: 2024, venue: "CHI", doi: "10.1/x",
    paperTitle: "Citing paper", paperUrl: "https://x.org/a.pdf", text: "[12] A. A and B. B. 2024. A paper. CHI.", createdAt: Date.UTC(2026, 10, 10, 14, 32)
  } });
  assert.match(md, /^---\ntitle: "A \\"quoted\\" paper"\nauthors: "Ann A, Bo B"\nyear: 2024\nvenue: "CHI"\ndoi: "10.1\/x"\nurl: "https:\/\/doi.org\/10.1\/x"\ncited_in: "Citing paper"\ncited_in_url: "https:\/\/x.org\/a.pdf"\ncreated: 2026-11-10T14:32:00Z\npushed: false\n---\n\n\[12\] A. A/);
  assert.equal(parsePushed(md), false);
  assert.equal(parsePushed(md.replace("pushed: false", "pushed: True")), true);
  assert.equal(parsePushed(md.replace("pushed: false", "pushed: \"yes\"")), true);

  const ref = (id, title, extra = {}) => ({ id, documentKey: "https://x.org/a.pdf", paperTitle: "Paper A", text: `[1] ${title}. 2020.`, title, createdAt: 1, updatedAt: 1, ...extra });
  const references = { r1: ref("r1", "First"), r2: ref("r2", "Second"), r3: ref("r3", "Third"), gone: { id: "gone", removed: true, updatedAt: 2 } };
  const entries = { [entryId("settings", TO_READ_REFERENCES_KEY)]: { value: { references } } };
  const collected = collectReferences(entries);
  assert.deepEqual(collected.checked.map((item) => item.id), ["r1", "r2", "r3"]);
  assert.deepEqual(collected.removed, ["gone"]);

  // A tiny Drive: files keyed by id, with content, appProperties and a clock.
  let clock = 0;
  const drive = new Map();
  const client = {
    async request(url, options = {}) {
      const parsed = new URL(url);
      const json = (value) => ({ json: async () => value, text: async () => value });
      const id = decodeURIComponent(parsed.pathname.split("/files/")[1] || "");
      if (parsed.searchParams.get("alt") === "media") return { text: async () => drive.get(id).content };
      if (options.method === "POST" || options.method === "PATCH") {
        const body = String(options.body || "");
        const parts = body.split(/--papertoaster_[^\r\n]+/);
        const metadata = parts[1] ? JSON.parse(parts[1].split("\r\n\r\n")[1]) : JSON.parse(body);
        const content = parts[2] ? parts[2].split("\r\n\r\n").slice(1).join("\r\n\r\n").replace(/\r\n$/, "") : "";
        const fileId = id || `f${drive.size + 1}`;
        const prev = drive.get(fileId) || {};
        drive.set(fileId, { ...prev, ...metadata, appProperties: { ...prev.appProperties, ...metadata.appProperties }, content: content || prev.content, modifiedTime: String(++clock), trashed: "trashed" in metadata ? metadata.trashed : prev.trashed || false });
        return json({ id: fileId, modifiedTime: String(clock) });
      }
      const q = parsed.searchParams.get("q") || "";
      const files = [...drive].map(([fileId, file]) => ({ id: fileId, ...file }))
        .filter((file) => q.includes("value='folder'") ? file.appProperties?.paperToasterToRead === "folder" && !file.trashed : file.appProperties?.paperToasterToRead === "note");
      return json({ files });
    }
  };
  const store = {};
  const storage = { get: async (key) => ({ [key]: store[key] }), set: async (values) => Object.assign(store, values) };

  const first = await syncToReadFolder(client, entries, storage);
  assert.equal(first.written, 3);
  const notes = () => [...drive.values()].filter((file) => file.appProperties.paperToasterToRead === "note");
  assert.equal(notes().length, 3);
  assert.ok(notes().every((file) => file.parents?.[0] === first.folderId && /cited_in: "Paper A"/.test(file.content)));

  // The agent pushes r1 and the user trashes r3's file; nothing else changes.
  const fileOf = (referenceId) => [...drive].find(([, file]) => file.appProperties.annotationId === referenceId);
  const [r1Id, r1File] = fileOf("r1");
  drive.set(r1Id, { ...r1File, content: r1File.content.replace("pushed: false", "pushed: true"), modifiedTime: String(++clock) });
  fileOf("r3")[1].trashed = true;
  const second = await syncToReadFolder(client, entries, storage);
  assert.deepEqual([second.read, second.written], [1, 0]);
  assert.deepEqual(store[TO_READ_PUSHED_KEY], { r1: true });

  // r1 gains details: the file is rewritten and stays pushed; r3 is not made again.
  references.r1 = ref("r1", "First", { authors: ["Ann A"], updatedAt: 5 });
  const third = await syncToReadFolder(client, entries, storage);
  assert.equal(third.written, 1);
  assert.match(drive.get(r1Id).content, /authors: "Ann A"[\s\S]*pushed: true/);
  assert.equal(fileOf("r3")[1].trashed, true);

  // Unticking r2 trashes its file; ticking it again brings it back.
  references.r2 = { id: "r2", removed: true, updatedAt: 6 };
  assert.equal((await syncToReadFolder(client, entries, storage)).trashed, 1);
  assert.equal(fileOf("r2")[1].trashed, true);
  references.r2 = ref("r2", "Second", { updatedAt: 7 });
  await syncToReadFolder(client, entries, storage);
  assert.equal(fileOf("r2")[1].trashed, false);
  assert.equal(notes().length, 3);
});

test("to-read references: tick, untick, and a join across devices", async () => {
  const { getReferenceId, mergeToReadReferencesValue, setReferenceChecked, readToReadReferences, listCheckedReferences } = await import("../src/storage/to-read-references.js");
  assert.equal(getReferenceId("doc", "[3] Same text"), getReferenceId("doc", "Same  text"));
  assert.notEqual(getReferenceId("doc", "Same text"), getReferenceId("other", "Same text"));
  const store = {};
  const storage = { get: async (key) => ({ [key]: store[key] }), set: async (values) => Object.assign(store, values) };
  await setReferenceChecked({ id: "a", documentKey: "doc", text: "A ref", title: "A" }, true, storage, 10);
  await setReferenceChecked({ id: "b", documentKey: "doc", text: "B ref", title: "B" }, true, storage, 11);
  await setReferenceChecked({ id: "b" }, false, storage, 12);
  const value = await readToReadReferences(storage);
  assert.deepEqual(listCheckedReferences(value).map((item) => item.id), ["a"]);
  // Another device ticked c and, earlier, unticked a; a later tick of b there wins.
  const other = { references: { c: { id: "c", text: "C", updatedAt: 20 }, a: { id: "a", removed: true, updatedAt: 5 }, b: { id: "b", text: "B ref", updatedAt: 30 } } };
  const merged = mergeToReadReferencesValue(value, other);
  assert.deepEqual(listCheckedReferences(merged).map((item) => item.id).sort(), ["a", "b", "c"]);
});

test("pen strokes: compact points, one ink record per page, erased by reach", async () => {
  const { encodePoints, decodePoints, normalizeStrokes, createStroke, strokeHit, INKS, INK_WIDTHS } = await import("../src/ink/ink.js");
  const { normalizeAnnotation, pageInkChanges, getPageInkStrokes } = await import("../src/storage/reader-notes-store.js");
  const points = [[1.25, 2.5, 0.5], [10, 4.75, 0.6], [20.5, 8, 0.4]];
  assert.deepEqual(decodePoints(encodePoints(points)), points);
  const stroke = createStroke([[0, 0, 0.5], [5, 0, 0.5], [10, 0, 0.5], [20, 0, 0.5]], { color: INKS.red, id: "s1", size: INK_WIDTHS.thick });
  assert.equal(stroke.size, INK_WIDTHS.thick);
  assert.ok(strokeHit(stroke, [15, 3]));
  assert.ok(!strokeHit(stroke, [15, 30]));
  assert.deepEqual(normalizeStrokes([stroke, { id: "bad", pts: [1, "x", 2] }, null]).map((item) => item.id), ["s1"]);
  assert.equal(normalizeStrokes([{ ...stroke, color: "hotpink" }])[0].color, INKS.black);

  // The first stroke on a page makes its ink record; highlights keep no strokes.
  const first = pageInkChanges([], { documentKey: "doc", page: 3, strokes: [stroke] });
  const record = normalizeAnnotation(first.putAnnotations[0]);
  assert.deepEqual([record.kind, record.page, record.strokes], ["ink", 3, [stroke]]);
  assert.equal(normalizeAnnotation({ kind: "text", rects: [], strokes: [stroke] }).strokes, undefined);
  // Two devices' records for one page show together and merge on the next change.
  const other = { ...record, id: "ink-other", strokes: [{ ...stroke, id: "s2" }] };
  assert.deepEqual(getPageInkStrokes([record, other], 3).map((item) => item.id), ["s1", "s2"]);
  const merged = pageInkChanges([record, other], { documentKey: "doc", page: 3, strokes: [stroke] });
  assert.deepEqual([merged.putAnnotations[0].id, merged.deleteAnnotationIds], [record.id, ["ink-other"]]);
  // Erasing everything removes the record.
  assert.deepEqual(pageInkChanges([record], { documentKey: "doc", page: 3, strokes: [] }).deleteAnnotationIds, [record.id]);
});

test("a dragged card moves alone; its children, siblings and parent stay", () => {
  const children = { "": ["a", "b", "c"], a: [], b: ["b1"], b1: [], c: [] };
  const getSize = () => ({ width: 100, height: 30 });
  const plain = layoutMindMap({ rootId: "", getChildren: (id) => children[id], getSize });
  for (const offset of [40, -25]) {
    const moved = layoutMindMap({ rootId: "", getChildren: (id) => children[id], getSize, getOffset: (id) => (id === "b" ? offset : 0) });
    const dy = (id) => moved.boxes.get(id).y - plain.boxes.get(id).y;
    assert.equal(dy(""), 0);
    assert.equal(dy("a"), 0);
    assert.equal(dy("c"), 0);
    assert.equal(dy("b"), offset);
    assert.equal(dy("b1"), 0);
    assert.equal(moved.offsets.get("b"), offset);
  }
});

test("cards of one level line up in one column", () => {
  const children = { "": ["a", "b"], a: ["a1"], b: ["b1"], a1: [], b1: [] };
  const widths = { "": 80, a: 60, b: 140, a1: 50, b1: 90 };
  const layout = layoutMindMap({ rootId: "", getChildren: (id) => children[id], getSize: (id) => ({ width: widths[id], height: 30 }) });
  const box = (id) => layout.boxes.get(id);
  assert.equal(box("a").x, box("b").x);
  assert.equal(box("a1").x, box("b1").x);
  // The next column starts after the widest card of the level before.
  assert.ok(box("a1").x >= box("b").x + 140);
});
