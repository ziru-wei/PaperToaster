// Heading inference on a paper in the older ACM SIGCHI template: unnumbered
// headings told apart by their look (ALL CAPS bold, Title Case bold, italic).
import test from "node:test";
import assert from "node:assert/strict";
import { buildOutlineGuidedArtifacts } from "../src/pdf/outline-guided-core.js";
const W = 612, H = 792;
const BODY = "This is ordinary body text that runs on long enough to look like a paragraph in the paper.";
function page(pageNum, lines) {
  const textItems = [], blocks = [];
  let y = 72;
  for (const line of lines) {
    if (line.gap) { y += line.gap; continue; }
    if (line.body) {
      const top = y;
      for (let i = 0; i < line.body; i += 1) { textItems.push({ text: BODY, x: 54, y, width: 240, height: 10, fontName: "TimesNewRomanPSMT", fontSize: 10 }); y += 12; }
      blocks.push({ kind: "paragraph", text: Array(line.body).fill(BODY).join(" "), bbox: { x: 54, y: top, width: 240, height: y - top } });
      y += 6; continue;
    }
    const item = { text: line.text, x: line.x ?? 54, y: line.y ?? y, width: line.text.length * 5, height: line.size || 9, fontName: line.font || "Arial-BoldMT", fontSize: line.size || 9 };
    textItems.push(item);
    if (line.y == null) y += (line.size || 9) + 4;
  }
  return { pageNum, width: W, height: H, textItems, blocks, markdown: textItems.map((i) => i.text).join("\n\n") };
}
const pages = [
  page(1, [
    { text: "A Study of Things", size: 18, font: "Arial-BoldMT", x: 150 },
    { text: "Ann Author, Ben Writer, Cat Coder", size: 12, font: "TimesNewRomanPS-BoldMT", x: 330 },
    { gap: 40 },
    { text: "ABSTRACT" }, { body: 6 },
    { text: "Author Keywords" }, { text: "Things; studies", font: "TimesNewRomanPSMT", size: 10 },
    { text: "ACM Classification Keywords" }, { text: "H.5.2 User Interfaces", font: "TimesNewRomanPSMT", size: 10 }, { gap: 6 },
    { text: "INTRODUCTION" }, { body: 8 },
    { text: "Ann Conf 2014, April 26, Somewhere", font: "TimesNewRomanPSMT", size: 8, y: 740 }
  ]),
  page(2, [
    { text: "EVALUATING EFFECTIVENESS OF SYSTEMS AND" }, { text: "TOOLS" }, { body: 6 },
    { text: "Importance" }, { body: 6 },
    { text: "Flexibility", font: "Arial-ItalicMT" }, { body: 6 },
    { text: "CONCLUSION" }, { body: 6 },
    { text: "Ann Conf 2014, April 26, Somewhere", font: "TimesNewRomanPSMT", size: 8, y: 740 }
  ])
];

function infer(title = null) {
  const result = buildOutlineGuidedArtifacts({ parsed: { pages }, pdfFacts: { outlineAvailable: false, title, author: "" }, pdfTextPages: [] });
  return { title: result.title, outline: result.outlineArtifact.outline.map((item) => `${item.depth} ${item.title}`), markdown: result.markdown };
}

test("SIGCHI-style headings: keywords, authors, footers left out; wrapped heading joined; levels by look", () => {
  assert.deepEqual(infer().outline, [
    "0 ABSTRACT",
    "0 INTRODUCTION",
    "0 EVALUATING EFFECTIVENESS OF SYSTEMS AND TOOLS",
    "1 Importance",
    "2 Flexibility",
    "0 CONCLUSION"
  ]);
});

test("a heading joined from two lines leaves no stray second line in the Markdown", () => {
  const { markdown } = infer();
  assert.match(markdown, /^## EVALUATING EFFECTIVENESS OF SYSTEMS AND TOOLS$/m);
  assert.doesNotMatch(markdown, /^TOOLS$/m);
});

test("a template's leftover metadata title gives way to the title on the first page", () => {
  assert.equal(infer("SIGCHI Conference Paper Format").title, "A Study of Things");
  assert.equal(infer("A Study of Things").title, "A Study of Things");
});
