import test from "node:test";
import assert from "node:assert/strict";
import {
  SECTION_COLOR,
  SUBSECTION_COLOR,
  buildSectionCards,
  buildOutlineCards,
  buildSubheadingCards,
  outlineWithKeys,
  withAncestors,
  findChildEntries,
  locateAtDestination,
  locateHeading,
  selectMainSections
} from "../src/mindmap/section-map.js";
import { createNodeAt } from "../src/mindmap/mindmap-model.js";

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

test("running again updates the edited map in place", () => {
  const found = (text) => ({ text, rects: [{ page: 2, x1: 0, y1: 0, x2: 10, y2: 10 }] });
  const first = buildSectionCards({ documentKey: "doc", sections: [
    { title: "3 System", page: 2, found: found("3 System"), children: [{ title: "3.1 Parts", page: 2, found: null }] }
  ] });
  let nodes = first.putNodes;
  const annotations = first.putAnnotations;
  const [system, parts] = nodes;
  assert.equal(parts.text, "3.1 Parts");
  // The person renames and moves the section, and adds a card under the plain subsection.
  const userCard = createNodeAt(nodes, { documentKey: "doc", parentId: parts.id, text: "my note" });
  const other = createNodeAt(nodes, { documentKey: "doc", parentId: "", text: "elsewhere" });
  nodes = [...nodes.map((node) => (node.id === system.id ? { ...node, text: "Renamed", parentId: other.id } : node)), userCard, other];

  // Now the subsection is found, and the paper gained a section.
  const again = buildSectionCards({ documentKey: "doc", nodes, annotations, sections: [
    { title: "3 System", page: 2, found: found("3 System"), children: [{ title: "3.1 Parts", page: 2, found: found("3.1 Parts") }] },
    { title: "4 Study", page: 3, found: null, children: [] }
  ] });
  const byId = new Map(again.putNodes.map((node) => [node.id, node]));
  assert.equal(byId.has(system.id), false, "the moved, renamed section is left alone");
  const upgraded = byId.get(parts.id);
  assert.ok(upgraded.annotationId, "the plain subsection got its highlight");
  assert.equal(upgraded.text, "");
  assert.equal(upgraded.parentId, system.id);
  assert.equal(byId.has(userCard.id), false);
  assert.equal(again.putAnnotations.length, 1);
  const added = again.putNodes.filter((node) => !nodes.some((item) => item.id === node.id));
  assert.deepEqual(added.map((node) => [node.text, node.parentId]), [["4 Study", ""]]);

  // Cards from before sectionKey existed are taken over, not doubled.
  const legacy = nodes.map(({ sectionKey, ...node }) => node);
  const third = buildSectionCards({ documentKey: "doc", nodes: legacy, annotations, sections: [
    { title: "3 System", page: 2, found: found("3 System"), children: [] }
  ] });
  assert.equal(third.putAnnotations.length, 0);
  assert.ok(third.putNodes.every((node) => legacy.some((item) => item.id === node.id)));
});

test("the outline's destination points at the heading line", () => {
  const items = [
    item("Body text above the heading in this column.", 54, 520),
    item("7", 54, 500, 12, 7, "Bold"),
    item("LIMITATIONS AND FUTURE WORK", 68, 500, 12, 170, "Bold"),
    item("Right column body text at the same height", 316, 500),
    item("Our study has limitations. Future work will", 54, 486)
  ];
  const found = locateAtDestination(items, "7 Limitation And Future Work", { page: 9, x: 54, y: 514 });
  assert.equal(found.text, "7 LIMITATIONS AND FUTURE WORK");
  assert.equal(found.rects.length, 1);
  assert.equal(found.rects[0].page, 9);
  assert.ok(found.rects[0].x2 < 316, "stays in its column");

  // Run-in heading at the destination.
  const runIn = locateAtDestination([item("Participants. We recruited twelve people.", 54, 400, 10, 200)],
    "4.1 Participants", { page: 1, x: 54, y: 410 });
  assert.equal(runIn.text, "4.1 Participants");
  assert.ok(runIn.rects[0].x2 < 54 + 100);

  // Text that does not read like the title: searched for instead, unless trusted.
  const garbled = [item("\u0013\u0014\u0015\u0016", 54, 500, 12, 80)];
  assert.equal(locateAtDestination(garbled, "Method", { page: 1, x: 54, y: 512 }), null);
  assert.equal(locateAtDestination(garbled, "Method", { page: 1, x: 54, y: 512, trust: true }).text, "Method");
});

test("headings the button made in cyan and gray turn purple and lavender, unless recolored", () => {
  const found = (text) => ({ text, rects: [{ page: 1, x1: 0, y1: 0, x2: 10, y2: 10 }] });
  const sections = [{ title: "3 System", page: 1, found: found("3 System"), children: [
    { title: "3.1 Parts", page: 1, found: found("3.1 Parts") },
    { title: "3.2 More", page: 1, found: found("3.2 More") }
  ] }];
  const first = buildSectionCards({ documentKey: "doc", sections });
  assert.deepEqual(first.putAnnotations.map((annotation) => annotation.color), ["purple", "lavender", "lavender"]);
  // As an earlier version made them, and the person recolored one to yellow.
  const old = first.putAnnotations.map((annotation, index) => ({ ...annotation, color: ["cyan", "gray", "yellow"][index] }));
  const again = buildSectionCards({ documentKey: "doc", sections, nodes: first.putNodes, annotations: old });
  assert.deepEqual(again.putAnnotations.map((annotation) => [annotation.text, annotation.color]), [["3 System", "purple"], ["3.1 Parts", "lavender"]]);
  assert.equal(again.counts.recolored, 2);
});

test("headings under a subsection: the next outline level, purple underlines under its card", () => {
  const entries = outline([
    [0, "2 Related Work"], [0, "3 System"], [1, "3.1 Parts"], [2, "3.1.1 Server"], [3, "3.1.1.1 Deep"], [2, "3.1.2 Client"],
    [1, "3.2 More"], [2, "3.2.1 Other"], [0, "4 Discussion"]
  ]);
  const { children } = findChildEntries(entries, "section:system/parts");
  assert.deepEqual(children.map((entry) => entry.title), ["3.1.1 Server", "3.1.2 Client"]);
  assert.equal(findChildEntries(entries, "section:system/missing"), null);
  assert.deepEqual(findChildEntries(entries, "section:system/parts/server").children.map((entry) => entry.title), ["3.1.1.1 Deep"]);

  const found = (text) => ({ text, rects: [{ page: 1, x1: 0, y1: 0, x2: 10, y2: 10 }] });
  const parent = { id: "node-parts", sectionKey: "section:system/parts", parentId: "", order: 1, createdAt: 1 };
  const headings = children.map((entry) => ({ ...entry, found: found(entry.title) }));
  const first = buildSubheadingCards({ documentKey: "doc", parent, headings, nodes: [parent] });
  assert.deepEqual(first.putAnnotations.map((annotation) => [annotation.color, annotation.style]), [["purple", "line"], ["purple", "line"]]);
  assert.ok(first.putNodes.every((node) => node.parentId === parent.id));
  assert.equal(first.putNodes[0].sectionKey, "section:system/parts/server");
  const again = buildSubheadingCards({ documentKey: "doc", parent, headings, nodes: [parent, ...first.putNodes], annotations: first.putAnnotations });
  assert.equal(again.putNodes.length, 0);
  assert.equal(again.putAnnotations.length, 0);
});

test("the heading picker: levels and keys, ancestors, and cards where the button would put them", () => {
  const entries = outline([
    [0, "A Paper"], [1, "ABSTRACT"], [1, "INTRODUCTION"], [1, "SYSTEMS RESEARCH CLAIMS"], [2, "Generality"], [3, "Viscosity"], [1, "DISCUSSION"]
  ]);
  const keyed = outlineWithKeys(entries);
  assert.deepEqual(keyed.map((entry) => [entry.title, entry.level]), [
    ["ABSTRACT", 0], ["INTRODUCTION", 0], ["SYSTEMS RESEARCH CLAIMS", 0], ["Generality", 1], ["Viscosity", 2], ["DISCUSSION", 0]
  ]);
  assert.equal(keyed[4].sectionKey, "section:systemsresearchclaims/generality/viscosity");
  const chosen = withAncestors(keyed, ["section:systemsresearchclaims/generality/viscosity"]);
  assert.deepEqual(chosen.map((entry) => entry.title), ["SYSTEMS RESEARCH CLAIMS", "Generality", "Viscosity"]);

  const found = (text) => ({ text, rects: [{ page: 1, x1: 0, y1: 0, x2: 10, y2: 10 }] });
  const { putNodes, putAnnotations } = buildOutlineCards({ documentKey: "doc", entries: chosen.map((entry) => ({ ...entry, found: found(entry.title) })) });
  assert.deepEqual(putAnnotations.map((annotation) => [annotation.color, annotation.style]), [["purple", "fill"], ["lavender", "fill"], ["purple", "line"]]);
  assert.equal(putNodes[0].parentId, "");
  assert.equal(putNodes[1].parentId, putNodes[0].id);
  assert.equal(putNodes[2].parentId, putNodes[1].id);
  // The same keys as the button's, so neither doubles the other.
  const button = buildSectionCards({ documentKey: "doc", nodes: putNodes, annotations: putAnnotations, sections: [
    { title: "SYSTEMS RESEARCH CLAIMS", page: 1, found: found("SYSTEMS RESEARCH CLAIMS"), children: [{ title: "Generality", page: 1, found: found("Generality") }] }
  ] });
  assert.equal(button.putAnnotations.length, 0);
  assert.equal(button.counts.added, 0);
});
