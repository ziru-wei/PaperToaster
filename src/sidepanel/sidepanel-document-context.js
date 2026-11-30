import { MessageType } from "../shared/messages.js";
import { getLinkedBrowserWindow, isPoppedOutSidePanel } from "../shared/side-panel-window.js";
import { normalizeOpenableUrl, openPaperUrlInExistingTab } from "../browser/open-paper-tab.js";
import {
  canDownloadParserArtifacts,
  downloadParserArtifacts
} from "../document/download-parser-artifacts.js";
import { DEFAULT_PARSER_ID } from "../parsers/parser-registry.js";
import {
  canLoadDocumentFromTab,
  getCachedDocumentForUrl,
  loadDocumentForTab,
  isLocalPdfFileUrl,
  saveDocumentForUrl
} from "../document/load-document.js";
import { importLocalPdfFromFileUrl } from "../document/local-pdf-import.js";
import { getStoredDocumentByDocumentKey } from "../storage/document-store.js";
import { getDocumentMemoryKey } from "../storage/document-key.js";
import { getLibraryPaperSummary } from "../storage/library-store.js";
import {
  PARSING_SETTINGS_KEY,
  getParsingSettings,
  normalizeParsingSettings
} from "../storage/parsing-settings-store.js";

const DOCUMENT_CACHE_VERSION = "v18";
const AGENT_CONNECTION_ERROR_PATTERN = /^(?:typeerror:\s*)?failed to fetch\.?$/i;

export function createSidePanelDocumentContext({
  elements,
  conversation,
  selectionPanel,
  onDocumentChange,
  onComparativeReadingContext,
  onAskReadinessChange,
  onAgentConnectionError,
  onDiagnostic
}) {
  let activeTab = null;
  // Saved copies of local files that should parse as soon as their tab opens.
  const parseOnArrivalUrls = new Set();
  let currentDocument = null;
  let titleSaveTimer = null;
  let refreshTimer = null;
  let documentRequestId = 0;
  let currentPaperUrl = "";
  let manualParseReady = false;
  let preservedViewTabId = null;
  let preservingExternalNavigation = false;
  // A paper picked from the panel's tab bar stays in the panel until the main
  // view moves (another tab, another address, another dashboard selection).
  let pinnedView = null;
  // The paper the main view itself shows, whatever the panel shows.
  let mainDocumentKey = "";

  elements.reloadPdf.addEventListener("click", () => {
    const confirmed = window.confirm(
      "Reload and re-parse this PDF? This may reset the chat context."
    );
    if (!confirmed) {
      return;
    }
    loadPdf({ bypassCache: true });
  });
  elements.downloadPaperArtifacts.addEventListener("click", downloadCurrentParserArtifacts);
  elements.openPaperUrl?.addEventListener("click", openCurrentPaperUrl);
  elements.documentTitle.addEventListener("input", updateManualDocumentTitle);

  function start() {
    refreshState();
    window.setInterval(refreshSelection, 1500);
    chrome.tabs.onActivated.addListener(handleTabActivated);
    chrome.tabs.onUpdated.addListener(handleTabUpdated);
    if (isPoppedOutSidePanel()) {
      // In its own window the panel follows whichever browser window was used last.
      chrome.windows.onFocusChanged.addListener(handleWindowFocusChanged);
      // Tab events can be missed (another window's tab, a paper swapped inside a
      // Reader frame), so also check now and then that the paper shown is still
      // the one in front in the browser window.
      window.setInterval(checkLinkedTabChanged, 1000);
    }
    chrome.storage.onChanged.addListener(handleParsingSettingsChanged);
    // A Reader that finished loading (also one inside a page's frame) is a paper to show.
    chrome.runtime.onMessage.addListener((message, sender) => {
      if (message?.type === MessageType.READER_READY && sender.tab?.id === activeTab?.id) {
        scheduleRefreshState();
      }
    });
  }

  async function refreshState() {
    let request = null;
    let nextTab = null;
    try {
      nextTab = await getActiveTab();
    } catch {
      // No browser tab to follow for a moment (the panel's own window has
      // focus, a tab is still opening): keep what the panel shows, quietly.
      if (!currentDocument && !pinnedView) renderIdleState(true);
      return;
    }
    if (pinnedView) {
      if (getTabSignature(nextTab) === pinnedView.signature) {
        activeTab = nextTab;
        return;
      }
      pinnedView = null;
    }
    // The main view moved to a page that is not a paper (and not the dashboard):
    // the panel stays on the paper it shows.
    if (currentDocument && !isReadingDashboardTab(nextTab) && !canLoadDocumentFromTab(nextTab)) {
      activeTab = nextTab;
      return;
    }

    setBusy(elements.reloadPdf, true);
    renderContextReady(false);
    clearError();

    try {
      activeTab = nextTab;
      renderTab(activeTab);
      request = beginDocumentRequest(activeTab);
      renderIdleState(false);

      if (isReadingDashboardTab(activeTab)) {
        await renderLibraryPaperContextIfCurrent(request);
        return;
      }

      if (!canLoadDocumentFromTab(activeTab)) {
        await renderDocumentIfCurrent(null, request);
        renderIdleState(true);
        return;
      }

      const cached = await getCachedDocumentForUrl({
        url: activeTab.url,
        parserId: getSelectedParserId(),
        cacheVersion: DOCUMENT_CACHE_VERSION,
        onDiagnostic
      });
      if (!isCurrentDocumentRequest(request)) {
        return;
      }

      // A paper read before the parser last changed has no copy for this
      // version yet: show the earlier copy instead of the empty "light the stove" screen.
      const earlier = cached ? null : await getEarlierParsedDocument(activeTab.url);
      if (!isCurrentDocumentRequest(request)) {
        return;
      }

      if (cached) {
        parseOnArrivalUrls.delete(activeTab.url);
        await renderDocumentIfCurrent(cached, request);
      } else if (earlier) {
        parseOnArrivalUrls.delete(activeTab.url);
        await renderDocumentIfCurrent(earlier, request);
        // With auto-parse on, bring it up to the current parser in the background.
        const parsingSettings = await getParsingSettings();
        if (parsingSettings.autoParse && isCurrentDocumentRequest(request)) {
          void loadPdf({ bypassCache: false });
        }
      } else {
        await renderDocumentIfCurrent(null, request, { preserveConversationView: true });
        const parsingSettings = await getParsingSettings();
        if (!isCurrentDocumentRequest(request)) {
          return;
        }
        // A local PDF that was just copied in keeps going without a second click.
        const continueParse = parseOnArrivalUrls.delete(activeTab.url);
        if (parsingSettings.autoParse || continueParse) {
          await loadPdf({ bypassCache: false });
        } else {
          renderIdleState(true, { manualParse: true });
        }
      }

      await refreshSelection();
    } catch (error) {
      if (!request || isCurrentDocumentRequest(request)) {
        showError(error.message);
      }
    } finally {
      if (!request || isCurrentDocumentRequest(request)) {
        setBusy(elements.reloadPdf, false);
      }
    }
  }

  function scheduleRefreshState() {
    window.clearTimeout(refreshTimer);
    refreshTimer = window.setTimeout(() => {
      refreshState();
    }, 250);
  }

  function handleTabActivated(activeInfo) {
    if (preservingExternalNavigation || activeInfo?.tabId === preservedViewTabId) {
      return;
    }
    if (
      isPoppedOutSidePanel() &&
      Number.isInteger(activeTab?.windowId) &&
      activeInfo?.windowId !== activeTab.windowId
    ) {
      // Another window's tab; focusing that window brings it in.
      return;
    }
    preservedViewTabId = null;
    scheduleRefreshState();
  }

  let linkedTabCheckBusy = false;
  async function checkLinkedTabChanged() {
    if (linkedTabCheckBusy || preservingExternalNavigation || hasPreservedView() || document.hidden) {
      return;
    }
    linkedTabCheckBusy = true;
    try {
      const tab = await queryActiveTab();
      if (!tab?.id || !tab.url) return;
      const changed = tab.id !== activeTab?.id ||
        tab.windowId !== activeTab?.windowId ||
        tab.url !== activeTab?.rawUrl;
      if (changed) {
        scheduleRefreshState();
        return;
      }
      // Same tab and address, but a Reader may now show another paper.
      const reader = await chrome.runtime.sendMessage({
        type: MessageType.GET_READER_TAB,
        tabId: tab.id,
        tabUrl: tab.url
      }).catch(() => null);
      if (reader?.sourceUrl && activeTab?.url && reader.sourceUrl !== activeTab.url) {
        scheduleRefreshState();
      }
    } catch {
      // Try again on the next tick.
    } finally {
      linkedTabCheckBusy = false;
    }
  }

  async function handleWindowFocusChanged(windowId) {
    if (
      preservingExternalNavigation ||
      windowId === chrome.windows.WINDOW_ID_NONE ||
      windowId === activeTab?.windowId
    ) {
      return;
    }
    const focusedWindow = await chrome.windows.get(windowId).catch(() => null);
    if (focusedWindow?.type === "normal") {
      preservedViewTabId = null;
      scheduleRefreshState();
    }
  }

  function handleTabUpdated(tabId, changeInfo) {
    if (preservingExternalNavigation || tabId === preservedViewTabId) {
      return;
    }
    if (activeTab?.id !== tabId) {
      return;
    }

    if (changeInfo.url || changeInfo.status === "complete") {
      scheduleRefreshState();
    }
  }

  async function preserveViewWhileOpening(openAction) {
    preservingExternalNavigation = true;
    try {
      const result = await openAction();
      preservedViewTabId = Number.isInteger(result?.tabId) ? result.tabId : null;
      return result;
    } finally {
      preservingExternalNavigation = false;
    }
  }

  async function preserveViewForActiveTab() {
    const tab = await getActiveTab();
    activeTab = tab;
    preservedViewTabId = tab.id;
  }

  function hasPreservedView() {
    return Number.isInteger(preservedViewTabId);
  }

  function resumeActiveTabContext() {
    preservedViewTabId = null;
    preservingExternalNavigation = false;
    refreshState();
  }

  function handleParsingSettingsChanged(changes, areaName) {
    if (areaName !== "local" || !changes[PARSING_SETTINGS_KEY]) {
      return;
    }

    const previous = normalizeParsingSettings(changes[PARSING_SETTINGS_KEY].oldValue);
    const next = normalizeParsingSettings(changes[PARSING_SETTINGS_KEY].newValue);
    if (!previous.autoParse && next.autoParse && manualParseReady) {
      scheduleRefreshState();
    }
  }

  function beginDocumentRequest(tab) {
    documentRequestId += 1;
    return {
      id: documentRequestId,
      tabId: tab?.id || null,
      url: tab?.url || ""
    };
  }

  function isCurrentDocumentRequest(request) {
    return Boolean(
      request &&
      request.id === documentRequestId &&
      activeTab?.id === request.tabId &&
      activeTab?.url === request.url
    );
  }

  async function refreshSelection() {
    try {
      activeTab = await getActiveTab();
      // A selection in the main view belongs to its paper, not to a pinned one.
      if (pinnedView) {
        return;
      }
      if (isReadingDashboardTab(activeTab) || !canLoadDocumentFromTab(activeTab)) {
        // No PDF selection here; quotes sent from the mind map stay.
        selectionPanel.render(null);
        return;
      }

      const response = await sendMessage({
        type: MessageType.GET_LATEST_SELECTION,
        tabId: activeTab.id,
        tabUrl: activeTab.url
      });
      selectionPanel.render(response.selection);
    } catch {
      // Keep the panel quiet if the background worker is waking up.
    }
  }

  async function loadPdf(options = {}) {
    let request = null;
    const bypassCache = options.bypassCache !== false;
    setBusy(elements.reloadPdf, true);
    renderContextReady(false);
    clearError();
    clearDiagnostics();
    pinnedView = null;

    try {
      onDiagnostic?.("Step 1: reading active browser tab.");
      activeTab = await getActiveTab();
      renderTab(activeTab);
      request = beginDocumentRequest(activeTab);
      renderIdleState(false);
      onDiagnostic?.(`Active tab URL: ${activeTab.url}`);

      if (isReadingDashboardTab(activeTab)) {
        await renderLibraryPaperContextIfCurrent(request);
        onDiagnostic?.("Load skipped: Reading Dashboard uses stored paper context.");
        return;
      }

      if (!canLoadDocumentFromTab(activeTab)) {
        await renderDocumentIfCurrent(null, request);
        renderIdleState(true);
        onDiagnostic?.("Load skipped: active tab is not a recognized PDF viewer.");
        return;
      }

      if (isLocalPdfFileUrl(activeTab.url)) {
        // Read the saved copy rather than the file path, so moving or deleting
        // the original never loses the paper.
        setStatus("Saving a copy of this PDF...");
        const { viewerUrl } = await importLocalPdfFromFileUrl(activeTab.url);
        onDiagnostic?.("Saved a copy of the local PDF; opening the saved copy.");
        parseOnArrivalUrls.add(viewerUrl);
        await chrome.tabs.update(activeTab.id, { url: viewerUrl });
        return;
      }

      const parserId = getSelectedParserId();
      setStatus("Loading PDF...");
      renderDocumentTitle(null);

      const result = await loadDocumentForTab({
        tab: activeTab,
        parserId,
        cacheVersion: DOCUMENT_CACHE_VERSION,
        bypassCache,
        onDiagnostic,
        onTitleInfo: (titleInfo) => {
          if (isCurrentDocumentRequest(request)) {
            renderDocumentTitle(titleInfo);
          }
        }
      });

      if (!isCurrentDocumentRequest(request)) {
        return;
      }

      if (result.skipped) {
        return;
      }

      if (result.document) {
        await renderDocumentIfCurrent(result.document, request);
      }
    } catch (error) {
      if (!request || isCurrentDocumentRequest(request)) {
        showError(`Could not load PDF.\n${error.message || String(error)}`);
      }
    } finally {
      if (!request || isCurrentDocumentRequest(request)) {
        setBusy(elements.reloadPdf, false);
      }
    }
  }

  async function activateIdleToaster() {
    if (!manualParseReady) {
      return false;
    }

    manualParseReady = false;
    await loadPdf({ bypassCache: false });
    return true;
  }

  async function renderLibraryPaperContextIfCurrent(request) {
    selectionPanel.clearComposerSelection();
    const response = await sendMessage({
      type: MessageType.GET_LIBRARY_PAPER_CONTEXT
    });
    if (!isCurrentDocumentRequest(request)) {
      return;
    }

    const documentKey = String(response.context?.documentKey || "").trim();
    const mode = String(response.context?.mode || "").trim();
    if (mode !== "library-paper" || !documentKey) {
      await renderDocumentIfCurrent(null, request, { preserveConversationView: true });
      await onComparativeReadingContext?.(response.context || {});
      return;
    }

    const [document, paper] = await Promise.all([
      getStoredDocumentByDocumentKey(documentKey),
      getLibraryPaperSummary(documentKey)
    ]);
    if (!isCurrentDocumentRequest(request)) {
      return;
    }

    if (!document) {
      await renderDocumentIfCurrent(null, request);
      renderLibraryPaperHeader(paper);
      setStatus("No cached paper context found for this dashboard item.");
      return;
    }

    await renderDocumentIfCurrent(mergeLibraryDocument(document, paper, response.context), request);
  }

  async function renderDocumentIfCurrent(document, request, options = {}) {
    if (!isCurrentDocumentRequest(request)) {
      return;
    }

    await renderDocument(document, options);
  }

  async function renderDocument(document, options = {}) {
    if (!pinnedView) {
      mainDocumentKey = String(document?.documentKey || "");
    }
    if (!document) {
      currentDocument = null;
      await conversation.setDocumentUrl("");
      if (!options.preserveConversationView) {
        await conversation.setSavedQuestionAnswerViewActive(false);
      }
      renderDocumentTitle(null);
      await onDocumentChange?.(null, options);
      renderContextReady(false);
      elements.downloadPaperArtifacts.disabled = true;
      elements.pdfStatus.textContent = "";
      onAskReadinessChange?.();
      return;
    }

    currentDocument = document;
    renderIdleState(false);
    renderDocumentTitle(document);
    renderPaperUrl(document.url || "");
    renderContextReady(true, document);
    elements.downloadPaperArtifacts.disabled = !canDownloadParserArtifacts(document);
    elements.pdfStatus.textContent = "";
    await conversation.setDocumentUrl(document.url, {
      documentKey: document.documentKey
    });
    await onDocumentChange?.(document, options);
    onAskReadinessChange?.();
  }

  function renderTab(tab) {
    if (!tab) {
      renderPaperUrl("");
      return;
    }

    renderPaperUrl(tab.url);
  }

  function renderLibraryPaperHeader(paper) {
    if (!paper) {
      return;
    }

    renderIdleState(false);
    renderDocumentTitle({
      title: paper.title || "Untitled paper"
    });
    renderPaperUrl(paper.canonicalUrl || paper.documentKey || "");
  }

  function renderPaperUrl(url) {
    currentPaperUrl = normalizeOpenableUrl(url);
    if (elements.openPaperUrl) elements.openPaperUrl.disabled = !currentPaperUrl;
  }

  async function openCurrentPaperUrl() {
    const url = getCurrentPaperUrl();
    if (!url) {
      return;
    }

    try {
      await openPaperUrlInExistingTab(url);
    } catch (error) {
      showError(`Could not open paper URL.\n${error.message || String(error)}`);
    }
  }

  function downloadCurrentParserArtifacts() {
    if (!window.confirm("Download this paper's parser artifacts as a ZIP file?")) {
      return;
    }
    try {
      downloadParserArtifacts(currentDocument);
    } catch (error) {
      showError(`Could not download parser artifacts.\n${error.message || String(error)}`);
    }
  }

  function getCurrentPaperUrl() {
    const documentUrl = normalizeOpenableUrl(currentDocument?.url);
    if (documentUrl) {
      return documentUrl;
    }

    if (currentPaperUrl) {
      return currentPaperUrl;
    }

    const activeUrl = normalizeOpenableUrl(activeTab?.url);
    if (!isReadingDashboardTab(activeTab) && activeUrl) {
      return activeUrl;
    }

    return "";
  }

  function updateManualDocumentTitle() {
    if (document.body.classList.contains("comparative-mode")) {
      return;
    }

    const title = normalizeManualTitle(elements.documentTitle.value);
    elements.documentTitle.classList.toggle("muted", !title);

    if (!currentDocument) {
      return;
    }

    currentDocument.title = title;
    currentDocument.titleSource = title ? "manual" : "";
    if (title) {
      currentDocument.titleIssue = null;
    }

    queueCurrentDocumentCacheSave();
  }

  function queueCurrentDocumentCacheSave() {
    const documentUrl = currentDocument?.url || activeTab?.url || "";
    if (!currentDocument || !documentUrl) {
      return;
    }

    window.clearTimeout(titleSaveTimer);
    titleSaveTimer = window.setTimeout(async () => {
      try {
        await saveDocumentForUrl({
          url: documentUrl,
          parserId: getSelectedParserId(),
          cacheVersion: DOCUMENT_CACHE_VERSION,
          document: currentDocument
        });
      } catch (error) {
        onDiagnostic?.(`Manual title cache save skipped: ${error.message || String(error)}`);
      }
    }, 400);
  }

  function renderContextReady(isReady, document = null) {
    elements.contextReadyIndicator.classList.toggle("ready", Boolean(isReady));
    elements.contextReadyIndicator.classList.toggle("loading", !isReady);
    elements.contextReadyIndicator.classList.toggle("warning", false);
    elements.contextReadyIndicator.setAttribute("aria-label", elements.contextReadyIndicator.title);
  }

  function renderDocumentTitle(document) {
    elements.documentTitle.readOnly = false;
    const title = document?.title?.trim();

    if (title) {
      elements.documentTitle.value = title;
      elements.documentTitle.placeholder = "Document title";
      elements.documentTitle.classList.remove("muted");
      elements.documentTitle.removeAttribute("title");
      return;
    }

    elements.documentTitle.value = "";
    elements.documentTitle.placeholder = "Title not found";
    elements.documentTitle.classList.add("muted");
    elements.documentTitle.removeAttribute("title");
  }

  function showError(message) {
    const normalizedMessage = String(message || "").trim();
    elements.pdfStatus.textContent = normalizedMessage;
    elements.pdfStatus.removeAttribute("title");
    elements.pdfStatus.classList.add("error");
    setAgentConnectionErrorState(AGENT_CONNECTION_ERROR_PATTERN.test(normalizedMessage));
  }

  function setStatus(message) {
    elements.pdfStatus.textContent = message;
    elements.pdfStatus.removeAttribute("title");
    elements.pdfStatus.classList.remove("error");
    setAgentConnectionErrorState(false);
  }

  function clearError() {
    elements.pdfStatus.classList.remove("error");
    setAgentConnectionErrorState(false);
  }

  function setAgentConnectionErrorState(isAgentConnectionError) {
    // The copy-command fallback lives in the composer; only a failed Agent
    // request turns it on here, and the composer clears it once the Agent answers.
    if (isAgentConnectionError) {
      onAgentConnectionError?.();
    }
  }


  function setBusy(button, busy) {
    button.disabled = busy;
  }

  function renderIdleState(isIdle, options = {}) {
    manualParseReady = Boolean(isIdle && options.manualParse);
    document.body.classList.toggle("idle-mode", Boolean(isIdle));
    document.body.classList.toggle("manual-parse-mode", manualParseReady);
    elements.idleState.hidden = !isIdle;
    elements.idleOpenDashboard.hidden = manualParseReady;
    elements.idleState.querySelector(".idle-bubble").hidden = !manualParseReady;
    elements.manualParseTrigger.hidden = !manualParseReady;

    if (!isIdle) {
      return;
    }

    elements.pdfStatus.textContent = "";
    elements.pdfStatus.classList.remove("error");
    renderPaperUrl("");
    elements.reloadPdf.disabled = true;
    elements.downloadPaperArtifacts.disabled = true;
    elements.documentStar.disabled = true;
    elements.conversationThreadArchive.disabled = true;
    elements.conversationThread.hidden = true;
    selectionPanel.clearComposerSelection();
  }

  function getCurrentDocument() {
    return currentDocument;
  }

  // Shows a library paper picked from the tab bar. The main view's own paper
  // goes back to following the main view. Resolves false when the paper is gone.
  async function showLibraryPaper(documentKey) {
    const key = String(documentKey || "").trim();
    if (!key) return false;
    const tab = await getActiveTab().catch(() => null);
    if (tab) activeTab = tab;
    preservedViewTabId = null;
    if (key === mainDocumentKey) {
      // Back to the main view's own paper: follow the main view again.
      pinnedView = null;
      await refreshState();
      if (currentDocument?.documentKey === key) return true;
    }
    pinnedView = { signature: getTabSignature(activeTab), documentKey: key };
    const request = beginDocumentRequest(activeTab);
    clearError();
    renderIdleState(false);
    const [storedDocument, paper] = await Promise.all([
      getStoredDocumentByDocumentKey(key).catch(() => null),
      getLibraryPaperSummary(key).catch(() => null)
    ]);
    if (!isCurrentDocumentRequest(request) || pinnedView?.documentKey !== key) return true;
    if (!storedDocument) {
      pinnedView = null;
      return false;
    }
    selectionPanel.clearComposerSelection();
    await renderDocumentIfCurrent(mergeLibraryDocument(storedDocument, paper, {
      mode: "library-paper",
      source: "panel-tab"
    }), request);
    // Reload parses the main view's paper, so it waits until the panel follows it again.
    elements.reloadPdf.disabled = true;
    return true;
  }

  // The last tab was closed: the panel is empty until the main view moves.
  async function showEmptyPanel() {
    const tab = await getActiveTab().catch(() => null);
    if (tab) activeTab = tab;
    preservedViewTabId = null;
    pinnedView = { signature: getTabSignature(activeTab), documentKey: "" };
    const request = beginDocumentRequest(activeTab);
    await renderDocumentIfCurrent(null, request);
    renderIdleState(true);
  }

  // Follow the main view again.
  function followMainView() {
    pinnedView = null;
    scheduleRefreshState();
  }

  // A paper picked in the dashboard (while it is the main view) is a move of the main view.
  function handleLibraryContextChanged() {
    if (pinnedView && isReadingDashboardTab(activeTab)) {
      pinnedView = null;
    }
    scheduleRefreshState();
  }

  function isPinned() {
    return Boolean(pinnedView);
  }

  async function refreshFromSync() {
    if (!currentDocument?.documentKey) return;
    const previous = currentDocument;
    const requestId = documentRequestId;
    const [document, paper] = await Promise.all([
      getStoredDocumentByDocumentKey(previous.documentKey),
      getLibraryPaperSummary(previous.documentKey)
    ]);
    if (requestId !== documentRequestId || currentDocument !== previous) return;
    await renderDocument(document ? {
      ...previous,
      ...document,
      url: previous.url,
      title: paper?.title || document.title
    } : null, { preserveConversationView: true });
  }

  return {
    start,
    scheduleRefreshState,
    refreshSelection,
    activateIdleToaster,
    preserveViewWhileOpening,
    preserveViewForActiveTab,
    hasPreservedView,
    resumeActiveTabContext,
    getCurrentDocument,
    showLibraryPaper,
    showEmptyPanel,
    followMainView,
    handleLibraryContextChanged,
    isPinned,
    refreshFromSync,
    clearError,
    showError
  };
}

async function sendMessage(message) {
  const response = await chrome.runtime.sendMessage(message);
  if (!response?.ok) {
    throw new Error(response?.error || "Extension request failed.");
  }
  return response;
}

// The newest parsed copy of this paper from any parser version, or null.
async function getEarlierParsedDocument(url) {
  const documentKey = getDocumentMemoryKey(url);
  if (!documentKey) return null;
  const document = await getStoredDocumentByDocumentKey(documentKey).catch(() => null);
  const hasText = Array.isArray(document?.pages) && document.pages.some((page) => page?.text?.trim());
  return hasText || document?.markdown?.trim() ? document : null;
}

async function getActiveTab() {
  const found = await queryActiveTab();
  // A tab still opening has only its pending address.
  const tab = found && !found.url && found.pendingUrl ? { ...found, url: found.pendingUrl } : found;
  if (!tab?.id || !tab.url) {
    throw new Error("No active browser tab found.");
  }
  // A Reader tab (or a page with a Reader in a frame) stands for the paper it
  // shows: everything below works on the paper's own address.
  const reader = await chrome.runtime.sendMessage({
    type: MessageType.GET_READER_TAB,
    tabId: tab.id,
    tabUrl: tab.url
  }).catch(() => null);
  return {
    id: tab.id,
    windowId: tab.windowId,
    title: tab.title || "",
    url: reader?.sourceUrl || tab.url,
    rawUrl: tab.url
  };
}

// What the main view shows: the browser tab and the address in it.
function getTabSignature(tab) {
  if (!tab) return "";
  return `${tab.windowId}:${tab.id}:${tab.rawUrl || ""}:${tab.url || ""}`;
}

async function queryActiveTab() {
  if (isPoppedOutSidePanel()) {
    const linkedWindow = await getLinkedBrowserWindow({ populate: true });
    return linkedWindow?.tabs?.find((tab) => tab.active) || null;
  }
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
  if (tab) return tab;
  const [lastFocusedTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
  return lastFocusedTab || null;
}

function getSelectedParserId() {
  return DEFAULT_PARSER_ID;
}

function normalizeManualTitle(title) {
  return String(title || "")
    .replace(/\s+/g, " ")
    .trim();
}

function isReadingDashboardTab(tab) {
  const dashboardUrl = chrome.runtime.getURL("src/dashboard/dashboard.html");
  return Boolean(tab?.url?.startsWith(dashboardUrl));
}

function mergeLibraryDocument(document, paper, context = {}) {
  return {
    ...document,
    url: document.url || paper?.canonicalUrl || "",
    title: document.title || paper?.title || "",
    titleSource: document.titleSource || paper?.titleSource || "",
    isStarred: Boolean(paper?.isStarred),
    group: paper?.group || "",
    groupTone: paper?.groupTone ?? null,
    sidePanelContextMode: String(context?.mode || ""),
    sidePanelContextSource: String(context?.source || ""),
    sidePanelContextSelectedAt: Number(context?.selectedAt) || 0
  };
}

function clearDiagnostics() {
  // Diagnostics stay in the console now; the side panel UI stays minimal.
}

function formatContextReadyLabel(document) {
  if (!document) {
    return "Context ready";
  }

  const parserLabel = document.parser?.label || document.parser?.id || "unknown parser";
  const outputKind = document.parser?.outputKind ? `/${document.parser.outputKind}` : "";
  const outlineType = document.metadata?.outlineType;
  const mode = outlineType ? ` · ${outlineType} outline` : "";
  const degraded = document.metadata?.degradedMode ? " · degraded reconstruction" : "";
  return `Context ready · ${parserLabel}${outputKind}${mode}${degraded}`;
}
