// Hovering an in-text citation ("[12]", "[3, 5–7]", "(Fazel & Izadi, 2018)")
// shows the cited paper's details and links; clicking it pins the card so it
// stays while the reader keeps reading. Citations are found through the PDF's
// own links into its reference list when it has them, and otherwise by
// reading the citation text and the References section.

import {
  buildPageLines,
  findAuthorYearCitationAt,
  findBracketCitationAt,
  findReferenceEntries,
  guessReferenceFields,
  isCitationDestName,
  isNonCitationDestName,
  isReferencesHeading,
  matchEntriesByAuthorYear,
  matchEntriesByLabel,
  matchEntryForDestination,
  toTextItems
} from "./citations.js";
import { lookupReferenceMetadata } from "./reference-metadata.js";
import { getReferenceId, isReferenceChecked, setReferenceChecked } from "../storage/to-read-references.js";

const SHOW_DELAY_MS = 220;
const HIDE_DELAY_MS = 260;
const MAX_ENTRIES = 8;
// The reference list is looked for in the last pages only.
const MAX_PAGES_SCANNED = 60;

// getPaper(): { documentKey, title, url } of the paper being read, for the to-read folder.
export function attachCitationPreviews({ container, linkService, iconUrl, getPaper = () => null }) {
  let pdf = null;
  let indexPromise = null;
  let index = null;
  const pageAnnotations = new Map();
  const linkResolutions = new Map();
  const pinned = [];
  const hover = { key: "", popover: null, showTimer: 0, hideTimer: 0, pointerInside: false };
  let moveFrame = 0;
  let lastMove = null;

  // ------------------------------------------------------------ document

  function setDocument(nextPdf) {
    pdf = nextPdf;
    index = null;
    indexPromise = null;
    pageAnnotations.clear();
    linkResolutions.clear();
    // Read the reference list once the first pages have had their turn.
    window.setTimeout(() => getIndex().catch(() => {}), 1500);
  }

  function getIndex() {
    if (!pdf) return Promise.resolve({ style: "none", entries: [] });
    indexPromise ||= buildIndex(pdf).then((result) => {
      index = result;
      return result;
    }).catch((error) => {
      console.debug("[Paper Toaster] Could not read the reference list", error);
      indexPromise = null;
      throw error;
    });
    return indexPromise;
  }

  async function buildIndex(document) {
    const pages = [];
    const first = Math.max(1, document.numPages - MAX_PAGES_SCANNED + 1);
    for (let pageNumber = document.numPages; pageNumber >= first; pageNumber -= 1) {
      const page = await document.getPage(pageNumber);
      const content = await page.getTextContent();
      const width = page.view[2] - page.view[0];
      const height = page.view[3] - page.view[1];
      const items = toTextItems(content, page.view);
      pages.unshift({ pageNumber, width, height, items });
      if (buildPageLines(items, width, height, pageNumber).some((line) => isReferencesHeading(line.text))) break;
    }
    return findReferenceEntries(pages);
  }

  function getPageAnnotations(pageNumber) {
    if (!pageAnnotations.has(pageNumber)) {
      pageAnnotations.set(pageNumber, pdf.getPage(pageNumber)
        .then((page) => page.getAnnotations())
        .then((annotations) => new Map(annotations.map((annotation) => [annotation.id, annotation])))
        .catch(() => new Map()));
    }
    return pageAnnotations.get(pageNumber);
  }

  async function resolveDestination(dest) {
    const explicit = typeof dest === "string" ? await pdf.getDestination(dest) : dest;
    if (!Array.isArray(explicit)) return null;
    const [ref, mode] = explicit;
    const pageIndex = Number.isInteger(ref) ? ref : await pdf.getPageIndex(ref);
    const page = await pdf.getPage(pageIndex + 1);
    const [left, bottom, , top] = page.view;
    const name = mode?.name;
    let x = null;
    let y = null;
    if (name === "XYZ") [x, y] = [explicit[2], explicit[3]];
    else if (name === "FitH" || name === "FitBH") y = explicit[2];
    else if (name === "FitR") [x, y] = [explicit[2], explicit[5]];
    return {
      pageNumber: pageIndex + 1,
      x: Number.isFinite(x) ? x - left : null,
      y: Number.isFinite(y) ? top - y : null,
      pageHeight: top - bottom
    };
  }

  // A link annotation → { entries, dest } when it points at a reference.
  function resolveLink(section) {
    const pageNumber = Number(section.closest(".page")?.dataset.pageNumber);
    const id = section.dataset.annotationId;
    const key = `${pageNumber}:${id}`;
    if (!pageNumber || !id) return Promise.resolve(null);
    if (!linkResolutions.has(key)) {
      linkResolutions.set(key, (async () => {
        const annotation = (await getPageAnnotations(pageNumber)).get(id);
        if (!annotation?.dest || isNonCitationDestName(annotation.dest)) return null;
        const target = await resolveDestination(annotation.dest);
        if (!target) return null;
        const citeName = isCitationDestName(annotation.dest);
        const { entries } = await getIndex().catch(() => ({ entries: [] }));
        let entry = matchEntryForDestination(entries, target.pageNumber, target.x, target.y, { slack: citeName ? 40 : 14 });
        if (!entry && citeName) entry = await readEntryAt(target);
        return entry ? { entries: [entry], dest: annotation.dest } : null;
      })().catch((error) => {
        console.debug("[Paper Toaster] Could not follow this link", error);
        return null;
      }));
    }
    return linkResolutions.get(key);
  }

  // When the reference list could not be split, read a few lines where the link lands.
  async function readEntryAt(target) {
    const page = await pdf.getPage(target.pageNumber);
    const width = page.view[2] - page.view[0];
    const height = page.view[3] - page.view[1];
    const lines = buildPageLines(toTextItems(await page.getTextContent(), page.view), width, height, target.pageNumber);
    const y = Number.isFinite(target.y) ? target.y : 0;
    const column = Number.isFinite(target.x) && target.x >= width / 2 && lines.some((line) => line.column === 1) ? 1 : 0;
    const following = lines.filter((line) => line.column === column && line.y >= y - 6);
    const taken = [];
    for (const line of following) {
      if (taken.length && (/^\[\d+\]/.test(line.text) || taken.length >= 5)) break;
      taken.push(line);
    }
    if (!taken.length) return null;
    return {
      label: /^\[(\d+)\]/.exec(taken[0].text)?.[1] || "",
      text: taken.map((line) => line.text).join(" "),
      pageNumber: target.pageNumber,
      pageHeight: height,
      x: taken[0].x,
      y: taken[0].y
    };
  }

  // ------------------------------------------------------------ text citations

  function findTextCitation(event) {
    if (!index?.entries.length) {
      if (!indexPromise) getIndex().catch(() => {});
      return null;
    }
    const layer = event.target.closest?.(".textLayer");
    if (!layer) return null;
    const caret = caretAt(event.clientX, event.clientY);
    if (!caret || caret.node.nodeType !== Node.TEXT_NODE || !layer.contains(caret.node)) return null;
    const span = caret.node.parentElement;
    const spans = [...layer.querySelectorAll("span")].filter((element) => !element.firstElementChild && element.textContent);
    const position = spans.indexOf(span);
    if (position < 0) return null;

    // The citation may run over a few spans, and over a line break.
    const segments = [];
    let text = "";
    let offset = -1;
    for (let at = Math.max(0, position - 4); at <= Math.min(spans.length - 1, position + 4); at += 1) {
      const node = spans[at].firstChild;
      if (!node || node.nodeType !== Node.TEXT_NODE) continue;
      if (text && spans[at - 1]?.nextElementSibling?.tagName === "BR" && !/\s$/.test(text)) text += " ";
      if (at === position) offset = text.length + caret.offset;
      segments.push({ node, start: text.length });
      text += node.data;
    }
    if (offset < 0) return null;

    let found = findBracketCitationAt(text, offset);
    let entries = found ? matchEntriesByLabel(index.entries, found.labels) : [];
    if (!entries.length) {
      found = findAuthorYearCitationAt(text, offset);
      entries = found ? matchEntriesByAuthorYear(index.entries, found.keys) : [];
    }
    if (!found || !entries.length) return null;
    const range = rangeFor(segments, found.start, found.end);
    const pageNumber = layer.closest(".page")?.dataset.pageNumber || "";
    const cited = text.slice(found.start, found.end);
    return {
      key: `text:${pageNumber}:${position}:${cited}`,
      entries,
      cited,
      rect: range?.getBoundingClientRect() || span.getBoundingClientRect()
    };
  }

  function caretAt(x, y) {
    if (document.caretPositionFromPoint) {
      const position = document.caretPositionFromPoint(x, y);
      return position ? { node: position.offsetNode, offset: position.offset } : null;
    }
    const range = document.caretRangeFromPoint?.(x, y);
    return range ? { node: range.startContainer, offset: range.startOffset } : null;
  }

  function rangeFor(segments, start, end) {
    const locate = (at) => {
      for (let index = segments.length - 1; index >= 0; index -= 1) {
        const segment = segments[index];
        if (at >= segment.start) return { node: segment.node, offset: Math.min(at - segment.start, segment.node.data.length) };
      }
      return null;
    };
    const from = locate(start);
    const to = locate(end);
    if (!from || !to) return null;
    try {
      const range = document.createRange();
      range.setStart(from.node, from.offset);
      range.setEnd(to.node, to.offset);
      return range;
    } catch {
      return null;
    }
  }

  // ------------------------------------------------------------ pointer

  container.addEventListener("mousemove", (event) => {
    lastMove = event;
    if (moveFrame) return;
    moveFrame = requestAnimationFrame(() => {
      moveFrame = 0;
      handleMove(lastMove);
    });
  });

  container.addEventListener("mouseleave", () => scheduleHide());

  function handleMove(event) {
    if (!pdf || event.buttons) return;
    const section = event.target.closest?.(".annotationLayer .linkAnnotation");
    if (section && !section.querySelector("a[href^='http'], a[href^='mailto']")) {
      const key = `link:${section.closest(".page")?.dataset.pageNumber}:${section.dataset.annotationId}`;
      if (key === hover.key) return cancelHide();
      startHover(key, section.getBoundingClientRect(), () => resolveLink(section));
      return;
    }
    const citation = findTextCitation(event);
    container.classList.toggle("cite-pointer", Boolean(citation));
    if (citation) {
      if (citation.key === hover.key) return cancelHide();
      startHover(citation.key, citation.rect, () => Promise.resolve({ entries: citation.entries, dest: null, cited: citation.cited }));
      return;
    }
    if (hover.key) scheduleHide();
  }

  function startHover(key, rect, resolve) {
    window.clearTimeout(hover.showTimer);
    cancelHide();
    if (hover.popover && hover.key !== key) hideHover();
    hover.key = key;
    // A citation whose card is pinned needs no second card.
    if (pinned.some((card) => card.key === key)) return;
    hover.showTimer = window.setTimeout(async () => {
      const resolved = await resolve();
      if (hover.key !== key) return;
      if (!resolved?.entries.length) {
        hover.key = "";
        return;
      }
      showHover(resolved, rect, key);
    }, SHOW_DELAY_MS);
  }

  function scheduleHide() {
    window.clearTimeout(hover.showTimer);
    if (hover.hideTimer) return;
    hover.hideTimer = window.setTimeout(() => {
      hover.hideTimer = 0;
      if (hover.pointerInside) return;
      hideHover();
    }, HIDE_DELAY_MS);
  }

  function cancelHide() {
    window.clearTimeout(hover.hideTimer);
    hover.hideTimer = 0;
  }

  function hideHover() {
    window.clearTimeout(hover.showTimer);
    cancelHide();
    hover.key = "";
    hover.pointerInside = false;
    hover.popover?.remove();
    hover.popover = null;
  }

  // Clicking a citation pins its card. ⌘/Ctrl-click still follows the link.
  container.addEventListener("click", (event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
    const section = event.target.closest?.(".annotationLayer .linkAnnotation");
    if (section) {
      if (section.querySelector("a[href^='http'], a[href^='mailto']")) return;
      const link = section.querySelector("a");
      // Decide after the link is resolved; a link that is not a citation is followed by hand.
      event.preventDefault();
      event.stopImmediatePropagation();
      const rect = section.getBoundingClientRect();
      const key = `link:${section.closest(".page")?.dataset.pageNumber}:${section.dataset.annotationId}`;
      resolveLink(section).then((resolved) => {
        if (resolved?.entries.length) pin(resolved, rect, key);
        else followLink(section, link);
      });
      return;
    }
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed) return;
    const citation = findTextCitation(event);
    if (citation) pin({ entries: citation.entries, dest: null, cited: citation.cited }, citation.rect, citation.key);
  }, true);

  async function followLink(section, link) {
    const pageNumber = Number(section.closest(".page")?.dataset.pageNumber);
    const annotation = (await getPageAnnotations(pageNumber)).get(section.dataset.annotationId);
    if (annotation?.dest) linkService.goToDestination(annotation.dest);
    else if (annotation?.action) linkService.executeNamedAction(annotation.action);
    else if (link?.onclick) link.onclick();
  }

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (hover.popover) hideHover();
    else pinned.at(-1)?.close();
  });

  container.addEventListener("scroll", () => {
    if (hover.popover || hover.key) hideHover();
  }, { passive: true });

  // ------------------------------------------------------------ cards

  function showHover(resolved, rect, key) {
    hover.popover?.remove();
    const card = createCard(resolved, { onPin: () => pinHoverCard(), onClose: () => hideHover() });
    hover.popover = card.element;
    card.element.addEventListener("mouseenter", () => {
      hover.pointerInside = true;
      cancelHide();
    });
    card.element.addEventListener("mouseleave", () => {
      hover.pointerInside = false;
      scheduleHide();
    });
    // Clicking anywhere on the card (but a link or button) pins it too.
    card.element.addEventListener("click", (event) => {
      if (event.target.closest("a, button, summary, label, input")) return;
      if (!card.element.classList.contains("pinned")) pinHoverCard();
    });
    card.element.dataset.key = key;
    card.place(rect);
  }

  function pinHoverCard() {
    const element = hover.popover;
    if (!element) return;
    hover.popover = null;
    hover.key = "";
    hover.pointerInside = false;
    element.dispatchEvent(new CustomEvent("pt-pin"));
  }

  function pin(resolved, rect, key) {
    const existing = pinned.find((card) => card.key === key);
    if (existing) {
      existing.element.animate([{ transform: "scale(1.03)" }, { transform: "scale(1)" }], { duration: 160 });
      return;
    }
    if (hover.popover && hover.popover.dataset.key === key) {
      pinHoverCard();
      return;
    }
    hideHover();
    const card = createCard(resolved, {});
    card.element.dataset.key = key;
    card.place(rect);
    card.element.dispatchEvent(new CustomEvent("pt-pin"));
  }

  function createCard(resolved, { onPin, onClose }) {
    const element = document.createElement("div");
    element.className = "reader-cite-popover";
    element.setAttribute("role", "dialog");
    const entries = resolved.entries.slice(0, MAX_ENTRIES);

    const head = document.createElement("div");
    head.className = "cite-head";
    const heading = document.createElement("span");
    heading.className = "cite-heading";
    const labels = entries.map((entry) => entry.label).filter(Boolean);
    heading.textContent = resolved.cited
      || (labels.length === entries.length && labels.length ? labels.map((label) => `[${label}]`).join(" ") : "")
      || (entries.length > 1 ? `${entries.length} references` : "Reference");
    const pinButton = iconButton("pin", "Pin (or click the citation)", () => onPin?.());
    pinButton.classList.add("cite-pin");
    const closeButton = iconButton("close", "Close (Esc)", () => (element.classList.contains("pinned") ? close() : onClose?.()));
    head.append(heading, pinButton, closeButton);

    const body = document.createElement("div");
    body.className = "cite-body";
    for (const entry of entries) body.append(renderEntry(entry, resolved));
    if (resolved.entries.length > entries.length) {
      const more = document.createElement("p");
      more.className = "cite-more";
      more.textContent = `and ${resolved.entries.length - entries.length} more`;
      body.append(more);
    }
    element.append(head, body);
    document.body.append(element);

    const card = { element, key: "", close, place };

    function close() {
      element.remove();
      const at = pinned.indexOf(card);
      if (at >= 0) pinned.splice(at, 1);
    }

    function place(rect) {
      const margin = 8;
      const width = element.offsetWidth;
      const height = element.offsetHeight;
      let left = rect.left + rect.width / 2 - width / 2;
      left = Math.max(margin, Math.min(window.innerWidth - width - margin, left));
      let top = rect.bottom + 6;
      if (top + height > window.innerHeight - margin && rect.top - height - 6 > margin) top = rect.top - height - 6;
      top = Math.max(margin, Math.min(window.innerHeight - height - margin, top));
      element.style.left = `${Math.round(left)}px`;
      element.style.top = `${Math.round(top)}px`;
      card.rect = rect;
    }

    // Lookups finish after the card is shown; a card that grew is kept on screen.
    element.addEventListener("pt-resize", () => {
      if (element.classList.contains("pinned")) {
        const box = element.getBoundingClientRect();
        if (box.bottom > window.innerHeight - 8) element.style.top = `${Math.max(8, window.innerHeight - 8 - box.height)}px`;
      } else if (card.rect) {
        place(card.rect);
      }
    });

    element.addEventListener("pt-pin", () => {
      element.classList.add("pinned");
      card.key = element.dataset.key || `pinned:${Date.now()}`;
      pinned.push(card);
      makeDraggable(element, head);
    }, { once: true });

    return card;
  }

  function renderEntry(entry, resolved) {
    const fields = guessReferenceFields(entry.text);
    const block = document.createElement("section");
    block.className = "cite-entry";

    const title = document.createElement("div");
    title.className = "cite-title";
    title.textContent = fields.title || entry.text.slice(0, 160);
    const authors = document.createElement("div");
    authors.className = "cite-authors";
    const meta = document.createElement("div");
    meta.className = "cite-meta";
    meta.textContent = fields.year ? String(fields.year) : "";
    const status = document.createElement("div");
    status.className = "cite-status";
    status.textContent = "Looking up this paper…";
    const links = document.createElement("div");
    links.className = "cite-links";
    const raw = document.createElement("details");
    raw.className = "cite-raw";
    const summary = document.createElement("summary");
    summary.textContent = "Reference as written";
    const rawText = document.createElement("p");
    rawText.textContent = fields.text;
    raw.append(summary, rawText);

    const renderLinks = (metadata) => {
      const doi = metadata?.doi || fields.doi;
      const arxiv = metadata?.arxiv || fields.arxiv;
      const query = metadata?.title || fields.title || fields.text.slice(0, 200);
      const items = [];
      if (doi) items.push(["DOI", `https://doi.org/${doi}`]);
      if (arxiv) items.push(["arXiv", `https://arxiv.org/abs/${arxiv}`]);
      if (!doi && !arxiv && fields.url) items.push(["Link", fields.url]);
      items.push(["Semantic Scholar", `https://www.semanticscholar.org/search?q=${encodeURIComponent(query)}`]);
      items.push(["Google Scholar", `https://scholar.google.com/scholar?q=${encodeURIComponent(query)}`]);
      links.replaceChildren(...items.map(([label, href]) => {
        const anchor = document.createElement("a");
        anchor.href = href;
        anchor.target = "_blank";
        anchor.rel = "noopener noreferrer";
        anchor.textContent = label;
        return anchor;
      }));
      if (resolved.dest || entry.pageNumber) {
        const jump = document.createElement("button");
        jump.type = "button";
        jump.className = "cite-jump";
        jump.textContent = "Go to reference";
        jump.addEventListener("click", () => jumpTo(entry, resolved.dest));
        links.append(jump);
      }
    };

    renderLinks(null);
    let found = null;
    const toRead = renderToReadToggle(entry, fields, () => found);
    block.append(title, authors, meta, status, links, ...(toRead ? [toRead.element] : []), raw);

    lookupReferenceMetadata(fields).then((metadata) => {
      found = metadata;
      toRead?.refresh();
      if (!metadata) {
        status.textContent = "Not found online. Showing the reference as written.";
        raw.open = true;
        return;
      }
      status.remove();
      title.textContent = metadata.title;
      authors.textContent = formatAuthors(metadata.authors);
      meta.textContent = [metadata.venue, metadata.year, Number.isFinite(metadata.citationCount) ? `cited by ${metadata.citationCount.toLocaleString()}` : ""]
        .filter(Boolean).join(" · ");
      renderLinks(metadata);
    }, () => {
      status.textContent = "Could not reach the paper databases. Showing the reference as written.";
      raw.open = true;
    }).finally(() => {
      block.closest(".reader-cite-popover")?.dispatchEvent(new CustomEvent("pt-resize"));
    });
    return block;
  }

  // "Add to To-read folder": ticking it puts the reference in the Drive folder
  // the to-read agent reads (src/sync/to-read-export.js).
  function renderToReadToggle(entry, fields, getMetadata) {
    const paper = getPaper();
    if (!paper?.documentKey) return null;
    const id = getReferenceId(paper.documentKey, fields.text);
    const label = document.createElement("label");
    label.className = "cite-to-read";
    label.title = "Ticked references go to the \"Paper Toaster To-read\" folder in Google Drive when Google sync is on.";
    const box = document.createElement("input");
    box.type = "checkbox";
    const text = document.createElement("span");
    text.textContent = "Add to To-read folder";
    label.append(box, text);
    isReferenceChecked(id).then((checked) => { box.checked = checked; }).catch(() => {});

    const describe = () => {
      const metadata = getMetadata();
      const current = getPaper() || paper;
      return {
        id,
        documentKey: paper.documentKey,
        paperTitle: current.title || "",
        paperUrl: current.url || "",
        text: fields.text,
        title: metadata?.title || fields.title || "",
        authors: metadata?.authors || [],
        year: metadata?.year || fields.year || null,
        venue: metadata?.venue || "",
        doi: metadata?.doi || fields.doi || "",
        arxiv: metadata?.arxiv || fields.arxiv || "",
        url: fields.url || ""
      };
    };
    box.addEventListener("change", () => {
      setReferenceChecked(describe(), box.checked).catch((error) => {
        console.warn("[Paper Toaster] Could not update the to-read list", error);
        box.checked = !box.checked;
      });
    });
    return {
      element: label,
      // Details found after the tick are written into the reference too.
      refresh() {
        if (box.checked && getMetadata()) setReferenceChecked(describe(), true).catch(() => {});
      }
    };
  }

  function jumpTo(entry, dest) {
    if (dest) {
      linkService.goToDestination(dest);
      return;
    }
    if (!entry.pageNumber) return;
    const top = Number.isFinite(entry.pageHeight) ? entry.pageHeight - entry.y + 12 : null;
    linkService.goToDestination([entry.pageNumber - 1, { name: "XYZ" }, null, top, null]);
  }

  function iconButton(icon, label, onClick) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "reader-button reader-icon-button";
    button.setAttribute("aria-label", label);
    const mask = document.createElement("span");
    mask.className = "reader-icon";
    mask.setAttribute("aria-hidden", "true");
    mask.style.setProperty("--icon", `url("${iconUrl(icon)}")`);
    button.append(mask);
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      onClick();
    });
    return button;
  }

  return { setDocument, hideHover };
}

function formatAuthors(authors = []) {
  if (!authors.length) return "";
  if (authors.length <= 4) return authors.join(", ");
  return `${authors.slice(0, 3).join(", ")}, … ${authors.at(-1)} (${authors.length} authors)`;
}

// A pinned card can be moved by its header.
function makeDraggable(element, handle) {
  handle.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || event.target.closest("button")) return;
    event.preventDefault();
    const box = element.getBoundingClientRect();
    const dx = event.clientX - box.left;
    const dy = event.clientY - box.top;
    handle.setPointerCapture(event.pointerId);
    const move = (moveEvent) => {
      const left = Math.max(0, Math.min(window.innerWidth - box.width, moveEvent.clientX - dx));
      const top = Math.max(0, Math.min(window.innerHeight - 40, moveEvent.clientY - dy));
      element.style.left = `${left}px`;
      element.style.top = `${top}px`;
    };
    const up = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("pointercancel", up);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
  });
}
