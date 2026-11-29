// No hover tooltips anywhere in the extension's own pages. Our code sets no
// title attributes; this also strips the ones added by libraries (PDF.js
// links, rendered Markdown, inline SVG titles).
function strip(root) {
  if (root.nodeType !== Node.ELEMENT_NODE) return;
  if (root.hasAttribute("title")) root.removeAttribute("title");
  if (root.localName === "title" && root.closest("svg")) {
    root.remove();
    return;
  }
  root.querySelectorAll("[title]").forEach((element) => element.removeAttribute("title"));
  root.querySelectorAll("svg title").forEach((element) => element.remove());
}

if (typeof document !== "undefined" && typeof MutationObserver !== "undefined") {
  strip(document.documentElement);
  new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === "attributes") strip(record.target);
      else record.addedNodes.forEach(strip);
    }
  }).observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ["title"] });
}
