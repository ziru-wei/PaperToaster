// "Map the sections": one click puts a paper's main sections and their
// subsections into its mind map, as if the person had highlighted each heading
// in the PDF by hand: section headings in purple, subsection headings in lavender,
// sections under the paper's title and subsections under their section.
//
// The main sections are the ones after Related Work and before Discussion
// (neither included). Pure logic, so it runs the same in the panel and in tests;
// reading the PDF itself is in section-map-pdf.js.

import { createNodeAt, createRecordId } from "./mindmap-model.js";

export const SECTION_COLOR = "purple";
export const SUBSECTION_COLOR = "lavender";
// What the button used before purple and lavender existed: its headings still
// in these colors are moved to the new ones on the next run.
const LEGACY_COLORS = { [SECTION_COLOR]: "cyan", [SUBSECTION_COLOR]: "gray" };

// Leading numbering on a heading: "3", "3.1", "3.1.", "III.", "A.", "A.1".
const NUMBERING = /^\s*(?:(?:\d+|[ivxlc]+|[a-z])(?:\.\d+)*\.?|§\s*\d+(?:\.\d+)*)\s+(?=\S)/i;

export function stripNumbering(title) {
  const text = String(title || "").trim();
  const stripped = text.replace(NUMBERING, "");
  // A heading that is only a word like "A" or "I" is not numbering plus nothing.
  return stripped || text;
}

// Lowercase letters and digits only: what headings are compared by.
export function normalizeHeadingText(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/ﬁ/g, "fi")
    .replace(/ﬂ/g, "fl")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

function core(title) {
  return normalizeHeadingText(stripNumbering(title));
}

// Where the main sections start: right after the last of these.
export function isRelatedWorkHeading(title) {
  const text = core(title);
  return /relatedwork|relatedliterature|relatedresearch|relatedstudies|priorwork|previouswork|literaturereview|reviewofliterature|stateoftheart/.test(text)
    || /^background/.test(text);
}

export function isIntroductionHeading(title) {
  return /^introduction/.test(core(title));
}

// Where they end: at Discussion. "Results and Discussion" is a main section.
export function isDiscussionHeading(title) {
  return /^(generaldiscussion|discussion)/.test(core(title));
}

// When there is no Discussion: the closing sections.
export function isClosingHeading(title) {
  return /^(conclusions?|concludingremarks|summary|limitations?|futurework|implications)/.test(core(title));
}

// Never main sections: back matter and front matter.
export function isBackMatterHeading(title) {
  return /^(references?|bibliography|acknowledge?ments?|appendix|appendices|supplementary|funding|ethicsstatement|authorcontributions)/.test(core(title));
}

export function isFrontMatterHeading(title) {
  return /^(abstract|keywords|ccsconcepts|acmreferenceformat)/.test(core(title));
}

// `entries`: the paper's outline in reading order, [{ title, depth, page, y? }].
// Resolves to { sections: [{ ...entry, children: [entry] }], start, end }:
// `start` / `end` name the headings the range runs between ("" when it runs
// from the first section or to the last), and `startFallback` says the range
// started after the Introduction because there was no Related Work.
export function selectMainSections(entries) {
  const list = (entries || []).filter((entry) => String(entry?.title || "").trim());
  if (!list.length) return { sections: [], start: "", end: "", startFallback: false };
  const minDepth = Math.min(...list.map((entry) => entry.depth || 0));
  // An outline with the paper's title as its only top entry lists the sections one level down.
  let sectionDepth = minDepth;
  const top = list.filter((entry) => (entry.depth || 0) === minDepth);
  if (top.length === 1 && list.some((entry) => (entry.depth || 0) === minDepth + 1)) sectionDepth = minDepth + 1;

  const sections = [];
  list.forEach((entry, index) => {
    const depth = entry.depth || 0;
    if (depth === sectionDepth) sections.push({ ...entry, index, children: [] });
    else if (depth === sectionDepth + 1 && sections.length) {
      const parent = sections.at(-1);
      // Only direct subsections: nothing at or above the section's level came in between.
      const between = list.slice(parent.index + 1, index);
      if (!between.some((item) => (item.depth || 0) <= sectionDepth)) parent.children.push({ ...entry });
    }
  });

  // Back matter ends everything.
  let last = sections.findIndex((section) => isBackMatterHeading(section.title));
  if (last < 0) last = sections.length;

  let startIndex = -1;
  for (let i = 0; i < last; i += 1) {
    if (isDiscussionHeading(sections[i].title) || isClosingHeading(sections[i].title)) break;
    if (isRelatedWorkHeading(sections[i].title)) startIndex = i;
  }
  let startFallback = false;
  if (startIndex < 0) {
    startIndex = sections.slice(0, last).findIndex((section) => isIntroductionHeading(section.title));
    startFallback = true;
  }
  let endIndex = sections.findIndex((section, i) => i > startIndex && i < last && isDiscussionHeading(section.title));
  if (endIndex < 0) endIndex = sections.findIndex((section, i) => i > startIndex && i < last && isClosingHeading(section.title));
  if (endIndex < 0) endIndex = last;

  const chosen = sections
    .slice(startIndex + 1, endIndex)
    .filter((section) => !isFrontMatterHeading(section.title))
    .map(({ index, ...section }) => section);
  return {
    sections: chosen,
    start: startIndex >= 0 ? sections[startIndex].title : "",
    end: endIndex < sections.length ? sections[endIndex].title : "",
    startFallback
  };
}

// ---- Finding a heading on its page ----
//
// `items`: a page's text runs in PDF points (y up): [{ str, x, y (baseline),
// width, size (font size) }]. Resolves to { text, rects } (one rect per line,
// as a highlight would have) or null.

function groupLines(items) {
  const sorted = items
    .filter((item) => item.str && item.str.trim() && item.size > 0)
    .sort((left, right) => (right.y - left.y) || (left.x - right.x));
  const lines = [];
  for (const item of sorted) {
    const line = lines.find((candidate) => Math.abs(candidate.y - item.y) <= Math.min(candidate.size, item.size) * 0.35);
    if (line) {
      line.items.push(item);
      line.size = Math.max(line.size, item.size);
    } else {
      lines.push({ y: item.y, size: item.size, items: [item] });
    }
  }
  for (const line of lines) line.items.sort((left, right) => left.x - right.x);
  return lines.sort((left, right) => right.y - left.y);
}

// The normalized text of a run of items, with each character's item.
function indexItems(items) {
  let text = "";
  const owners = [];
  const starts = new Set();
  const ends = new Set();
  items.forEach((item, index) => {
    const normalized = normalizeHeadingText(item.str);
    if (!normalized) return;
    starts.add(text.length);
    // A run like "3.1  Architecture": the heading also starts after its numbering.
    const rest = normalizeHeadingText(stripNumbering(item.str));
    if (rest && rest !== normalized && normalized.endsWith(rest)) starts.add(text.length + normalized.length - rest.length);
    for (const char of normalized) {
      text += char;
      owners.push(index);
    }
    ends.add(text.length);
  });
  return { text, owners, starts, ends };
}

function isNumberingText(value) {
  return /^\s*(?:(?:\d+|[ivxlc]+|[a-z])(?:\.\d+)*\.?|§)\s*$/i.test(String(value || ""));
}

function itemRect(item) {
  return { x1: item.x, y1: item.y - item.size * 0.22, x2: item.x + item.width, y2: item.y + item.size * 0.8 };
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
}

// Tries the strictest reading first: the heading as its own text run(s). Then,
// for headings that run into their paragraph ("Participants. We recruited…")
// or whose outline title differs a little from the printed one, looser ones.
export function locateHeading(items, title, { page = 1, y = null } = {}) {
  const fullTarget = core(title);
  if (!fullTarget) return null;
  const lines = groupLines(items || []);
  if (!lines.length) return null;
  const bodySize = median((items || []).filter((item) => item.str?.trim()).map((item) => item.size));

  const runs = [];
  lines.forEach((line, index) => {
    runs.push({ items: line.items, lines: 1 });
    // A heading that wraps onto a second line (in two columns, the next line
    // by height may be the other column's, so look a few lines down).
    for (const next of lines.slice(index + 1, index + 4)) {
      if (line.y - next.y > Math.max(line.size, next.size) * 1.8) break;
      runs.push({ items: [...line.items, ...next.items], lines: 2 });
    }
  });

  const search = (target, { looseEnd }) => {
    let best = null;
    for (const run of runs) {
      const runItems = run.items;
      const { text, owners, starts, ends } = indexItems(runItems);
      let from = text.indexOf(target);
      while (from >= 0) {
        const to = from + target.length;
        if (starts.has(from) && (looseEnd || ends.has(to))) {
          let first = owners[from];
          const lastItem = owners[to - 1];
          const before = runItems[first - 1];
          // Numbering just before ("3", "3.1") belongs to the heading.
          if (before && isNumberingText(before.str) && before.x < runItems[first].x) first -= 1;
          const covered = runItems.slice(first, lastItem + 1);
          const size = Math.max(...covered.map((item) => item.size));
          let score = 0;
          if (bodySize && size > bodySize * 1.05) score += 3;
          if (/bold|black|heavy|semibold|medium/i.test(covered.map((item) => item.fontName || "").join(" "))) score += 1;
          // It starts its line (or its column): nothing just before it on the line.
          const previous = runItems[first - 1];
          if (!previous || covered[0].x - (previous.x + previous.width) > size * 2) score += 2;
          else if (looseEnd) score -= 3;
          if (ends.has(to)) score += 1;
          if (Number.isFinite(y)) score -= Math.min(4, Math.abs(covered[0].y - y) / 100);
          score -= run.lines - 1;
          // When the match ends inside a run, the highlight stops where the heading does.
          const last = runItems[lastItem];
          const lastText = normalizeHeadingText(last.str);
          const lastStart = owners.indexOf(lastItem);
          const share = ends.has(to) || !lastText ? 1 : Math.min(1, (to - lastStart) / lastText.length);
          if (!best || score > best.score) best = { score, covered, share, exact: ends.has(to) };
        }
        from = text.indexOf(target, from + 1);
      }
    }
    // A loose match must still look like a heading: starting its line, or set larger or bold.
    if (best && looseEnd && best.score < 1) return null;
    return best;
  };

  let best = search(fullTarget, { looseEnd: false }) || search(fullTarget, { looseEnd: true });
  // An outline title can differ from the printed heading near its end
  // ("Design of AgentHand" printed as "Design of AgentHand: Overview", or the
  // other way round): match its start.
  if (!best && fullTarget.length >= 16) {
    best = search(fullTarget.slice(0, Math.max(12, Math.round(fullTarget.length * 0.6))), { looseEnd: true });
    if (best) best.exact = false;
  }
  if (!best) return null;

  const rects = [];
  best.covered.forEach((item, index) => {
    const rect = { page, ...itemRect(item) };
    if (index === best.covered.length - 1 && best.share < 1) rect.x2 = item.x + item.width * best.share;
    const line = rects.find((other) => Math.abs((other.y1 + other.y2) / 2 - (rect.y1 + rect.y2) / 2) <= item.size * 0.35);
    if (line) {
      line.x1 = Math.min(line.x1, rect.x1);
      line.x2 = Math.max(line.x2, rect.x2);
      line.y1 = Math.min(line.y1, rect.y1);
      line.y2 = Math.max(line.y2, rect.y2);
    } else {
      rects.push(rect);
    }
  });
  const printed = best.covered.map((item) => item.str).join(" ").replace(/\s+/g, " ").trim();
  // A heading cut out of a longer run is named by its outline title.
  const text = best.exact ? printed : String(title || "").replace(/\s+/g, " ").trim();
  return { text, rects };
}

// The heading at an outline entry's destination: the PDF's own table of
// contents names the page and the top (and often the left) of each heading,
// so the line there is the heading, whatever its wording. `y` is the
// destination's top, `x` its left (or null). Resolves like locateHeading, or
// null when the line there does not read like the title (then search instead).
// `trust`: take the line there even when its text does not read like the
// title (its text may be garbled in the PDF); a last resort after searching.
export function locateAtDestination(items, title, { page = 1, x = null, y = null, trust = false } = {}) {
  if (!Number.isFinite(y)) return null;
  const target = core(title);
  if (!target) return null;
  const lines = groupLines(items || []);
  const segmentOf = (line) => {
    const inColumn = line.items.filter((item) => !Number.isFinite(x) || item.x + item.width > x - 4);
    if (!inColumn.length) return [];
    // From the first run at the destination's left, along the line while the runs stay close.
    const segment = [inColumn[0]];
    for (const item of inColumn.slice(1)) {
      const last = segment.at(-1);
      if (item.x - (last.x + last.width) > Math.max(item.size, last.size) * 2.5) break;
      segment.push(item);
    }
    return segment;
  };
  const readable = (segment) => normalizeHeadingText(stripNumbering(segment.map((item) => item.str).join(" ")));
  // The first line whose top is at or just below the destination's top.
  const candidates = lines.filter((line) => line.y + line.size * 0.8 <= y + line.size * 1.2 && line.y >= y - 80);
  for (const line of candidates.slice(0, 3)) {
    let segment = segmentOf(line);
    let text = readable(segment);
    if (!segment.length || (!text && !trust)) continue;
    const head = target.slice(0, Math.min(6, target.length));
    const reads = Boolean(text) && (text.startsWith(head) || target.startsWith(text.slice(0, Math.min(6, text.length))));
    if (!reads && !trust) continue;
    if (!reads) {
      // Only the line itself: nothing to compare its length with.
      const rects = [{ page, ...segment.reduce((box, item) => {
        const rect = itemRect(item);
        return box ? { x1: Math.min(box.x1, rect.x1), y1: Math.min(box.y1, rect.y1), x2: Math.max(box.x2, rect.x2), y2: Math.max(box.y2, rect.y2) } : rect;
      }, null) }];
      return { text: String(title || "").replace(/\s+/g, " ").trim(), rects };
    }
    // A heading that wraps: the next line continues it.
    if (text.length < target.length && target.startsWith(text)) {
      const index = lines.indexOf(line);
      const next = lines[index + 1];
      if (next && line.y - next.y <= Math.max(line.size, next.size) * 1.8) {
        const more = segmentOf(next).filter((item) => !Number.isFinite(x) || Math.abs(item.x - segment[0].x) < line.size * 6 || item.x > segment[0].x);
        if (more.length && target.startsWith(readable([...segment, ...more]).slice(0, target.length))) {
          segment = [...segment, ...more];
          text = readable(segment);
        }
      }
    }
    // A heading that runs into its paragraph stops where the title does.
    let share = 1;
    let exact = true;
    if (text.length > target.length + 2 && text.startsWith(target)) {
      exact = false;
      let seen = normalizeHeadingText(stripNumbering(segment[0].str)).length;
      let cut = 0;
      while (cut < segment.length - 1 && seen < target.length) {
        cut += 1;
        seen += normalizeHeadingText(segment[cut].str).length;
      }
      const lastText = normalizeHeadingText(cut === 0 ? stripNumbering(segment[0].str) : segment[cut].str);
      const over = seen - target.length;
      share = lastText.length ? Math.max(0.05, (lastText.length - over) / lastText.length) : 1;
      segment = segment.slice(0, cut + 1);
    }
    const rects = [];
    segment.forEach((item, index) => {
      const rect = { page, ...itemRect(item) };
      if (index === segment.length - 1 && share < 1) rect.x2 = item.x + item.width * share;
      const same = rects.find((other) => Math.abs((other.y1 + other.y2) / 2 - (rect.y1 + rect.y2) / 2) <= item.size * 0.35);
      if (same) {
        same.x1 = Math.min(same.x1, rect.x1);
        same.x2 = Math.max(same.x2, rect.x2);
        same.y1 = Math.min(same.y1, rect.y1);
        same.y2 = Math.max(same.y2, rect.y2);
      } else {
        rects.push(rect);
      }
    });
    const printed = segment.map((item) => item.str).join(" ").replace(/\s+/g, " ").trim();
    return { text: exact ? printed : String(title || "").replace(/\s+/g, " ").trim(), rects };
  }
  return null;
}

// ---- Turning the sections into cards ----

function sameHeading(annotation, page, text) {
  return annotation.kind === "text"
    && annotation.page === page
    && normalizeHeadingText(stripNumbering(annotation.text)) === normalizeHeadingText(stripNumbering(text));
}

// `sections`: from selectMainSections, each heading (and child) with
// `found: { text, rects } | null` from locateHeading.
//
// Running it again on a map the person has since edited updates it in place:
// - Cards it made carry a `sectionKey` (the heading, under its section's), so
//   they are found again wherever the person moved them, whatever they renamed
//   them to or recolored their highlight to. Nothing is moved or deleted, and
//   cards the person added (under a section or anywhere) are left alone.
// - A card that was plain because its heading was not found in the PDF text
//   gets its highlight now if the heading is found; its children stay.
// - A heading the person already highlighted by hand (same page, same text),
//   or a plain card with the heading's text, is taken over instead of doubled.
// - Missing sections and subsections are added: sections at the end of the
//   title's children, subsections at the end of their section's.
// - Its headings still in the old cyan (sections) or gray (subsections) turn
//   purple or lavender; a heading the person recolored keeps its color.
// Resolves to { putAnnotations, putNodes, counts }.
function createCardBuilder({ documentKey, nodes = [], annotations = [], now = Date.now() }) {
  let allNodes = [...nodes];
  const allAnnotations = [...annotations];
  const annotationIds = new Set(allAnnotations.map((annotation) => annotation.id));
  const putAnnotations = [];
  const putNodes = [];
  const counts = { sections: 0, subsections: 0, highlighted: 0, notFound: [], existing: 0, added: 0, recolored: 0 };

  const save = (node) => {
    allNodes = allNodes.some((item) => item.id === node.id)
      ? allNodes.map((item) => (item.id === node.id ? node : item))
      : [...allNodes, node];
    const index = putNodes.findIndex((item) => item.id === node.id);
    if (index >= 0) putNodes[index] = node;
    else putNodes.push(node);
    return node.id;
  };

  const highlight = (heading, page, text, color, style = "fill") => {
    const annotation = {
      id: createRecordId("ann"),
      documentKey,
      kind: "text",
      page,
      rects: heading.found.rects,
      text,
      color,
      style,
      createdAt: now,
      updatedAt: now
    };
    allAnnotations.push(annotation);
    annotationIds.add(annotation.id);
    putAnnotations.push(annotation);
    counts.highlighted += 1;
    return annotation;
  };

  // A card without a (live) highlight gets one; its own text stays only if the person changed it.
  const upgrade = (node, annotation, text, sectionKey) => save({
    ...node,
    annotationId: annotation.id,
    text: normalizeHeadingText(stripNumbering(node.text)) === normalizeHeadingText(stripNumbering(text)) ? "" : node.text,
    sectionKey,
    updatedAt: now
  });

  // `recolor`: move the button's old cyan/gray headings to the new colors.
  const place = (heading, parentId, { color, style = "fill", sectionKey, recolor = false }) => {
    const page = heading.found?.rects[0]?.page || heading.page || 1;
    const text = heading.found?.text || String(heading.title || "").trim();
    const textKey = normalizeHeadingText(stripNumbering(text));
    const titleKey = normalizeHeadingText(stripNumbering(heading.title));
    const hasHighlight = (node) => Boolean(node.annotationId) && annotationIds.has(node.annotationId);

    // 1. A card this made before.
    const own = allNodes.find((node) => node.sectionKey === sectionKey);
    if (own) {
      const ownAnnotation = hasHighlight(own) ? allAnnotations.find((annotation) => annotation.id === own.annotationId) : null;
      if (recolor && ownAnnotation && ownAnnotation.color === LEGACY_COLORS[color]) {
        const recolored = { ...ownAnnotation, color, updatedAt: now };
        allAnnotations.splice(allAnnotations.indexOf(ownAnnotation), 1, recolored);
        putAnnotations.push(recolored);
        counts.recolored += 1;
        if (own.color === LEGACY_COLORS[color]) save({ ...own, color, updatedAt: now });
      }
      if (hasHighlight(own) || !heading.found) {
        counts.existing += 1;
        if (!heading.found) counts.notFound.push(text);
        return own.id;
      }
      return upgrade(own, highlight(heading, page, text, color, style), text, sectionKey);
    }

    if (heading.found) {
      // 2. The heading highlighted by hand.
      const existing = allAnnotations.find((annotation) => sameHeading(annotation, page, text));
      if (existing) {
        counts.existing += 1;
        const node = allNodes.find((item) => item.annotationId === existing.id);
        if (node) return save({ ...node, sectionKey, updatedAt: now });
        counts.added += 1;
        return save({ ...createNodeAt(allNodes, { documentKey, parentId, annotationId: existing.id, now }), sectionKey });
      }
    }

    // 3. A plain card with the heading's text (say, from an earlier run that could not find it).
    const plain = allNodes.find((node) => !hasHighlight(node) && !node.sectionKey
      && [textKey, titleKey].includes(normalizeHeadingText(stripNumbering(node.text))));
    if (plain) {
      counts.existing += 1;
      if (!heading.found) {
        counts.notFound.push(text);
        return save({ ...plain, sectionKey, updatedAt: now });
      }
      return upgrade(plain, highlight(heading, page, text, color, style), text, sectionKey);
    }

    // 4. New.
    counts.added += 1;
    if (heading.found) {
      const annotation = highlight(heading, page, text, color, style);
      return save({ ...createNodeAt(allNodes, { documentKey, parentId, annotationId: annotation.id, now }), sectionKey });
    }
    // Not found on the page: still a card (typed), so the structure is whole.
    counts.notFound.push(text);
    return save({ ...createNodeAt(allNodes, { documentKey, parentId, text, now }), sectionKey });
  };

  return { place, counts, result: () => ({ putAnnotations, putNodes, counts }) };
}

export function buildSectionCards({ documentKey, sections, nodes = [], annotations = [], now = Date.now() }) {
  const builder = createCardBuilder({ documentKey, nodes, annotations, now });
  for (const section of sections) {
    const key = `section:${normalizeHeadingText(stripNumbering(section.title))}`;
    const sectionId = builder.place(section, "", { color: SECTION_COLOR, sectionKey: key, recolor: true });
    builder.counts.sections += 1;
    for (const child of section.children || []) {
      builder.place(child, sectionId, {
        color: SUBSECTION_COLOR,
        sectionKey: `${key}/${normalizeHeadingText(stripNumbering(child.title))}`,
        recolor: true
      });
      builder.counts.subsections += 1;
    }
  }
  return builder.result();
}

// ---- Headings under a heading ----
//
// "Find headings under it" on a subsection's card (or deeper): the next level
// of headings below it in the outline, underlined in purple in the PDF, each
// a card under it. Re-running updates in place, as above.

export const SUBHEADING_COLOR = "purple";
export const SUBHEADING_STYLE = "line";

// The outline entries directly under the heading named by `sectionKey`
// ("section:<key>/<key>/…", each part a heading's normalized text).
export function findChildEntries(entries, sectionKey) {
  const path = String(sectionKey || "").replace(/^section:/, "").split("/").filter(Boolean);
  const list = (entries || []).filter((entry) => String(entry?.title || "").trim());
  let from = 0;
  let end = list.length;
  let entry = null;
  for (const key of path) {
    const index = list.slice(from, end).findIndex((item) => core(item.title) === key);
    if (index < 0) return null;
    const at = from + index;
    entry = list[at];
    from = at + 1;
    const next = list.slice(from).findIndex((item) => (item.depth || 0) <= (entry.depth || 0));
    end = next < 0 ? list.length : from + next;
  }
  if (!entry) return null;
  const inside = list.slice(from, end);
  if (!inside.length) return { entry, children: [] };
  const depth = Math.min(...inside.map((item) => item.depth || 0));
  return { entry, children: inside.filter((item) => (item.depth || 0) === depth).map((item) => ({ ...item })) };
}

// `parent`: the heading's card ({ id, sectionKey }); `headings`: its child
// entries, each with `found` from locateHeading.
export function buildSubheadingCards({ documentKey, parent, headings, nodes = [], annotations = [], now = Date.now() }) {
  const builder = createCardBuilder({ documentKey, nodes, annotations, now });
  for (const heading of headings) {
    builder.place(heading, parent.id, {
      color: SUBHEADING_COLOR,
      style: SUBHEADING_STYLE,
      sectionKey: `${parent.sectionKey}/${normalizeHeadingText(stripNumbering(heading.title))}`
    });
  }
  return builder.result();
}

// ---- Picking headings from the whole outline ----
//
// Right-click on the button lists every heading in the paper; the person adds
// the ones they want, or all of them down to a chosen level. Cards land where
// the button would put them: sections (purple) under the title, subsections
// (lavender) under their section, deeper headings (purple underline) below.

// The outline with each heading's level (0 = section; an outline whose only
// top entry is the paper's title starts one level down) and its `sectionKey`.
export function outlineWithKeys(entries) {
  const list = (entries || []).filter((entry) => String(entry?.title || "").trim());
  if (!list.length) return [];
  const minDepth = Math.min(...list.map((entry) => entry.depth || 0));
  const top = list.filter((entry) => (entry.depth || 0) === minDepth);
  const sectionDepth = top.length === 1 && list.some((entry) => (entry.depth || 0) === minDepth + 1) ? minDepth + 1 : minDepth;
  const path = [];
  const result = [];
  for (const entry of list) {
    const level = (entry.depth || 0) - sectionDepth;
    if (level < 0) continue;
    // A level skipped in the outline does not leave a gap in the path.
    const at = Math.min(level, path.length);
    path.length = at;
    path.push(core(entry.title));
    result.push({ ...entry, level: at, sectionKey: `section:${path.join("/")}`, parentKey: at ? `section:${path.slice(0, at).join("/")}` : "" });
  }
  return result;
}

// The chosen entries, each with its ancestors, in reading order.
export function withAncestors(outline, chosenKeys) {
  const keys = new Set();
  for (const key of chosenKeys) {
    const parts = String(key).replace(/^section:/, "").split("/");
    parts.forEach((_, index) => keys.add(`section:${parts.slice(0, index + 1).join("/")}`));
  }
  return outline.filter((entry) => keys.has(entry.sectionKey));
}

export function headingLook(level) {
  if (level === 0) return { color: SECTION_COLOR, style: "fill", recolor: true };
  if (level === 1) return { color: SUBSECTION_COLOR, style: "fill", recolor: true };
  return { color: SUBHEADING_COLOR, style: SUBHEADING_STYLE, recolor: false };
}

// `entries`: from outlineWithKeys (ancestors first), each with `found`.
export function buildOutlineCards({ documentKey, entries, nodes = [], annotations = [], now = Date.now() }) {
  const builder = createCardBuilder({ documentKey, nodes, annotations, now });
  const placed = new Map();
  for (const entry of entries) {
    const parentId = entry.parentKey
      ? placed.get(entry.parentKey) ?? nodes.find((node) => node.sectionKey === entry.parentKey)?.id ?? ""
      : "";
    const id = builder.place(entry, parentId, { ...headingLook(entry.level), sectionKey: entry.sectionKey });
    placed.set(entry.sectionKey, id);
  }
  return builder.result();
}
