// The tab bar at the top of the paper panel. Each tab is a paper from the
// library; the panel can keep several open and flip between them.
//
// - When the main view shows a paper, its tab comes to the front (or opens).
// - Clicking another tab shows that paper in the panel; the main view stays.
// - A double click also brings the paper up in the main view.
// - A short line on top marks tabs whose paper is open in a browser tab.
// - Tabs close with their × or a middle click. Past MAX_TABS, the tab used
//   longest ago closes to make room.

const STORAGE_KEY = "paperToasterPanelTabsV1";
export const MAX_PAPER_TABS = 8;

export function createPaperTabsController({ container, onSelect, onClose, onOpenInMainView }) {
  let tabs = readStoredTabs();
  let activeKey = "";
  let openInBrowser = new Set();

  container.setAttribute("role", "tablist");
  container.setAttribute("aria-label", "Open papers");

  container.addEventListener("click", (event) => {
    const tabElement = event.target.closest(".paper-tab");
    if (!tabElement) return;
    const documentKey = tabElement.dataset.documentKey;
    if (event.target.closest(".paper-tab-close")) {
      event.stopPropagation();
      close(documentKey);
      return;
    }
    select(documentKey);
  });
  container.addEventListener("dblclick", (event) => {
    const tabElement = event.target.closest(".paper-tab");
    if (!tabElement || event.target.closest(".paper-tab-close")) return;
    const tab = tabs.find((item) => item.documentKey === tabElement.dataset.documentKey);
    if (tab) onOpenInMainView?.({ ...tab });
  });
  // A middle click closes a tab, as in the browser.
  container.addEventListener("auxclick", (event) => {
    if (event.button !== 1) return;
    const tabElement = event.target.closest(".paper-tab");
    if (!tabElement) return;
    event.preventDefault();
    close(tabElement.dataset.documentKey);
  });
  container.addEventListener("mousedown", (event) => {
    if (event.button === 1 && event.target.closest(".paper-tab")) event.preventDefault();
  });
  container.addEventListener("keydown", (event) => {
    const tabElement = event.target.closest(".paper-tab-label");
    if (!tabElement) return;
    if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      event.preventDefault();
      const labels = [...container.querySelectorAll(".paper-tab-label")];
      const index = labels.indexOf(tabElement);
      const next = labels[(index + (event.key === "ArrowRight" ? 1 : -1) + labels.length) % labels.length];
      next?.focus();
    } else if ((event.key === "Delete" || event.key === "Backspace") && !event.repeat) {
      event.preventDefault();
      close(tabElement.closest(".paper-tab").dataset.documentKey);
    }
  });
  // A vertical wheel scrolls the row sideways.
  container.addEventListener("wheel", (event) => {
    if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
    container.scrollLeft += event.deltaY;
    event.preventDefault();
  }, { passive: false });

  render();

  // The main view (or a tab click) put this paper in the panel.
  function open(paper) {
    const documentKey = String(paper?.documentKey || "").trim();
    if (!documentKey) {
      setActive("");
      return;
    }
    const title = String(paper.title || "").trim();
    const existing = tabs.find((tab) => tab.documentKey === documentKey);
    if (existing) {
      if (title) existing.title = title;
      if (paper.url) existing.url = paper.url;
      existing.lastUsedAt = Date.now();
    } else {
      tabs.push({ documentKey, title, url: String(paper.url || ""), lastUsedAt: Date.now() });
      trimToLimit(documentKey);
    }
    activeKey = documentKey;
    save();
    render();
  }

  function setActive(documentKey) {
    const key = String(documentKey || "");
    activeKey = tabs.some((tab) => tab.documentKey === key) ? key : "";
    render();
  }

  // Which papers are open in browser tabs (a Set of document keys).
  function setOpenInBrowser(keys) {
    openInBrowser = new Set(keys || []);
    for (const element of container.querySelectorAll(".paper-tab")) {
      element.classList.toggle("open-in-browser", openInBrowser.has(element.dataset.documentKey));
    }
  }

  function updateTitle(documentKey, title) {
    const tab = tabs.find((item) => item.documentKey === documentKey);
    const nextTitle = String(title || "").trim();
    if (!tab || !nextTitle || tab.title === nextTitle) return;
    tab.title = nextTitle;
    save();
    const label = container.querySelector(`.paper-tab[data-document-key="${CSS.escape(documentKey)}"] .paper-tab-title`);
    if (label) label.textContent = nextTitle;
  }

  function remove(documentKey) {
    tabs = tabs.filter((tab) => tab.documentKey !== documentKey);
    if (activeKey === documentKey) activeKey = "";
    save();
    render();
  }

  function select(documentKey) {
    const tab = tabs.find((item) => item.documentKey === documentKey);
    if (!tab || documentKey === activeKey) return;
    tab.lastUsedAt = Date.now();
    activeKey = documentKey;
    save();
    render();
    onSelect?.({ ...tab });
  }

  function close(documentKey) {
    const index = tabs.findIndex((tab) => tab.documentKey === documentKey);
    if (index < 0) return;
    const wasActive = documentKey === activeKey;
    tabs.splice(index, 1);
    let next = null;
    if (wasActive) {
      // Like the browser: the tab to the right takes its place, else the one to the left.
      next = tabs[index] || tabs[index - 1] || null;
      activeKey = next?.documentKey || "";
      if (next) next.lastUsedAt = Date.now();
    }
    save();
    render();
    onClose?.({ documentKey, wasActive, next: next ? { ...next } : null });
  }

  function trimToLimit(keepKey) {
    while (tabs.length > MAX_PAPER_TABS) {
      const candidates = tabs.filter((tab) => tab.documentKey !== keepKey && tab.documentKey !== activeKey);
      if (!candidates.length) break;
      const oldest = candidates.reduce((a, b) => (a.lastUsedAt <= b.lastUsedAt ? a : b));
      tabs = tabs.filter((tab) => tab !== oldest);
    }
  }

  function render() {
    container.replaceChildren(...tabs.map(renderTab));
    container.hidden = tabs.length === 0;
    document.body.classList.toggle("has-paper-tabs", tabs.length > 0);
    const active = container.querySelector(".paper-tab.active");
    if (active) {
      window.requestAnimationFrame(() => active.scrollIntoView({ block: "nearest", inline: "nearest" }));
    }
  }

  function renderTab(tab) {
    const isActive = tab.documentKey === activeKey;
    const element = document.createElement("div");
    element.className = "paper-tab";
    element.classList.toggle("active", isActive);
    element.classList.toggle("open-in-browser", openInBrowser.has(tab.documentKey));
    element.dataset.documentKey = tab.documentKey;

    const label = document.createElement("button");
    label.type = "button";
    label.className = "paper-tab-label";
    label.setAttribute("role", "tab");
    label.setAttribute("aria-selected", String(isActive));
    label.tabIndex = isActive || (!activeKey && tab === tabs[0]) ? 0 : -1;
    const title = document.createElement("span");
    title.className = "paper-tab-title";
    title.textContent = tab.title || "Untitled paper";
    label.append(title);

    const closeButton = document.createElement("button");
    closeButton.type = "button";
    closeButton.className = "paper-tab-close";
    closeButton.tabIndex = -1;
    closeButton.setAttribute("aria-label", `Close ${tab.title || "paper"}`);
    closeButton.innerHTML = '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M18 6 6 18"></path><path d="m6 6 12 12"></path></svg>';

    element.append(label, closeButton);
    return element;
  }

  function save() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(tabs));
    } catch {
      // Remembering open tabs is a convenience.
    }
  }

  return {
    open,
    setActive,
    setOpenInBrowser,
    updateTitle,
    remove,
    close,
    getActiveKey: () => activeKey,
    getTabs: () => tabs.map((tab) => ({ ...tab }))
  };
}

function readStoredTabs() {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
    if (!Array.isArray(parsed)) return [];
    const seen = new Set();
    return parsed
      .map((tab) => ({
        documentKey: String(tab?.documentKey || "").trim(),
        title: String(tab?.title || ""),
        url: String(tab?.url || ""),
        lastUsedAt: Number(tab?.lastUsedAt) || 0
      }))
      .filter((tab) => tab.documentKey && !seen.has(tab.documentKey) && seen.add(tab.documentKey))
      .slice(0, MAX_PAPER_TABS);
  } catch {
    return [];
  }
}
