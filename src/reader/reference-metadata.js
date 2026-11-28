// Looks up a cited paper's details (title, authors, year, venue, citation
// count) from the same public APIs the library uses for its own papers.
// The reference's DOI or arXiv id is used when the text has one; otherwise its
// title, and last Crossref's matching of the whole reference string.

import { fetchPaperMetadata } from "../document/fetch-paper-metadata.js";

const STORE_PREFIX = "ptReferenceMetadataV1:";
const STORE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const pending = new Map();

// fields: the result of guessReferenceFields(). Resolves to metadata or null;
// rejects only when every lookup failed on the network.
export function lookupReferenceMetadata(fields) {
  const key = cacheKey(fields);
  if (!key) return Promise.resolve(null);
  if (pending.has(key)) return pending.get(key);
  const stored = readStored(key);
  if (stored !== undefined) return Promise.resolve(stored);
  const promise = runLookup(fields).then((metadata) => {
    writeStored(key, metadata);
    return metadata;
  }, (error) => {
    pending.delete(key);
    throw error;
  });
  pending.set(key, promise);
  return promise;
}

async function runLookup(fields) {
  const attempts = [];
  if (fields.doi) attempts.push(() => fetchPaperMetadata({ documentKey: `doi:${fields.doi}`, canonicalUrl: "", title: fields.title }));
  if (fields.arxiv) attempts.push(() => fetchPaperMetadata({ documentKey: `arxiv:${fields.arxiv}`, canonicalUrl: "", title: fields.title }));
  if (!fields.doi && !fields.arxiv && fields.title.length >= 12) {
    attempts.push(() => fetchPaperMetadata({ documentKey: "", canonicalUrl: "", title: fields.title }));
  }
  if (!fields.doi && !fields.arxiv) attempts.push(() => matchCrossrefBibliographic(fields.text));

  let lastError = null;
  let failures = 0;
  for (const attempt of attempts) {
    try {
      const metadata = await attempt();
      if (metadata?.title) return { ...metadata, arxiv: fields.arxiv || "" };
    } catch (error) {
      failures += 1;
      lastError = error;
    }
  }
  if (attempts.length && failures === attempts.length) throw lastError;
  return null;
}

// Crossref's bibliographic search is built for raw reference strings. Its best
// hit is only trusted when that paper's title appears in the reference.
async function matchCrossrefBibliographic(text) {
  const query = String(text || "").slice(0, 600);
  if (query.length < 20) return null;
  const url = `https://api.crossref.org/works?rows=3&select=DOI,title,author,issued,container-title,is-referenced-by-count&query.bibliographic=${encodeURIComponent(query)}`;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Crossref returned HTTP ${response.status}`);
  const items = (await response.json())?.message?.items || [];
  const haystack = normalize(query);
  const item = items.find((candidate) => {
    const title = normalize(candidate?.title?.[0]);
    return title.length >= 12 && haystack.includes(title);
  });
  if (!item) return null;
  return {
    title: clean(item.title[0]),
    authors: (item.author || []).map((author) => clean(author.name || `${author.given || ""} ${author.family || ""}`)).filter(Boolean),
    year: item.issued?.["date-parts"]?.[0]?.[0] || null,
    venue: clean(item["container-title"]?.[0]),
    citationCount: Number.isFinite(item["is-referenced-by-count"]) ? item["is-referenced-by-count"] : null,
    doi: String(item.DOI || "").toLowerCase(),
    source: "crossref-bibliographic"
  };
}

function cacheKey(fields) {
  const basis = fields?.doi || fields?.arxiv || normalize(fields?.text).slice(0, 300);
  return basis ? `${STORE_PREFIX}${hash(basis)}` : "";
}

function readStored(key) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return undefined;
    const { at, metadata } = JSON.parse(raw);
    if (!Number.isFinite(at) || Date.now() - at > STORE_TTL_MS) return undefined;
    // An unfound reference is asked about again after a day.
    if (!metadata && Date.now() - at > 24 * 60 * 60 * 1000) return undefined;
    return metadata;
  } catch {
    return undefined;
  }
}

function writeStored(key, metadata) {
  try {
    localStorage.setItem(key, JSON.stringify({ at: Date.now(), metadata }));
  } catch {
    // A full storage quota only costs a repeat lookup.
  }
}

function hash(value) {
  let h = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    h ^= value.charCodeAt(index);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

function normalize(value) {
  return String(value || "").normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function clean(value) {
  return String(value || "").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
}
