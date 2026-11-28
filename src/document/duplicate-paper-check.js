import { getPaperMetadataNow } from "./paper-metadata.js";
import { findDuplicatePaper, findOlderSameTitlePapers, normalizePaperYear } from "../storage/duplicate-papers.js";
import { listLibraryPapersForDuplicateCheck } from "../storage/library-store.js";
import { listPaperMetadata } from "../storage/paper-metadata-store.js";

// Resolves to { paper, original, year } when the library paper `documentKey`
// has the same title and year as a paper added before it, else null.
// Years come from the stored bibliographic metadata; a paper whose title
// matches but has no year yet is looked up first.
export async function findDuplicateOfLibraryPaper(documentKey) {
  const key = String(documentKey || "").trim();
  if (!key) return null;
  const papers = await listLibraryPapersForDuplicateCheck();
  const target = papers.find((paper) => paper.documentKey === key);
  if (!target || target.archivedAt) return null;

  const sameTitle = findOlderSameTitlePapers(target, papers);
  if (!sameTitle.length) return null;

  const records = await listPaperMetadata();
  const years = new Map();
  for (const paper of [target, ...sameTitle]) {
    const record = await getPaperMetadataNow(paper, records.get(paper.documentKey));
    years.set(paper.documentKey, normalizePaperYear(record?.year));
    // Without the new paper's year nothing can match, so skip the other lookups.
    if (paper === target && !years.get(key)) return null;
  }

  const original = findDuplicatePaper(target, sameTitle, (paper) => years.get(paper.documentKey));
  return original ? { paper: target, original, year: years.get(key) } : null;
}
