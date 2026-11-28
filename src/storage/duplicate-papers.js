// A paper is a duplicate of an older one in the library when both its title
// and its publication year match. Titles are compared loosely (case, accents,
// punctuation and spacing are ignored); years must both be known and equal.

export function normalizePaperTitleForMatch(title) {
  return String(title || "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function normalizePaperYear(year) {
  const value = Number(year);
  return Number.isInteger(value) && value > 0 ? value : null;
}

// Papers (other than `target`) whose title matches and that were added before
// it. Only the newer copy is flagged, so opening the original stays quiet.
export function findOlderSameTitlePapers(target, papers) {
  const titleKey = normalizePaperTitleForMatch(target?.title);
  if (!titleKey) return [];
  const dismissed = new Set(target.duplicateDismissedKeys || []);
  return (papers || [])
    .filter((paper) => paper?.documentKey && paper.documentKey !== target.documentKey)
    .filter((paper) => !dismissed.has(paper.documentKey))
    .filter((paper) => normalizePaperTitleForMatch(paper.title) === titleKey)
    .filter((paper) => isAddedBefore(paper, target))
    .sort(compareAddedAt);
}

// The oldest paper with the same title and year as `target`, or null.
// `getYear(paper)` returns the paper's year (or null when unknown).
export function findDuplicatePaper(target, papers, getYear) {
  const targetYear = normalizePaperYear(getYear(target));
  if (!targetYear) return null;
  return findOlderSameTitlePapers(target, papers)
    .find((paper) => normalizePaperYear(getYear(paper)) === targetYear) || null;
}

function isAddedBefore(paper, target) {
  const comparison = compareAddedAt(paper, target);
  return comparison < 0;
}

function compareAddedAt(left, right) {
  const leftTime = Number(left?.createdAt) || 0;
  const rightTime = Number(right?.createdAt) || 0;
  if (leftTime !== rightTime) return leftTime - rightTime;
  // Ties (e.g. records restored from a backup) fall back to a stable order.
  return String(left?.documentKey || "").localeCompare(String(right?.documentKey || ""));
}
