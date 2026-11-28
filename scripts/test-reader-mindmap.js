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

test("to-read files: one per red underline, pushed survives rewrites, trashed files stay away", async () => {
  const { buildToReadMarkdown, parsePushed, syncToReadFolder, TO_READ_PUSHED_KEY, collectUnderlines } = await import("../src/sync/to-read-export.js");
  const md = buildToReadMarkdown({ annotation: { text: "as in [12]", page: 3, createdAt: Date.UTC(2026, 10, 10, 14, 32) }, paper: { title: "A \"quoted\" paper", url: "https://x.org/a.pdf" } });
  assert.match(md, /^---\npaper: "A \\"quoted\\" paper"\npaper_url: "https:\/\/x.org\/a.pdf"\npage: 3\ncreated: 2026-11-10T14:32:00Z\npushed: false\nread: false\n---\n\nas in \[12\]\n$/);
  assert.equal(parsePushed(md), false);
  assert.equal(parsePushed(md.replace("pushed: false", "pushed: True")), true);
  assert.equal(parsePushed(md.replace("pushed: false", "pushed: \"yes\"")), true);

  const ann = (id, style, text) => ({ id, documentKey: "https://x.org/a.pdf", kind: "text", style, color: style === "underline" ? "red" : "yellow", text, page: 1, createdAt: 1 });
  const entries = {
    [entryId("papers", "https://x.org/a.pdf")]: { value: { title: "Paper A" } },
    [entryId("paperAnnotations", "u1")]: { value: ann("u1", "underline", "first [1]") },
    [entryId("paperAnnotations", "u2")]: { value: ann("u2", "underline", "second [2]") },
    [entryId("paperAnnotations", "u3")]: { value: ann("u3", "underline", "third [3]") },
    [entryId("paperAnnotations", "h1")]: { value: ann("h1", "fill", "a highlight") },
    [entryId("paperAnnotations", "gone")]: { deleted: true }
  };
  assert.deepEqual(collectUnderlines(entries).map((item) => item.annotation.id), ["u1", "u2", "u3"]);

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
        drive.set(fileId, { ...prev, ...metadata, appProperties: { ...prev.appProperties, ...metadata.appProperties }, content: content || prev.content, modifiedTime: String(++clock), trashed: prev.trashed || false });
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
  assert.ok(notes().every((file) => file.parents?.[0] === first.folderId && /paper: "Paper A"/.test(file.content)));

  // The agent pushes u1 and trashes u3's file; nothing else changes.
  const fileOf = (annotationId) => [...drive].find(([, file]) => file.appProperties.annotationId === annotationId);
  const [u1Id, u1File] = fileOf("u1");
  drive.set(u1Id, { ...u1File, content: u1File.content.replace("pushed: false", "pushed: true"), modifiedTime: String(++clock) });
  fileOf("u3")[1].trashed = true;
  const second = await syncToReadFolder(client, entries, storage);
  assert.deepEqual([second.read, second.written], [1, 0]);
  assert.deepEqual(store[TO_READ_PUSHED_KEY], { u1: true });

  // u1's text changes: the file is rewritten and stays pushed; u3 is not made again.
  entries[entryId("paperAnnotations", "u1")].value = { ...ann("u1", "underline", "first, edited [1]") };
  const third = await syncToReadFolder(client, entries, storage);
  assert.equal(third.written, 1);
  assert.match(drive.get(u1Id).content, /pushed: true[\s\S]*first, edited/);
  assert.equal(notes().length, 3);
  assert.deepEqual(store[TO_READ_PUSHED_KEY], { u1: true });

  // Marking u2 read in the Kanban rewrites its file with read: true.
  entries[entryId("paperAnnotations", "u2")].value = { ...ann("u2", "underline", "second [2]"), read: true };
  assert.equal((await syncToReadFolder(client, entries, storage)).written, 1);
  assert.match(fileOf("u2")[1].content, /pushed: false\nread: true/);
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

test("a dragged gap moves a card and the siblings below it, not its parent", () => {
  const children = { "": ["a", "b", "c"], a: [], b: ["b1"], b1: [], c: [] };
  const getSize = () => ({ width: 100, height: 30 });
  const plain = layoutMindMap({ rootId: "", getChildren: (id) => children[id], getSize });
  const offsets = { b: 40 };
  const moved = layoutMindMap({ rootId: "", getChildren: (id) => children[id], getSize, getOffset: (id) => offsets[id] || 0 });
  const dy = (id) => moved.boxes.get(id).y - plain.boxes.get(id).y;
  // Everything shifts down together by the root's own move; relative to the
  // root, a stays, b (with b1) and c move down 40.
  const rootShift = dy("");
  assert.equal(dy("a") - rootShift, 0);
  assert.equal(dy("b") - rootShift, 40);
  assert.equal(dy("b1") - rootShift, 40);
  assert.equal(dy("c") - rootShift, 40);
  assert.equal(moved.offsets.get("b"), 40);
});

test("a dragged gap can close to touching but never overlap a sibling", () => {
  const children = { "": ["a", "b"], a: [], b: [] };
  const getSize = () => ({ width: 100, height: 30 });
  const layout = layoutMindMap({ rootId: "", getChildren: (id) => children[id], getSize, getOffset: (id) => (id === "b" ? -100 : 0) });
  const a = layout.boxes.get("a");
  const b = layout.boxes.get("b");
  assert.equal(b.y, a.y + a.height);
  assert.equal(layout.offsets.get("b"), -10);
});
