import test from "node:test";
import assert from "node:assert/strict";
import { areaRectKey, getAreaHighlights, isAreaImageCurrent } from "../src/pdf/render-area.js";

const area = { id: "a", kind: "area", page: 2, rects: [{ page: 2, x1: 100, y1: 200, x2: 300, y2: 400 }] };

test("an area's key is its page and rectangle", () => {
  assert.equal(areaRectKey(area), "2:100,200,300,400");
  assert.equal(areaRectKey({ ...area, rects: [{ x1: 1.234, y1: 2, x2: 3, y2: 4 }] }), "2:1.23,2,3,4");
});

test("cached pixels count only for the place they were drawn for", () => {
  assert.equal(isAreaImageCurrent({ dataUrl: "x", rectKey: "2:100,200,300,400" }, area), true);
  assert.equal(isAreaImageCurrent({ dataUrl: "x", rectKey: "2:100,200,300,450" }, area), false);
  // A screenshot cached before areas were places carries no key.
  assert.equal(isAreaImageCurrent({ dataUrl: "x" }, area), false);
  assert.equal(isAreaImageCurrent(null, area), false);
});

test("highlights on the area's page that touch it are drawn in it", () => {
  const inside = { id: "h1", kind: "text", page: 2, createdAt: 2, rects: [{ page: 2, x1: 120, y1: 250, x2: 280, y2: 262 }] };
  const crossing = { id: "h2", kind: "text", page: 2, createdAt: 1, rects: [
    { page: 2, x1: 250, y1: 390, x2: 500, y2: 402 },
    { page: 2, x1: 50, y1: 600, x2: 500, y2: 612 }
  ] };
  const otherPage = { id: "h3", kind: "text", page: 3, rects: [{ page: 3, x1: 120, y1: 250, x2: 280, y2: 262 }] };
  const ink = { id: "i", kind: "ink", page: 2, rects: [] };
  const found = getAreaHighlights([inside, crossing, otherPage, ink, area], area);
  assert.deepEqual(found.map((item) => item.annotation.id), ["h2", "h1"]);
  assert.equal(found[0].rects.length, 1);
});
