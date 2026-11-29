// Highlights made before line breaks were spaced (or by any path that joined
// the PDF's text-layer lines with nothing between them) read "howresearchers"
// where a line ended. The PDF's own text knows where its lines end, so the
// glued word pairs can be found and split again.

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The word pairs that meet at a line end in a page's text content
// (pdf.js getTextContent() items): [last word of a line, first word of the
// next]. Lines that end in a space or a hyphen are left alone.
export function getLineJoins(items) {
  const joins = [];
  const list = (items || []).filter((item) => typeof item?.str === "string");
  for (let index = 0; index < list.length; index += 1) {
    const item = list[index];
    if (!item.str.trim()) continue;
    let next = null;
    for (let j = index + 1; j < list.length; j += 1) {
      if (list[j].str.trim()) {
        next = list[j];
        break;
      }
    }
    if (!next) break;
    const height = Math.abs(item.height || item.transform?.[3] || 0) || 1;
    const newLine = item.hasEOL || list.slice(index + 1, list.indexOf(next)).some((between) => between.hasEOL)
      || Math.abs((next.transform?.[5] ?? 0) - (item.transform?.[5] ?? 0)) > height * 0.6;
    if (!newLine || /\s$/.test(item.str) || /^\s/.test(next.str)) continue;
    const tail = item.str.match(/(\S+)$/)?.[1];
    const head = next.str.match(/^(\S+)/)?.[1];
    if (!tail || !head || tail.endsWith("-")) continue;
    joins.push([tail, head]);
  }
  return joins;
}

// Puts a space back between each glued pair. A pair only counts as whole
// words: the line's last word starts after a space (or the text's start) and
// the next line's first word ends at a space (or the text's end, or runs on
// over the next line break when it ends in a hyphen). `pageText` (the page's
// words, spaced) guards against splitting a real word: a glued pair that is
// itself a word on the page ("a" + "nd" = "and") is left alone.
export function respaceText(text, joins, pageText = "") {
  let out = String(text || "");
  const words = new Set(String(pageText).split(/\s+/).filter(Boolean));
  for (const [tail, head] of joins) {
    if (!out.includes(tail + head) || words.has(tail + head)) continue;
    const after = head.endsWith("-") ? "" : "(?=\\s|$)";
    out = out.replace(new RegExp(`(^|\\s)${escape(tail)}${escape(head)}${after}`, "g"), `$1${tail} ${head}`);
  }
  return out;
}

// A page's words, spaced (for respaceText's guard).
export function getPageWords(items) {
  return (items || []).map((item) => item?.str || "").join(" ");
}
