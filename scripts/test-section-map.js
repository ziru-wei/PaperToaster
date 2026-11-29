import test from "node:test";
import assert from "node:assert/strict";
import {
  SECTION_COLOR,
  SUBSECTION_COLOR,
  buildSectionCards,
  locateHeading,
  selectMainSections
} from "../src/mindmap/section-map.js";

const outline = (rows) => rows.map(([depth, title, page = 1]) => ({ depth, title, page }));
const titles = (sections) => sections.map((section) => [section.title, section.children.map((child) => child.title)]);

test("main sections run after Related Work and before Discussion, with direct subsections", () => {
  const result = selectMainSections(outline([
    [0, "Abstract"], [0, "1 Introduction"], [0, "2 Related Works"], [1, "2.1 Sketching"],
    [0, "3 System"], [1, "3.1 Architecture"], [2, "3.1.1 Server"], [1, "3.2 Interaction"],
    [0, "4 Study"], [1, "4.1 Participants"], [0, "5 Results and Discussion"],
    [0, "6 Discussion"], [1, "6.1 Limitations"], [0, "7 Conclusion"], [0, "References"]
  ]));
  assert.deepEqual(titles(result.sections), [
    ["3 System", ["3.1 Architecture", "3.2 Interaction"]],
    ["4 Study", ["4.1 Participants"]],
    ["5 Results and Discussion", []]
  ]);
  assert.equal(result.start, "2 Related Works");
  assert.equal(result.end, "6 Discussion");
  assert.equal(result.startFallback, false);
});

test("Background counts as Related Work; Conclusion ends the range when there is no Discussion", () => {
  const result = selectMainSections(outline([
    [0, "I. Introduction"], [0, "II. Background"], [0, "III. Method"], [0, "IV. Evaluation"],
    [0, "V. Conclusion"], [0, "Acknowledgments"]
  ]));
  assert.deepEqual(titles(result.sections), [["III. Method", []], ["IV. Evaluation", []]]);
  assert.equal(result.end, "V. Conclusion");
});

test("without Related Work the range starts after the Introduction, and stops at back matter", () => {
  const result = selectMainSections(outline([
    [0, "Introduction"], [0, "Method"], [0, "Results"], [0, "References"], [0, "Appendix A"]
  ]));
  assert.deepEqual(titles(result.sections), [["Method", []], ["Results", []]]);
  assert.equal(result.startFallback, true);
  assert.equal(result.end, "References");
});

test("an outline with the paper's title on top lists its sections one level down", () => {
  const result = selectMainSections(outline([
    [0, "A Paper"], [1, "1 Introduction"], [1, "2 Related Work"], [1, "3 Design"], [2, "3.1 Goals"], [1, "4 Discussion"]
  ]));
  assert.deepEqual(titles(result.sections), [["3 Design", ["3.1 Goals"]]]);
});

const item = (str, x, y, size = 10, width = str.length * size * 0.5, fontName = "") => ({ str, x, y, size, width, fontName });

test("a heading is found as its own text run, not inside body text", () => {
  const items = [
    item("We describe the system design below and in", 54, 700),
    item("3", 54, 650, 12, 6, "Times-Bold"),
    item("System Design", 72, 650, 12, 80, "Times-Bold"),
    item("Body text in the other column", 316, 650)
  ];
  const found = locateHeading(items, "3 System Design", { page: 2 });
  assert.equal(found.text, "3 System Design");
  assert.equal(found.rects.length, 1);
  assert.equal(found.rects[0].page, 2);
  assert.equal(found.rects[0].x1, 54);
  assert.equal(found.rects[0].x2, 152);
});

test("numbering inside the run, and headings wrapping onto a second line", () => {
  assert.equal(locateHeading([item("3.1  Architecture", 54, 500)], "3.1 Architecture").text, "3.1  Architecture".replace(/\s+/g, " "));
  const wrapped = locateHeading([
    item("3.2 Interaction Techniques for", 54, 500, 10),
    item("Large Displays", 54, 488, 10)
  ], "3.2 Interaction Techniques for Large Displays");
  assert.equal(wrapped.rects.length, 2);
  assert.equal(locateHeading([item("Nothing here", 54, 500)], "Method"), null);
});

test("section cards: cyan sections under the title, gray subsections under their section", () => {
  const found = (text) => ({ text, rects: [{ page: 1, x1: 0, y1: 0, x2: 10, y2: 10 }] });
  const sections = [
    { title: "3 System", page: 1, found: found("3 System"), children: [{ title: "3.1 Parts", page: 1, found: found("3.1 Parts") }] },
    { title: "4 Study", page: 1, found: null, children: [] }
  ];
  const { putAnnotations, putNodes, counts } = buildSectionCards({ documentKey: "doc", sections });
  assert.deepEqual(putAnnotations.map((annotation) => [annotation.text, annotation.color]), [["3 System", SECTION_COLOR], ["3.1 Parts", SUBSECTION_COLOR]]);
  const [system, parts, study] = putNodes;
  assert.equal(system.parentId, "");
  assert.equal(parts.parentId, system.id);
  assert.equal(study.parentId, "");
  assert.equal(study.text, "4 Study");
  assert.deepEqual(counts.notFound, ["4 Study"]);

  // A second click finds everything already there.
  const again = buildSectionCards({ documentKey: "doc", sections, nodes: putNodes, annotations: putAnnotations });
  assert.equal(again.putNodes.length, 0);
  assert.equal(again.putAnnotations.length, 0);
});

test("run-in headings, outline titles that differ near the end, and wraps beside the other column", () => {
  const runIn = locateHeading([
    item("4.1", 54, 500, 10, 14, "Times-Bold"),
    item("Participants. We recruited twelve people from campus.", 72, 500, 10, 220)
  ], "4.1 Participants");
  assert.ok(runIn);
  assert.equal(runIn.text, "4.1 Participants");
  assert.ok(runIn.rects[0].x2 < 72 + 220 / 2, "the highlight stops at the heading");

  const longer = locateHeading([item("3 Designing AgentHand: An Overview of the System", 54, 600, 12, 260, "Bold")],
    "3 Designing AgentHand: Overview");
  assert.ok(longer);

  const wrapped = locateHeading([
    item("3.2 Interaction Techniques for", 54, 500, 10),
    item("other column body text", 316, 495, 10),
    item("Large Displays", 54, 488, 10)
  ], "3.2 Interaction Techniques for Large Displays");
  assert.equal(wrapped.rects.length, 2);

  // A word inside body text is not a heading, even loosely.
  assert.equal(locateHeading([item("as the participants said in the study,", 54, 500)], "Participants"), null);
});
