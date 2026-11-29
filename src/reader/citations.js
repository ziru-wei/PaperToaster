// Finds a paper's reference list and the in-text citations that point into it,
// so the reader can show a reference's details when a citation is hovered.
//
// Everything here is plain data in, plain data out (no PDF.js, no DOM), so it
// can be tested in Node. Coordinates are PDF units with y running down from
// the top of the page.

const HEADING_WORDS = new Set(["references", "reference", "bibliography", "workscited", "literaturecited", "referencelist", "referencesandnotes"]);
const BACK_MATTER_RE = /^(?:[A-Z](?:\.\d+)*\.?\s+)?(?:appendix|appendices|supplementary|supplemental)\b/i;
const MAX_ENTRY_CHARS = 1500;

// ---------------------------------------------------------------- page text

// PDF.js text items → { text, x, y, width, height, fontSize }.
export function toTextItems(textContent, pageView) {
  const [left = 0, , , top = 0] = pageView || [];
  const items = [];
  for (const item of textContent?.items || []) {
    const text = String(item?.str || "");
    if (!text.trim() || !Array.isArray(item.transform)) continue;
    const [a, b, c, d, e, f] = item.transform;
    const fontSize = Math.hypot(c, d) || Math.hypot(a, b) || Number(item.height) || 10;
    items.push({
      text,
      x: e - left,
      y: top - f - fontSize,
      width: Number(item.width) || text.length * fontSize * 0.5,
      height: fontSize,
      fontSize
    });
  }
  return items;
}

// Groups a page's items into lines, column by column, in reading order.
export function buildPageLines(items, pageWidth, pageHeight, pageNumber) {
  const mid = pageWidth / 2;
  const twoColumns = isTwoColumnPage(items, mid);
  const columns = twoColumns
    ? [items.filter((item) => item.x + item.width / 2 < mid), items.filter((item) => item.x + item.width / 2 >= mid)]
    : [items];
  const lines = [];
  columns.forEach((columnItems, column) => {
    for (const line of groupRows(columnItems)) {
      lines.push({ ...line, pageNumber, column: twoColumns ? column : 0, pageWidth, pageHeight });
    }
  });
  return lines;
}

function isTwoColumnPage(items, mid) {
  const rows = groupRows(items);
  if (rows.length < 8) return false;
  let both = 0;
  let split = 0;
  let leftOnly = 0;
  let rightOnly = 0;
  for (const row of rows) {
    const left = row.items.filter((item) => item.x + item.width / 2 < mid);
    const right = row.items.filter((item) => item.x + item.width / 2 >= mid);
    if (!left.length) { rightOnly += 1; continue; }
    if (!right.length) { leftOnly += 1; continue; }
    both += 1;
    const leftEnd = Math.max(...left.map((item) => item.x + item.width));
    const rightStart = Math.min(...right.map((item) => item.x));
    if (leftEnd <= mid + 1 && rightStart >= mid - 1 && rightStart - leftEnd >= Math.max(6, row.fontSize * 0.8)) split += 1;
  }
  if (both >= 5) return split / both >= 0.8;
  return leftOnly >= 3 && rightOnly >= 3;
}

function groupRows(items) {
  const rows = [];
  for (const item of [...items].sort((left, right) => left.y - right.y || left.x - right.x)) {
    const tolerance = Math.max(1.5, item.fontSize * 0.35);
    let row = rows.find((candidate) => Math.abs(candidate.y - item.y) <= tolerance || Math.abs(candidate.bottom - (item.y + item.height)) <= tolerance);
    if (!row) {
      row = { y: item.y, bottom: item.y + item.height, items: [] };
      rows.push(row);
    }
    row.items.push(item);
  }
  return rows
    .sort((left, right) => left.y - right.y)
    .map((row) => {
      const sorted = row.items.sort((left, right) => left.x - right.x);
      const x = sorted[0].x;
      const right = Math.max(...sorted.map((item) => item.x + item.width));
      const fontSize = median(sorted.map((item) => item.fontSize));
      return { text: joinItems(sorted), x, y: Math.min(...sorted.map((item) => item.y)), right, height: fontSize, fontSize, items: sorted };
    })
    .filter((row) => row.text);
}

function joinItems(items) {
  let text = "";
  let previous = null;
  for (const item of items) {
    const gap = previous ? item.x - (previous.x + previous.width) : 0;
    const needsSpace = text && !/\s$/.test(text) && !/^\s/.test(item.text) && gap > Math.max(0.8, item.fontSize * 0.15);
    text += `${needsSpace ? " " : ""}${item.text}`;
    previous = item;
  }
  return text.replace(/\s+/g, " ").trim();
}

function median(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : 10;
}

// ---------------------------------------------------------------- reference list

export function isReferencesHeading(text) {
  const value = String(text || "").trim();
  if (!value || value.length > 40) return false;
  const stripped = value.replace(/^(?:\d+(?:\.\d+)*|[IVXLC]+)\.?\s+/, "").replace(/^\d+/, "");
  return HEADING_WORDS.has(stripped.replace(/[^a-z]/gi, "").toLowerCase());
}

// pages: [{ pageNumber, width, height, items }] for the whole document.
// Returns { style, entries }, where each entry is
// { index, label, text, pageNumber, column, x, y, lines }.
export function findReferenceEntries(pages) {
  const pageLines = pages.map((page) => buildPageLines(page.items || [], page.width, page.height, page.pageNumber));
  let start = null;
  for (let pageIndex = pageLines.length - 1; pageIndex >= 0 && !start; pageIndex -= 1) {
    const lines = pageLines[pageIndex];
    for (let lineIndex = lines.length - 1; lineIndex >= 0; lineIndex -= 1) {
      if (isReferencesHeading(lines[lineIndex].text)) {
        start = { pageIndex, lineIndex };
        break;
      }
    }
  }
  if (!start) return { style: "none", entries: [] };

  const body = [];
  for (let pageIndex = start.pageIndex; pageIndex < pageLines.length; pageIndex += 1) {
    const lines = pageLines[pageIndex];
    const from = pageIndex === start.pageIndex ? start.lineIndex + 1 : 0;
    for (let lineIndex = from; lineIndex < lines.length; lineIndex += 1) {
      const line = lines[lineIndex];
      // Running headers and page numbers sit in the margins.
      if (line.y < line.pageHeight * 0.06 || line.y > line.pageHeight * 0.95) continue;
      if (/^\d{1,4}$/.test(line.text)) continue;
      if (BACK_MATTER_RE.test(line.text) && line.text.length < 80) {
        return { ...splitEntries(body), endedAt: line.text };
      }
      body.push(line);
    }
  }
  return splitEntries(body);
}

function splitEntries(lines) {
  if (!lines.length) return { style: "none", entries: [] };
  const bracketCount = lines.filter((line) => /^\[\d{1,4}\]/.test(line.text)).length;
  const dotCount = lines.filter((line) => /^\d{1,4}\.\s/.test(line.text)).length;
  let style = "indent";
  if (bracketCount >= 2) style = "bracket";
  else if (dotCount >= 3 && hasRisingNumbers(lines, /^(\d{1,4})\.\s/)) style = "dot";

  const groups = [];
  if (style === "bracket" || style === "dot") {
    const pattern = style === "bracket" ? /^\[(\d{1,4})\]\s*/ : /^(\d{1,4})\.\s+/;
    for (const line of lines) {
      const match = pattern.exec(line.text);
      if (match) groups.push({ label: match[1], lines: [line] });
      else if (groups.length) groups.at(-1).lines.push(line);
    }
  } else {
    for (const run of splitByColumn(lines)) groups.push(...splitByIndent(run));
  }

  const entries = groups.map((group, index) => {
    const first = group.lines[0];
    return {
      index,
      label: group.label || "",
      text: joinLines(group.lines.map((line) => line.text)).slice(0, MAX_ENTRY_CHARS),
      pageNumber: first.pageNumber,
      pageHeight: first.pageHeight,
      column: first.column,
      x: first.x,
      y: first.y,
      lines: group.lines.map(({ pageNumber, column, x, y, right, height }) => ({ pageNumber, column, x, y, right, height }))
    };
  }).filter((entry) => entry.text.length > 8);
  return { style, entries };
}

function hasRisingNumbers(lines, pattern) {
  const numbers = lines.map((line) => Number(pattern.exec(line.text)?.[1])).filter(Number.isFinite);
  let rising = 0;
  for (let index = 1; index < numbers.length; index += 1) if (numbers[index] === numbers[index - 1] + 1) rising += 1;
  return rising >= numbers.length * 0.6;
}

function splitByColumn(lines) {
  const runs = [];
  for (const line of lines) {
    const run = runs.at(-1);
    if (run && run[0].pageNumber === line.pageNumber && run[0].column === line.column) run.push(line);
    else runs.push([line]);
  }
  return runs;
}

// Without labels, an entry's first line hangs out to the left (APA, Chicago),
// or entries are set apart by a larger gap.
function splitByIndent(lines) {
  const left = Math.min(...lines.map((line) => line.x));
  const indented = lines.filter((line) => line.x > left + 3).length;
  const groups = [];
  if (indented >= lines.length * 0.2) {
    for (const line of lines) {
      if (line.x <= left + 3 || !groups.length) groups.push({ label: "", lines: [line] });
      else groups.at(-1).lines.push(line);
    }
    return groups;
  }
  const gaps = [];
  for (let index = 1; index < lines.length; index += 1) gaps.push(lines[index].y - lines[index - 1].y);
  const usual = median(gaps);
  lines.forEach((line, index) => {
    const gap = index ? line.y - lines[index - 1].y : Infinity;
    if (!groups.length || gap > usual * 1.3) groups.push({ label: "", lines: [line] });
    else groups.at(-1).lines.push(line);
  });
  return groups;
}

export function joinLines(lines) {
  let text = "";
  for (const raw of lines) {
    const line = String(raw || "").trim();
    if (!line) continue;
    if (!text) text = line;
    // "reconfig-" + "urable" was one word broken across lines.
    else if (/[a-z]-$/.test(text) && /^[a-z]/.test(line)) text = text.slice(0, -1) + line;
    else if (/[-/]$/.test(text) || /(?:https?:\/\/|doi\.org\/)\S*$/.test(text) && /^[\w./?=&%#-]+(?:\s|$)/.test(line) && !/^[A-Z][a-z]+\s/.test(line)) text += line;
    else text += ` ${line}`;
  }
  return text.replace(/\s+/g, " ").trim();
}

// ---------------------------------------------------------------- matching

// A link destination (page, left, top) → the entry that starts there.
// Citation anchors sit right at the entry; `slack` widens the search below it
// for links already known to be citations.
export function matchEntryForDestination(entries, pageNumber, x, y, { slack = 14 } = {}) {
  let best = null;
  for (const entry of entries || []) {
    if (entry.pageNumber !== pageNumber) continue;
    const distance = entry.y - (Number.isFinite(y) ? y : entry.y);
    if (distance < -8 || distance > slack) continue;
    const sameColumn = !Number.isFinite(x) || columnOf(entry, x);
    const score = Math.abs(distance) + (sameColumn ? 0 : 1000);
    if (!best || score < best.score) best = { entry, score };
  }
  return best && best.score < 1000 ? best.entry : null;
}

function columnOf(entry, x) {
  // Within a column, the destination's left edge sits at or just left of the entry text.
  const right = Math.max(...entry.lines.map((line) => line.right));
  return x >= entry.x - 40 && x <= right;
}

// hyperref names its anchors by kind: "cite.key" for references, and these for the rest.
const NON_CITATION_DEST_RE = /^(?:page|figure|table|section|subsection|subsubsection|paragraph|chapter|appendix|equation|footnote|Hfootnote|Item|algorithm|lstlisting|theorem|lemma|definition|corollary|proposition|example|remark|subfigure|subtable|caption|AMS|Doc-Start)\./i;

export function isCitationDestName(dest) {
  return typeof dest === "string" && /^(?:cite|bib|ref|b)[.:_-]/i.test(dest);
}

export function isNonCitationDestName(dest) {
  return typeof dest === "string" && NON_CITATION_DEST_RE.test(dest);
}

// "[3, 5-7]" around `offset` in `text` → { start, end, labels: ["3","5","6","7"] }.
export function findBracketCitationAt(text, offset) {
  const value = String(text || "");
  const open = value.lastIndexOf("[", offset);
  if (open < 0) return null;
  const close = value.indexOf("]", Math.max(open, offset - 1));
  if (close < 0 || close - open > 60 || close < offset - 1) return null;
  const inner = value.slice(open + 1, close);
  if (inner.includes("[")) return null;
  const labels = parseCitationLabels(inner);
  return labels ? { start: open, end: close + 1, labels } : null;
}

export function parseCitationLabels(inner) {
  const value = String(inner || "").trim();
  if (!/^\d{1,4}(?:\s*[-–—]\s*\d{1,4})?(?:\s*[,;]\s*\d{1,4}(?:\s*[-–—]\s*\d{1,4})?)*$/.test(value)) return null;
  const labels = [];
  for (const part of value.split(/\s*[,;]\s*/)) {
    const [from, to] = part.split(/\s*[-–—]\s*/).map(Number);
    if (Number.isFinite(to) && to >= from && to - from <= 40) {
      for (let n = from; n <= to; n += 1) labels.push(String(n));
    } else {
      labels.push(String(from));
    }
  }
  return [...new Set(labels)];
}

// "(Fazel & Izadi, 2018; Goepel, 2019)" or "Goepel (2019)" around `offset`
// → { start, end, keys: [{ surname, year }] }.
export function findAuthorYearCitationAt(text, offset) {
  const value = String(text || "");
  const open = value.lastIndexOf("(", offset);
  if (open < 0) return null;
  const close = value.indexOf(")", Math.max(open, offset - 1));
  if (close < 0 || close - open > 240 || close < offset - 1) return null;
  const inner = value.slice(open + 1, close);
  if (inner.includes("(")) return null;
  const keys = [];
  // Parenthetical: "Name et al., 2019a; Other & Person, 2020".
  const pattern = /(\p{Lu}[\p{L}'’-]+)(?:\s+(?:et\s+al\.?|and|&)(?:\s+\p{Lu}[\p{L}'’-]+)?)?(?:,\s*\p{Lu}[\p{L}'’-]+)*(?:,?\s*(?:&|and)\s*\p{Lu}[\p{L}'’-]+)?,?\s+((?:19|20)\d{2})[a-z]?/gu;
  for (const match of inner.matchAll(pattern)) keys.push({ surname: match[1], year: match[2] });
  if (keys.length) return { start: open, end: close + 1, keys };
  // Narrative: "Goepel (2019)" or "Jahn et al. (2018, 2019)".
  const years = [...inner.matchAll(/\b((?:19|20)\d{2})[a-z]?\b/g)].map((match) => match[1]);
  if (!years.length || inner.replace(/\b(?:19|20)\d{2}[a-z]?\b|[\s,;]|\bp+\.\s*\d+/g, "")) return null;
  const before = value.slice(Math.max(0, open - 80), open);
  const name = /(\p{Lu}[\p{L}'’-]+)(?:\s+(?:et\s+al\.?|and|&)(?:\s+\p{Lu}[\p{L}'’-]+)?)?\s*$/u.exec(before);
  if (!name) return null;
  return { start: open - (before.length - name.index), end: close + 1, keys: years.map((year) => ({ surname: name[1], year })) };
}

export function matchEntriesByLabel(entries, labels) {
  return labels.map((label) => (entries || []).find((entry) => entry.label === label)).filter(Boolean);
}

export function matchEntriesByAuthorYear(entries, keys) {
  const found = [];
  for (const { surname, year } of keys) {
    const name = fold(surname);
    let best = null;
    for (const entry of entries || []) {
      const yearAt = entry.text.search(new RegExp(`\\b${year}[a-z]?\\b`));
      if (yearAt < 0) continue;
      const authors = fold(entry.text.slice(0, Math.max(yearAt, 40)));
      const nameAt = authors.search(new RegExp(`(^|[^a-z])${escapeRegExp(name)}([^a-z]|$)`));
      if (nameAt < 0) continue;
      if (!best || nameAt < best.nameAt) best = { entry, nameAt };
    }
    if (best && !found.includes(best.entry)) found.push(best.entry);
  }
  return found;
}

function fold(value) {
  return String(value || "").normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/¨/g, "").toLowerCase();
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ---------------------------------------------------------------- reference fields

// Pulls what a lookup needs out of one reference's text.
export function guessReferenceFields(rawText) {
  const text = String(rawText || "").replace(/^\s*(?:\[\d{1,4}\]|\d{1,4}\.)\s*/, "").replace(/\s+/g, " ").trim();
  const doi = extractDoi(text);
  const arxivMatch = /arxiv(?:\.org\/(?:abs|pdf)\/|[:\s]+(?:preprint\s+)?(?:arxiv:)?)\s*(\d{4}\.\d{4,5})(v\d+)?/i.exec(text)
    || /\b(?:abs|pdf)\/(\d{4}\.\d{4,5})/i.exec(text);
  const arxiv = arxivMatch ? arxivMatch[1] : (doi.match(/^10\.48550\/arxiv\.(\d{4}\.\d{4,5})/i)?.[1] || "");
  const url = (/https?:\/\/[^\s<>"]+/i.exec(text)?.[0] || "").replace(/[.,;)\]]+$/, "");
  return { text, doi, arxiv, url, title: guessTitle(text), year: guessYear(text) };
}

// A DOI the PDF broke over a line ("doi:10.1145/3706598. 3713456") is put back
// together: a following token with digits continues it when the DOI ends in
// punctuation, or when the token is digits only.
export function extractDoi(text) {
  const match = /\b10\.\d{4,9}\/[^\s"<>]+/i.exec(String(text || ""));
  if (!match) return "";
  let doi = match[0];
  const tokens = String(text).slice(match.index + doi.length).split(/(\s+)/);
  for (let index = 1; index < tokens.length; index += 2) {
    const token = tokens[index + 1] || "";
    if (/\s*\n\s*\n/.test(tokens[index])) break;
    const continues = /[./_-]$/.test(doi) ? /^[\w./()-]*\d[\w./()-]*$/.test(token) : /^\d[\d.-]*[.,;]?$/.test(token);
    if (!continues || /^(?:19|20)\d{2}[.,;]?$/.test(token) && !/[./_-]$/.test(doi)) break;
    doi += token;
  }
  return doi.replace(/[.,;:)\]]+$/, "").toLowerCase();
}

function guessYear(text) {
  const match = /\((?:19|20)\d{2}[a-z]?(?:[,)]|\s)/.exec(text)
    || /[.,]\s((?:19|20)\d{2})[a-z]?\.\s/.exec(text);
  if (match) return Number(match[0].match(/(?:19|20)\d{2}/)[0]);
  const all = [...text.matchAll(/\b((?:19|20)\d{2})[a-z]?\b/g)].map((item) => Number(item[1]));
  return all.length ? all.at(-1) : null;
}

export function guessTitle(text) {
  // IEEE: 'A. Author, "Title," in Venue'.
  const ieee = /[“"]([^”"]{8,}?),[”"]/.exec(text);
  if (ieee) return cleanTitle(ieee[1]);
  // APA: "Author, A. (2018). Title. Venue".
  const apa = /\((?:19|20)\d{2}[a-z]?(?:,[^)]*)?\)\.\s+(.+)/.exec(text);
  if (apa) return cleanTitle(firstSentence(apa[1]));
  // ACM, ACL: "Authors. 2017. Title. In Venue".
  const acm = /[.,]\s(?:19|20)\d{2}[a-z]?\.\s+(.+)/.exec(text);
  if (acm) return cleanTitle(firstSentence(acm[1]));
  const quoted = /[“"]([^”"]{8,}?)[.]?[”"]/.exec(text);
  if (quoted) return cleanTitle(quoted[1]);
  // "Authors. Title. In Venue, 2017." The first sentence is the author list.
  const sentences = splitSentences(text);
  if (sentences.length > 1 && /,|\band\b|&/.test(sentences[0])) return cleanTitle(sentences[1]);
  return cleanTitle(sentences[0] || "");
}

function firstSentence(text) {
  return splitSentences(text)[0] || "";
}

// Splits at ". " and "? " but not after an initial ("A. Vaswani") or "et al.".
function splitSentences(text) {
  const parts = [];
  let start = 0;
  const pattern = /([.?!])\s+(?=[\p{Lu}\d"“(])/gu;
  for (const match of String(text).matchAll(pattern)) {
    const end = match.index + 1;
    const before = text.slice(Math.max(start, end - 8), end - 1);
    if (match[1] === "." && (/(?:^|[\s.(-])\p{Lu}$/u.test(before) || /\bet al$/i.test(before) || /\b(?:vol|no|pp|eds?|Proc|Jr|St|vs)$/i.test(before))) continue;
    parts.push(text.slice(start, match[1] === "." ? end - 1 : end).trim());
    start = match.index + match[0].length;
  }
  parts.push(text.slice(start).trim());
  return parts.filter(Boolean);
}

function cleanTitle(value) {
  return String(value || "").replace(/\s+/g, " ").replace(/\s*\[[^\]]*\]\s*$/, "").replace(/^[\s,.;:]+|[\s,.;:]+$/g, "").trim();
}
