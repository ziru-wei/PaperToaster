import { MessageType } from "../shared/messages.js";
import {
  getOpenPaperDocumentKeys,
  openExtensionPageInExistingTab,
  openPaperUrlInExistingTab
} from "../browser/open-paper-tab.js";
import { isPoppedOutSidePanel } from "../shared/side-panel-window.js";
import {
  COMPARATIVE_PROMPT_PRESETS_KEY,
  PROMPT_PRESETS_KEY
} from "../storage/prompt-presets-store.js";
import {
  COMPARISON_SETTINGS_KEY,
  normalizeComparisonSettings
} from "../storage/comparison-settings-store.js";
import {
  SAVED_QA_SETTINGS_KEY,
  getSavedQaSettings,
  normalizeSavedQaSettings
} from "../storage/saved-qa-settings-store.js";
import {
  areSavedQuestionAnswerUnitsCollapsed,
  setSavedQuestionAnswerUnitsCollapsed
} from "./conversation-message-renderer.js";
import { createAskFlowController } from "./ask-flow-controller.js";
import { createComposerController } from "./composer-controller.js";
import { createComposerClearanceController } from "./composer-clearance-controller.js";
import { createComparativeReadingController } from "./comparative-reading-controller.js";
import { createConversationPanelController } from "./conversation-panel-controller.js";
import { createPaperActionsController } from "./paper-actions-controller.js";
import { createPaperMentionMenuController } from "./paper-mention-menu.js";
import { createPromptPresetMenuController } from "./prompt-preset-menu.js";
import { createScrollToLatestController } from "./scroll-to-latest-controller.js";
import { hydrateBreadTextElement } from "./bread-text.js";
import { createSelectionPanelController } from "./selection-panel-controller.js";
import { createSidePanelDocumentContext } from "./sidepanel-document-context.js";
import { createPaperTabsController } from "./paper-tabs-controller.js";
import { getStoredDocumentByDocumentKey } from "../storage/document-store.js";
import { getSidePanelElements } from "./sidepanel-elements.js";
import { createAgentOfflineComposerHint } from "./agent-offline-composer-hint.js";
import { initializeUpdateNotice } from "../components/update-notice.js";
import { createDuplicatePaperNotice } from "../components/duplicate-paper-notice.js";

import { createMindMapPanel } from "../mindmap/mindmap-panel.js";
import { refreshPaperPropertiesPanels } from "./paper-properties-panel.js";

const SAVED_QA_TOGGLE_TOP_KEY = "savedQaToggleTopPercent";

const elements = getSidePanelElements();
initializeUpdateNotice();
const duplicatePaperNotice = createDuplicatePaperNotice({ onDiagnostic: (message) => addDiagnostic(message) });
let composer = null;
let paperActions = null;
let conversation = null;
let comparativeReading = null;
let paperMentionMenu = null;
let lastAutoOpenedSavedContextId = "";
let savedQaFeedbackTimer = null;
let currentDocumentContextKind = "none";
let savedQaDocumentKey = "";
let directPdfChatOverrideDocumentKey = "";

const scrollToLatest = createScrollToLatestController({
  threadElement: elements.conversationThread,
  buttonElement: elements.scrollToLatest,
  hasMessages: () => comparativeReading?.isActive()
    ? comparativeReading.hasScrollableMessages()
    : Boolean(conversation?.hasScrollableMessages())
});

const composerClearance = createComposerClearanceController({
  composerElement: elements.selectionQuestionForm.closest(".composer"),
  chatPanelElement: elements.conversationThread.closest(".chat-panel"),
  comparisonPapersElement: elements.comparisonPaperChips
});
composerClearance.start();

conversation = createConversationPanelController({
  threadElement: elements.conversationThread,
  // The notebook has its own place, so it stays in view under the AI chat.
  notebookElement: document.querySelector("#notebookThread"),
  // Jumping from a saved Q&A to its conversation opens the full chat.
  onRevealChat: () => openAi("full"),
  threadArchiveButton: elements.conversationThreadArchive,
  threadWheelElement: elements.conversationThreadWheel,
  scrollToLatest,
  onDiagnostic: addDiagnostic,
  onChange: updateAskReadiness,
  onMessageSaved: showSavedQaButtonFeedback,
  onSaveLimitRejected: announceSavedQaLimitRejection,
  onJumpToComparisonUnit: jumpToComparisonSavedUnit,
  onNavigateCitation: navigateToCitationPaper
});

const selectionPanel = createSelectionPanelController({
  quoteElement: elements.selectionText,
  clearButton: elements.clearSelectionText
});

const promptPresetMenu = createPromptPresetMenuController({
  textarea: elements.selectionQuestion,
  menuElement: elements.promptPresetMenu,
  commandCompletionElement: elements.modelCommandCompletion,
  modelIndicator: elements.currentModelIndicator,
  isComparativeReading: () => comparativeReading?.isActive() || false,
  onError: (error) => console.debug("[PDF AI] Prompt presets unavailable", error)
});

comparativeReading = createComparativeReadingController({
  elements,
  getComposer: () => composer,
  scrollToLatest,
  clearError: () => documentContext?.clearError(),
  showError: (message) => documentContext?.showError(message),
  onChange: updateAskReadiness,
  onDiagnostic: addDiagnostic,
  onNavigateCitation: navigateToCitationPaper,
  onSaveLimitRejected: announceSavedQaLimitRejection
});

paperMentionMenu = createPaperMentionMenuController({
  textarea: elements.selectionQuestion,
  menuElement: elements.promptPresetMenu,
  isEnabled: () => comparativeReading.isActive() && comparativeReading.canAddPapers(),
  getSelectedDocumentKeys: () => comparativeReading.getSelectedDocumentKeys(),
  onSelectPaper: (documentKey) => comparativeReading.addPaper(documentKey),
  onSelectPapers: (documentKeys) => comparativeReading.addPapers(documentKeys),
  onError: (error) => documentContext?.showError(error.message || String(error))
});

const documentContext = createSidePanelDocumentContext({
  elements,
  conversation,
  selectionPanel,
  onDocumentChange: async (document, options = {}) => {
    const nextDocumentKey = String(document?.documentKey || "").trim();
    currentDocumentContextKind = getDocumentContextKind(document);
    if (!options.preserveConversationView && currentDocumentContextKind !== "direct-pdf") {
      directPdfChatOverrideDocumentKey = "";
    } else if (
      currentDocumentContextKind === "direct-pdf" &&
      directPdfChatOverrideDocumentKey &&
      directPdfChatOverrideDocumentKey !== nextDocumentKey
    ) {
      directPdfChatOverrideDocumentKey = "";
    }
    if (!options.preserveConversationView && !nextDocumentKey) {
      lastAutoOpenedSavedContextId = "";
    }
    composer?.hideMenus();
    comparativeReading.hide();
    await paperActions?.render(document);
    // The notebook shows when the workspace is on its notebook side.
    await syncNotebookView();
    await mindMap.setDocument(nextDocumentKey
      ? { documentKey: nextDocumentKey, title: document?.title || "", inLibrary: true }
      : null);
    syncSavedQuestionAnswerMode();
    // A newly added paper may repeat one already in the library.
    void duplicatePaperNotice.check(nextDocumentKey);
    // The tab bar follows: this paper's tab comes to the front, or opens.
    if (nextDocumentKey) {
      paperTabs.open({ documentKey: nextDocumentKey, title: document?.title || "", url: document?.url || "" });
    } else {
      paperTabs.setActive("");
    }
  },
  onComparativeReadingContext: async (context) => {
    await showComparativeReadingContext(context);
  },
  onAskReadinessChange: updateAskReadiness,
  onAgentConnectionError: () => agentOfflineHint.reportConnectionError(),
  onDiagnostic: addDiagnostic
});

// ---- Tabs: several papers open in the panel ----
const paperTabs = createPaperTabsController({
  container: document.querySelector("#paperTabs"),
  onSelect: (tab) => showPaperTab(tab),
  onOpenInMainView: (tab) => void openPaperTabInMainView(tab),
  onClose: ({ wasActive, next }) => {
    if (!wasActive) return;
    if (next) {
      void showPaperTab(next);
    } else {
      void documentContext.showEmptyPanel().catch((error) => {
        addDiagnostic(`Could not clear the panel: ${error.message || String(error)}`);
      });
    }
  }
});

async function showPaperTab(tab) {
  try {
    const shown = await documentContext.showLibraryPaper(tab.documentKey);
    if (!shown) {
      // The paper left the library: its tab goes too.
      paperTabs.remove(tab.documentKey);
      documentContext.followMainView();
    }
  } catch (error) {
    documentContext.showError(`Could not open this paper.\n${error.message || String(error)}`);
  }
}

// Double click: the main view goes to the paper (its open tab, or a new one).
async function openPaperTabInMainView(tab) {
  try {
    let url = tab.url;
    if (!url) {
      const stored = await getStoredDocumentByDocumentKey(tab.documentKey).catch(() => null);
      url = stored?.url || "";
    }
    await openPaperUrlInExistingTab(url);
  } catch (error) {
    documentContext.showError(`Could not open this paper.\n${error.message || String(error)}`);
  }
}

// The short line on a tab: its paper is open in a browser tab.
let openPapersTimer = null;
function scheduleOpenPapersRefresh() {
  clearTimeout(openPapersTimer);
  openPapersTimer = setTimeout(async () => {
    paperTabs.setOpenInBrowser(await getOpenPaperDocumentKeys());
  }, 200);
}
chrome.tabs.onCreated?.addListener(scheduleOpenPapersRefresh);
chrome.tabs.onRemoved?.addListener(scheduleOpenPapersRefresh);
chrome.tabs.onActivated?.addListener(scheduleOpenPapersRefresh);
chrome.tabs.onUpdated?.addListener((tabId, changeInfo) => {
  if (changeInfo.url || changeInfo.status === "complete") scheduleOpenPapersRefresh();
});
scheduleOpenPapersRefresh();

elements.documentTitle.addEventListener("input", () => {
  const documentKey = documentContext.getCurrentDocument()?.documentKey;
  if (documentKey) paperTabs.updateTitle(documentKey, elements.documentTitle.value);
});

const agentOfflineHint = createAgentOfflineComposerHint({
  promptField: elements.copyAgentConnectionCommand.closest(".prompt-field"),
  textarea: elements.selectionQuestion,
  button: elements.copyAgentConnectionCommand,
  onDiagnostic: addDiagnostic
});

paperActions = createPaperActionsController({
  starElement: elements.documentStar,
  labelElement: elements.documentLabel,
  getCurrentDocument: documentContext.getCurrentDocument,
  onDiagnostic: addDiagnostic,
  onError: documentContext.showError
});

const askFlow = createAskFlowController({
  conversation,
  selectionPanel,
  getComposer: () => composer,
  getCurrentDocument: documentContext.getCurrentDocument,
  clearError: documentContext.clearError,
  showError: documentContext.showError,
  updateAskReadiness
});

composer = createComposerController({
  form: elements.selectionQuestionForm,
  textarea: elements.selectionQuestion,
  newThreadHintElement: elements.newThreadPromptHint,
  promptPresetMenu,
  paperMentionMenu,
  promptPresetMenuElement: elements.promptPresetMenu,
  usePaperMentionMenu: () => comparativeReading.isActive(),
  canSubmit: () => comparativeReading.isActive() ? comparativeReading.canAsk() : selectionPanel.canAsk(),
  onSubmit: (event) => {
    if (comparativeReading.isActive()) {
      comparativeReading.ask(event);
      return;
    }

    askFlow.askAiAboutSelection(event);
  },
  onNewThread: () => comparativeReading.isActive()
    ? comparativeReading.startNewSession()
    : askFlow.startNewThreadFromComposer()
});

document.addEventListener("keydown", async (event) => {
  const isPlainEnter = event.key === "Enter" &&
    !event.shiftKey &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.isComposing;
  const focusedElement = document.activeElement;
  const focusIsEditable = focusedElement instanceof Element && Boolean(
    focusedElement.closest("textarea, input, select, [contenteditable='true'], [contenteditable='plaintext-only']")
  );
  const focusIsInModal = focusedElement instanceof Element && Boolean(
    focusedElement.closest("[role='dialog'], [aria-modal='true']")
  );
  const focusIsInKeyboardScope = focusedElement instanceof Element && Boolean(
    focusedElement.closest("[data-keyboard-scope]")
  );
  const targetIsInKeyboardScope = event.target instanceof Element && Boolean(
    event.target.closest("[data-keyboard-scope]")
  );
  const composerIsVisible = elements.selectionQuestion.offsetParent !== null;

  if (
    event.defaultPrevented ||
    !isPlainEnter ||
    focusIsEditable ||
    focusIsInModal ||
    focusIsInKeyboardScope ||
    targetIsInKeyboardScope ||
    elements.selectionQuestion.disabled
  ) {
    return;
  }

  event.preventDefault();
  event.stopImmediatePropagation();
  // Enter on the workspace brings up the chat, ready to type.
  if (workspaceActive && aiState === "closed") {
    openAi("mini");
    return;
  }
  if (!composerIsVisible) {
    return;
  }
  elements.selectionQuestion.focus({ preventScroll: true });
}, true);

elements.openDashboard.addEventListener("click", handleHeaderToasterClick);
elements.headerMoreButton.addEventListener("click", (event) => {
  event.stopPropagation();
  setHeaderMoreMenuOpen(elements.headerMoreMenu.hidden);
});
elements.headerMoreMenu.addEventListener("click", (event) => {
  if (event.target.closest("button")) {
    setHeaderMoreMenuOpen(false);
  }
});
document.addEventListener("pointerdown", (event) => {
  if (!event.target.closest(".header-more-control")) {
    setHeaderMoreMenuOpen(false);
  }
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !elements.headerMoreMenu.hidden) {
    setHeaderMoreMenuOpen(false);
    elements.headerMoreButton.focus({ preventScroll: true });
  }
});
elements.idleOpenDashboard.addEventListener("click", activateIdleToaster);
elements.idleOpenDashboard.addEventListener("keydown", async (event) => {
  if (event.key !== "Enter" && event.key !== " ") {
    return;
  }
  event.preventDefault();
  await activateIdleToaster();
});
elements.manualParseTrigger.addEventListener("click", activateIdleToaster);
elements.manualParseTrigger.addEventListener("keydown", async (event) => {
  if (event.key !== "Enter" && event.key !== " ") {
    return;
  }
  event.preventDefault();
  await activateIdleToaster();
});
void hydrateBreadTextElement(elements.idleOpenDashboard);
const savedQaToggleDrag = createFloatingButtonPositionController({
  button: elements.savedQaControls,
  storageKey: SAVED_QA_TOGGLE_TOP_KEY
});
// The handle on the right edge flips the workspace between mind map and notebook.
elements.savedQaToggle.addEventListener("click", async () => {
  if (savedQaToggleDrag.consumeSuppressedClick()) {
    return;
  }
  if (workspaceActive) {
    await setWorkspaceView(workspaceView === "map" ? "note" : "map");
    return;
  }
  await toggleSavedQuestionAnswerView();
});

// Notebook (saved Q&A and notes) and AI (chat) are the two faces of the
// conversation view; the tabs and the floating button both flip it here.
async function toggleSavedQuestionAnswerView() {
  await conversation.toggleSavedQuestionAnswerView();
  const toggledDocumentKey = String(documentContext.getCurrentDocument()?.documentKey || "").trim();
  if (conversation.isSavedQuestionAnswerViewActive()) {
    savedQaDocumentKey = toggledDocumentKey;
    directPdfChatOverrideDocumentKey = "";
  } else {
    savedQaDocumentKey = "";
    if (currentDocumentContextKind === "direct-pdf") {
      directPdfChatOverrideDocumentKey = toggledDocumentKey;
    }
  }
  syncSavedQuestionAnswerMode();
}

// ---- A paper's workspace ----
// The side panel shows a paper's mind map or its notebook (switched by the
// handle on the right edge). The AI chat opens over either from the bot in
// the bottom right corner: first as a small panel, then, enlarged, in place of
// the workspace with a back button.
const WORKSPACE_VIEW_KEY = "sidePanelWorkspaceViewV1";
const workspaceElement = document.querySelector("#workspace");
const mindMapElement = document.querySelector("#mindMapPanel");
const notebookPane = document.querySelector("#notebookPane");
const notebookThread = document.querySelector("#notebookThread");
const aiBot = document.querySelector("#aiBot");
const aiPanelBar = document.querySelector("#aiPanelBar");
let workspaceView = readStoredWorkspaceView();
// "closed", "mini" (the small panel) or "full" (in place of the workspace).
let aiState = "closed";
let workspaceActive = false;
const mindMap = createMindMapPanel({
  root: mindMapElement,
  // Selected cards + Return: their texts become quotes for the AI chat.
  onAskAboutCards: (items) => {
    selectionPanel.addQuotes(items);
    openAi(aiState === "full" ? "full" : "mini");
  },
  onRequestShow: () => {
    if (workspaceActive && workspaceView !== "map") void setWorkspaceView("map");
  },
  onError: (error) => documentContext?.showError(error.message || String(error))
});

function readStoredWorkspaceView() {
  try {
    return localStorage.getItem(WORKSPACE_VIEW_KEY) === "note" ? "note" : "map";
  } catch {
    return "map";
  }
}

function isWorkspaceAvailable() {
  return Boolean(documentContext?.getCurrentDocument()) && !comparativeReading?.isActive();
}

async function setWorkspaceView(view) {
  workspaceView = view === "note" ? "note" : "map";
  try {
    localStorage.setItem(WORKSPACE_VIEW_KEY, workspaceView);
  } catch {
    // Remembering the side is a convenience.
  }
  await syncNotebookView();
  syncSavedQuestionAnswerMode();
}

// The notebook is rendered only while it is the side in view.
async function syncNotebookView() {
  const wantNotebook = isWorkspaceAvailable() && workspaceView === "note";
  // The note panel lists the paper's properties, so the header's compact
  // label and star step aside while it shows.
  document.body.classList.toggle("note-properties-visible", wantNotebook);
  if (conversation.isSavedQuestionAnswerViewActive() !== wantNotebook) {
    await conversation.setSavedQuestionAnswerViewActive(wantNotebook);
  }
}

function openAi(nextState) {
  aiState = nextState;
  syncSavedQuestionAnswerMode();
  if (aiState !== "closed") {
    window.requestAnimationFrame(() => {
      scrollToLatest.update();
      elements.selectionQuestion.focus({ preventScroll: true });
    });
  }
}

// The small chat's top edge can be dragged up or down; the height is kept.
const AI_MINI_HEIGHT_KEY = "paperToasterAiMiniHeight";
const chatPanel = document.querySelector(".chat-panel");
const aiMiniResize = document.createElement("div");
aiMiniResize.className = "ai-mini-resize";
aiMiniResize.setAttribute("aria-hidden", "true");
chatPanel?.prepend(aiMiniResize);
function applyAiMiniHeight(height) {
  if (height > 0) document.body.style.setProperty("--ai-mini-height", `${Math.round(height)}px`);
  else document.body.style.removeProperty("--ai-mini-height");
}
try {
  applyAiMiniHeight(Number(localStorage.getItem(AI_MINI_HEIGHT_KEY)) || 0);
} catch {
  // Remembering the height is a convenience.
}
aiMiniResize.addEventListener("pointerdown", (event) => {
  if (!chatPanel || event.button !== 0) return;
  event.preventDefault();
  const startY = event.clientY;
  const startHeight = chatPanel.getBoundingClientRect().height;
  let height = startHeight;
  aiMiniResize.setPointerCapture?.(event.pointerId);
  document.body.classList.add("ai-mini-resizing");
  const move = (moveEvent) => {
    height = Math.max(220, Math.min(window.innerHeight - 24, startHeight + startY - moveEvent.clientY));
    applyAiMiniHeight(height);
  };
  const up = () => {
    aiMiniResize.removeEventListener("pointermove", move);
    aiMiniResize.removeEventListener("pointerup", up);
    aiMiniResize.removeEventListener("pointercancel", up);
    document.body.classList.remove("ai-mini-resizing");
    try {
      localStorage.setItem(AI_MINI_HEIGHT_KEY, String(Math.round(height)));
    } catch {
      // Remembering the height is a convenience.
    }
  };
  aiMiniResize.addEventListener("pointermove", move);
  aiMiniResize.addEventListener("pointerup", up);
  aiMiniResize.addEventListener("pointercancel", up);
});

aiBot.addEventListener("click", () => openAi("mini"));
document.querySelector("#aiExpand").addEventListener("click", () => openAi("full"));
document.querySelector("#aiClose").addEventListener("click", () => openAi("closed"));
document.querySelector("#aiBack").addEventListener("click", () => openAi("closed"));

function syncWorkspace({ hasDocument, isComparative }) {
  workspaceActive = hasDocument && !isComparative;
  if (!workspaceActive) aiState = "closed";
  const classes = document.body.classList;
  classes.toggle("paper-workspace", workspaceActive);
  classes.toggle("ai-mini", workspaceActive && aiState === "mini");
  classes.toggle("ai-full", workspaceActive && aiState === "full");
  workspaceElement.hidden = !workspaceActive;
  const showMap = workspaceActive && workspaceView === "map";
  mindMapElement.hidden = !showMap;
  notebookPane.hidden = !workspaceActive || workspaceView !== "note";
  mindMap.setVisible(showMap && aiState !== "full");
  aiBot.hidden = !workspaceActive || aiState !== "closed";
  aiPanelBar.hidden = !workspaceActive || aiState === "closed";
  aiPanelBar.dataset.state = aiState;
}

elements.savedQaCollapseToggle.addEventListener("click", () => {
  if (savedQaToggleDrag.consumeSuppressedClick()) {
    return;
  }

  if (comparativeReading.isActive()) {
    const shouldCollapse = !comparativeReading.areAllAssistantResponsesCollapsed();
    comparativeReading.setAllAssistantResponsesCollapsed(shouldCollapse);
  } else if (workspaceActive && workspaceView === "note" && aiState !== "full") {
    const shouldCollapse = !areSavedQuestionAnswerUnitsCollapsed(notebookThread);
    setSavedQuestionAnswerUnitsCollapsed(notebookThread, shouldCollapse);
  } else {
    const shouldCollapse = !conversation.areAllAssistantResponsesCollapsed();
    conversation.setAllAssistantResponsesCollapsed(shouldCollapse);
  }
  syncSavedQuestionAnswerMode();
});
elements.conversationThread.addEventListener("saved-qa-unit-collapse-change", syncSavedQuestionAnswerMode);
notebookThread.addEventListener("saved-qa-unit-collapse-change", syncSavedQuestionAnswerMode);

// Popped out into its own window: the docked panels step aside for it.
const isPoppedOut = isPoppedOutSidePanel();
document.documentElement.classList.toggle("is-popped-out", isPoppedOut);
chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === MessageType.SIDE_PANEL_POPPED_OUT && !isPoppedOut) {
    window.close();
  }
});

chrome.runtime.onMessage.addListener((message) => {
  void mindMap.handleMessage(message);
  if (message?.type === "GOOGLE_SYNC_APPLIED") {
    paperMentionMenu.invalidate();
    scheduleSyncedViewRefresh();
    return;
  }
  if (message?.type === MessageType.PDF_SELECTION_CHANGED) {
    void handlePdfSelectionChanged();
    // "Ask AI" in the Reader brings up the chat with the quote.
    if (message.openPanel && workspaceActive && aiState === "closed") openAi("mini");
  }

  if (message?.type === MessageType.LIBRARY_PAPER_CONTEXT_CHANGED) {
    if (comparativeReading.shouldIgnoreContextRefresh(message.context)) {
      return;
    }
    documentContext.handleLibraryContextChanged();
  }

  if (message?.type === MessageType.LIBRARY_PAPER_ACTIVITY_CHANGED) {
    paperMentionMenu.invalidate();
  }

  if (
    message?.type === MessageType.LIBRARY_PAPER_ACTIVITY_CHANGED &&
    message.documentKey &&
    message.documentKey === documentContext.getCurrentDocument()?.documentKey
  ) {
    paperActions.refresh();
    refreshPaperPropertiesPanels(message.documentKey);
    conversation.refreshPaperShortNote().catch((error) => {
      addDiagnostic(`Could not refresh paper short note: ${error.message || String(error)}`);
    });
  }
});

let syncedViewRefreshTimer = null;
function scheduleSyncedViewRefresh() {
  clearTimeout(syncedViewRefreshTimer);
  syncedViewRefreshTimer = setTimeout(async () => {
    const editing = document.activeElement?.closest("input, textarea, [contenteditable='true']");
    if (editing && (elements.conversationThread.contains(editing) || editing === elements.documentTitle)) {
      scheduleSyncedViewRefresh();
      return;
    }
    try {
      const refreshed = comparativeReading.isActive()
        ? await comparativeReading.refreshFromSync()
        : await conversation.refreshFromSync();
      if (refreshed && !comparativeReading.isActive()) await documentContext.refreshFromSync();
      await paperActions.refresh();
      if (!refreshed) scheduleSyncedViewRefresh();
    } catch (error) {
      addDiagnostic(`Could not refresh synced reading: ${error.message}`);
    }
  }, 1000);
}

async function handlePdfSelectionChanged() {
  await documentContext.refreshSelection();
}

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local") {
    return;
  }

  if (changes[PROMPT_PRESETS_KEY] || changes[COMPARATIVE_PROMPT_PRESETS_KEY]) {
    promptPresetMenu.load();
  }

  if (changes[COMPARISON_SETTINGS_KEY]) {
    const settings = normalizeComparisonSettings(changes[COMPARISON_SETTINGS_KEY].newValue);
    comparativeReading.setPaperLimit(settings.paperLimit);
  }

  if (changes[SAVED_QA_SETTINGS_KEY]) {
    const settings = normalizeSavedQaSettings(changes[SAVED_QA_SETTINGS_KEY].newValue);
    conversation.setSavedQaPerPaperLimit(settings.perPaperLimit);
    comparativeReading.setSavedQaPerPaperLimit(settings.perPaperLimit);
  }

});

promptPresetMenu.load();
savedQaToggleDrag.load();
void loadSavedQaSettings();
documentContext.start();
agentOfflineHint.start();

function updateAskReadiness() {
  syncSavedQuestionAnswerMode();

  if (comparativeReading?.isActive()) {
    selectionPanel.updateReadiness({
      hasDocument: false
    });
    return;
  }

  selectionPanel.updateReadiness({
    hasDocument: Boolean(documentContext.getCurrentDocument())
  });
}

function syncSavedQuestionAnswerMode() {
  const hasDocument = Boolean(documentContext.getCurrentDocument());
  const isComparative = Boolean(comparativeReading?.isActive());
  syncWorkspace({ hasDocument, isComparative });
  const notebookShown = workspaceActive && workspaceView === "note" && aiState !== "full";
  const chatShown = workspaceActive && aiState !== "closed";

  // The workspace replaces the old full-panel notebook mode.
  document.body.classList.remove("saved-qa-mode");
  elements.savedQaControls.hidden = !isComparative && !workspaceActive;
  // The edge handle shows the side it switches to.
  elements.savedQaToggle.hidden = !workspaceActive || aiState === "full";
  elements.savedQaToggle.classList.remove("active");
  elements.savedQaToggle.dataset.target = workspaceView === "map" ? "note" : "map";
  const toggleLabel = workspaceView === "map" ? "Notebook" : "Mind map";
  elements.savedQaToggle.removeAttribute("title");
  elements.savedQaToggle.setAttribute("aria-label", toggleLabel);
  elements.conversationThreadArchive.hidden = !(chatShown && conversation.hasMultipleSinglePaperThreads());
  const allCollapsed = isComparative
    ? comparativeReading.areAllAssistantResponsesCollapsed()
    : notebookShown
      ? areSavedQuestionAnswerUnitsCollapsed(notebookThread)
      : aiState === "full" && conversation.areAllAssistantResponsesCollapsed();
  elements.savedQaCollapseToggle.hidden = !isComparative && !notebookShown && aiState !== "full";
  elements.savedQaCollapseToggle.classList.toggle("collapsed", allCollapsed);
  const collapseToggleLabel = allCollapsed
    ? (notebookShown ? "Expand notes" : "Expand responses")
    : (notebookShown ? "Collapse notes" : "Collapse responses");
  elements.savedQaCollapseToggle.removeAttribute("title");
  elements.savedQaCollapseToggle.setAttribute("aria-label", collapseToggleLabel);
  elements.savedQaCollapseToggle.setAttribute("aria-pressed", String(allCollapsed));
  syncHeaderToasterAction();
}

async function loadSavedQaSettings() {
  try {
    const settings = await getSavedQaSettings();
    conversation.setSavedQaPerPaperLimit(settings.perPaperLimit);
    comparativeReading.setSavedQaPerPaperLimit(settings.perPaperLimit);
  } catch (error) {
    addDiagnostic(`Saved Q&A settings unavailable: ${error.message || String(error)}`);
  }
}

function announceSavedQaLimitRejection(result) {
  const limit = Number(result?.perPaperLimit) || 0;
  elements.sidePanelLiveStatus.textContent = `Saved Q&A limit reached (${limit} per paper).`;
}

function getDocumentContextKind(document) {
  if (!document) return "none";
  return document.sidePanelContextMode === "library-paper" && document.sidePanelContextSource === "dashboard"
    ? "dashboard-paper"
    : "direct-pdf";
}

function showSavedQaButtonFeedback() {
  if (
    elements.savedQaToggle.hidden ||
    conversation?.isSavedQuestionAnswerViewActive() ||
    comparativeReading?.isActive()
  ) {
    return;
  }

  window.clearTimeout(savedQaFeedbackTimer);
  elements.savedQaToggle.classList.remove("save-feedback");
  void elements.savedQaToggle.offsetWidth;
  elements.savedQaToggle.classList.add("save-feedback");
  savedQaFeedbackTimer = window.setTimeout(() => {
    elements.savedQaToggle.classList.remove("save-feedback");
  }, 720);
}

function syncHeaderToasterAction() {
  const opensPaperPanel = comparativeReading?.isActive() && documentContext?.hasPreservedView();
  const label = opensPaperPanel ? "Open this paper's panel" : "Reading Dashboard";
  elements.openDashboard.setAttribute("aria-label", label);
  elements.openDashboard.removeAttribute("title");
}

function setHeaderMoreMenuOpen(open) {
  elements.headerMoreMenu.hidden = !open;
  elements.headerMoreButton.classList.toggle("active", open);
  elements.headerMoreButton.setAttribute("aria-expanded", String(open));
}

function openDashboard() {
  openExtensionPageInExistingTab(
    chrome.runtime.getURL("src/dashboard/dashboard.html")
  ).catch((error) => {
    addDiagnostic(`Could not open Reading Dashboard: ${error.message || String(error)}`);
  });
}

async function handleHeaderToasterClick() {
  if (comparativeReading.isActive() && documentContext.hasPreservedView()) {
    comparativeReading.hide();
    documentContext.resumeActiveTabContext();
    syncHeaderToasterAction();
    return;
  }
  openDashboard();
}

async function showComparativeReadingContext(context) {
  composer?.hideMenus();
  lastAutoOpenedSavedContextId = "";
  await closeSavedQuestionAnswerView({ rememberDirectPdf: false });
  syncSavedQuestionAnswerMode();
  paperActions?.render(null);
  await comparativeReading.show(context);
}

async function closeSavedQuestionAnswerView({ rememberDirectPdf = true } = {}) {
  if (rememberDirectPdf && currentDocumentContextKind === "direct-pdf") {
    directPdfChatOverrideDocumentKey = String(documentContext.getCurrentDocument()?.documentKey || "").trim();
  }
  await conversation.setSavedQuestionAnswerViewActive(false);
  savedQaDocumentKey = "";
}

async function jumpToComparisonSavedUnit(unit) {
  const comparisonId = String(unit?.comparisonId || "").trim();
  if (!comparisonId) {
    return;
  }

  await documentContext.preserveViewForActiveTab();
  await showComparativeReadingContext({
    mode: "comparative-reading",
    comparisonId
  });
  comparativeReading.jumpToMessagePair({
    userMessageIndex: unit.userMessageIndex,
    assistantMessageIndex: unit.assistantMessageIndex
  });
}

async function navigateToCitationPaper(paper, source = {}) {
  const comparisonId = String(source?.comparisonId || "").trim();
  const shouldKeepComparison = comparativeReading.isActive() || source?.sourceType === "comparison";
  if (source?.sourceType === "comparison" && comparisonId && !comparativeReading.isActive()) {
    await showComparativeReadingContext({
      mode: "comparative-reading",
      comparisonId
    });
  }

  const resolvedPaper = comparativeReading.isActive()
    ? comparativeReading.resolveCitationPaper(paper)
    : paper;
  const currentDocument = documentContext.getCurrentDocument();
  const url = String(
    resolvedPaper?.canonicalUrl ||
    (String(resolvedPaper?.id || "").toLowerCase() === "p1" ? currentDocument?.url : "") ||
    ""
  ).trim();
  if (!url) {
    throw new Error("No URL is stored for this citation.");
  }

  if (shouldKeepComparison) {
    await documentContext.preserveViewWhileOpening(() => openPaperUrlInExistingTab(url));
    syncHeaderToasterAction();
    return;
  }

  await openPaperUrlInExistingTab(url);
}

async function activateIdleToaster() {
  if (await documentContext.activateIdleToaster()) {
    return;
  }
  openDashboard();
}

function addDiagnostic(message) {
  console.debug("[PDF AI]", message);
}

function createFloatingButtonPositionController({ button, storageKey }) {
  const minTopPercent = 18;
  const maxTopPercent = 82;
  const dragThreshold = 4;
  const suppressedClickMs = 220;
  let drag = null;
  let suppressClickUntil = 0;

  button.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) {
      return;
    }

    drag = {
      pointerId: event.pointerId,
      startY: event.clientY,
      moved: false
    };
    window.addEventListener("pointermove", handlePointerMove, { capture: true });
    window.addEventListener("pointerup", handlePointerEnd, { capture: true });
    window.addEventListener("pointercancel", handlePointerEnd, { capture: true });
  });

  function handlePointerMove(event) {
    if (!drag || event.pointerId !== drag.pointerId) {
      return;
    }

    const delta = Math.abs(event.clientY - drag.startY);
    if (delta > dragThreshold) {
      drag.moved = true;
      button.classList.add("dragging");
    }

    if (!drag.moved) {
      return;
    }

    event.preventDefault();
    const nextTop = clamp((event.clientY / Math.max(window.innerHeight, 1)) * 100, minTopPercent, maxTopPercent);
    button.style.top = `${nextTop}%`;
  }

  function handlePointerEnd(event) {
    if (!drag || event.pointerId !== drag.pointerId) {
      return;
    }

    if (drag.moved) {
      suppressClickUntil = Date.now() + suppressedClickMs;
      persist();
    }
    drag = null;
    button.classList.remove("dragging");
    window.removeEventListener("pointermove", handlePointerMove, { capture: true });
    window.removeEventListener("pointerup", handlePointerEnd, { capture: true });
    window.removeEventListener("pointercancel", handlePointerEnd, { capture: true });
  }

  async function load() {
    try {
      const data = await chrome.storage.local.get(storageKey);
      const savedTop = Number(data?.[storageKey]);
      if (Number.isFinite(savedTop)) {
        button.style.top = `${clamp(savedTop, minTopPercent, maxTopPercent)}%`;
      }
    } catch (error) {
      console.debug("[PDF AI] Could not load floating button position", error);
    }
  }

  async function persist() {
    try {
      const top = parseFloat(button.style.top);
      if (Number.isFinite(top)) {
        await chrome.storage.local.set({
          [storageKey]: clamp(top, minTopPercent, maxTopPercent)
        });
      }
    } catch (error) {
      console.debug("[PDF AI] Could not save floating button position", error);
    }
  }

  function consumeSuppressedClick() {
    if (Date.now() > suppressClickUntil) {
      return false;
    }

    suppressClickUntil = 0;
    return true;
  }

  return {
    load,
    consumeSuppressedClick
  };
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}
