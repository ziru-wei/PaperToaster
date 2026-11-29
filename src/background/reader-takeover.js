// Opens PDFs in Paper Toaster's Reader instead of the browser's viewer, and
// keeps the side panel to the tabs where it has something to show.
//
// Web PDFs are redirected by declarativeNetRequest rules that match on the
// response's Content-Type, so the browser's viewer never loads and the back
// button is not trapped. An embedded PDF (an <iframe>) is redirected the same
// way, in place. Files opened from disk are not seen by those rules, so their
// tabs are pointed at the Reader as they load.

import { MessageType } from "../shared/messages.js";
import { PARSING_SETTINGS_KEY, getParsingSettings } from "../storage/parsing-settings-store.js";
import { READER_PATH, getReaderSourceUrl, getReaderUrl, isReaderUrl } from "../storage/document-key.js";

const PDF_RULE_ID = 9001;
const OCTET_PDF_RULE_ID = 9002;
// One "leave this tab alone" rule per tab that chose the browser's viewer.
const BYPASS_RULE_BASE = 100000;
const BYPASS_KEY = "readerBypassTabs";
const FRAMED_READERS_KEY = "readerFramedTabs";
const DASHBOARD_PATH = "src/dashboard/dashboard.html";
const SIDE_PANEL_PATH = "src/sidepanel/sidepanel.html";

function createTakeoverRules() {
  const substitution = `${chrome.runtime.getURL(READER_PATH)}?src=\\0`;
  const shared = {
    // "object" covers PDFs a page shows with <embed> or <object>.
    resourceTypes: ["main_frame", "sub_frame", "object"],
    requestMethods: ["get"],
    // A download the site asked for stays a download.
    excludedResponseHeaders: [{ header: "content-disposition", values: ["attachment*"] }]
  };
  return [
    {
      id: PDF_RULE_ID,
      priority: 1,
      action: { type: "redirect", redirect: { regexSubstitution: substitution } },
      condition: {
        ...shared,
        regexFilter: "^https?://.*",
        responseHeaders: [{ header: "content-type", values: ["application/pdf*"] }]
      }
    },
    {
      // Some servers send PDFs as a generic binary type; the address has to say ".pdf" then.
      id: OCTET_PDF_RULE_ID,
      priority: 1,
      action: { type: "redirect", redirect: { regexSubstitution: substitution } },
      condition: {
        ...shared,
        regexFilter: "^https?://[^?#]*\\.pdf([?#].*)?$",
        responseHeaders: [{ header: "content-type", values: ["application/octet-stream*", "binary/octet-stream*"] }]
      }
    }
  ];
}

async function isTakeoverEnabled() {
  return (await getParsingSettings()).readerTakeover;
}

async function applyTakeoverRules() {
  const enabled = await isTakeoverEnabled();
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: [PDF_RULE_ID, OCTET_PDF_RULE_ID],
    addRules: enabled ? createTakeoverRules() : []
  }).catch((error) => {
    console.error("Paper Toaster could not set up the Reader takeover", error);
  });
  await applySidePanelToAllTabs();
}

async function readSession(key) {
  const stored = await chrome.storage.session?.get(key).catch(() => ({}));
  return stored?.[key] || {};
}

async function writeSession(key, value) {
  await chrome.storage.session?.set({ [key]: value }).catch(() => {});
}

function escapeRegex(text) {
  return String(text).replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
}

function stripHash(url) {
  return String(url || "").split("#")[0];
}

// ---- "Open in browser": this tab shows the browser's own viewer for one PDF.

async function openInBrowserViewer(tabId, url) {
  if (!tabId || !/^(https?|file):/i.test(url)) return;
  const bypass = await readSession(BYPASS_KEY);
  bypass[tabId] = stripHash(url);
  await writeSession(BYPASS_KEY, bypass);
  const rule = (condition) => ({
    id: BYPASS_RULE_BASE + tabId,
    priority: 10,
    action: { type: "allow" },
    condition: { tabIds: [tabId], resourceTypes: ["main_frame", "sub_frame", "object"], ...condition }
  });
  // Only this one PDF skips the Reader. A tab-wide rule would also let the
  // next PDF opened in this tab fall through to the browser's viewer.
  const exact = { regexFilter: `^${escapeRegex(stripHash(url))}(#.*)?$` };
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [BYPASS_RULE_BASE + tabId],
    addRules: [rule(exact)]
  }).catch(() =>
    // A very long address can be too big for a rule; fall back to the whole tab.
    chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [BYPASS_RULE_BASE + tabId],
      addRules: [rule({})]
    }).catch(() => {})
  );
  await chrome.tabs.update(tabId, { url });
}

async function clearBypass(tabId) {
  const bypass = await readSession(BYPASS_KEY);
  if (!Object.hasOwn(bypass, tabId)) return;
  delete bypass[tabId];
  await writeSession(BYPASS_KEY, bypass);
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [BYPASS_RULE_BASE + tabId] }).catch(() => {});
}

// ---- Side panel: only on the Reader and the dashboard while the takeover is on.

function isDashboardUrl(url) {
  return String(url || "").startsWith(chrome.runtime.getURL(DASHBOARD_PATH));
}

async function isSidePanelTab(tab) {
  if (isDashboardUrl(tab?.url) || isReaderUrl(tab?.url)) return true;
  const framed = await readSession(FRAMED_READERS_KEY);
  return Object.hasOwn(framed, tab?.id);
}

async function applySidePanelToTab(tab) {
  if (!Number.isInteger(tab?.id)) return;
  const enabled = !(await isTakeoverEnabled()) || await isSidePanelTab(tab);
  await chrome.sidePanel.setOptions({ tabId: tab.id, path: SIDE_PANEL_PATH, enabled }).catch(() => {});
}

async function applySidePanelToAllTabs() {
  const tabs = await chrome.tabs.query({}).catch(() => []);
  await Promise.all(tabs.map(applySidePanelToTab));
}

// A Reader shown inside a web page's frame makes that tab a Reader tab too.
async function registerFramedReader(tabId, sourceUrl) {
  const framed = await readSession(FRAMED_READERS_KEY);
  framed[tabId] = sourceUrl;
  await writeSession(FRAMED_READERS_KEY, framed);
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (tab) await applySidePanelToTab(tab);
}

async function clearFramedReader(tabId) {
  const framed = await readSession(FRAMED_READERS_KEY);
  if (!Object.hasOwn(framed, tabId)) return;
  delete framed[tabId];
  await writeSession(FRAMED_READERS_KEY, framed);
}

// The paper a tab's Reader shows, whether the Reader is the tab or sits in a frame.
export async function getReaderSourceForTab(tabId, tabUrl) {
  const direct = getReaderSourceUrl(tabUrl);
  if (direct) return direct;
  const framed = await readSession(FRAMED_READERS_KEY);
  return framed[tabId] || "";
}

export async function handleReaderMessage(message, sender) {
  switch (message?.type) {
    case MessageType.READER_READY:
      if (sender.tab?.id && sender.frameId) {
        await registerFramedReader(sender.tab.id, message.sourceUrl);
      }
      return { ok: true, tabId: sender.tab?.id || null };
    case MessageType.READER_OPEN_NATIVE:
      await openInBrowserViewer(sender.tab?.id, message.url);
      return { ok: true };
    case MessageType.GET_READER_TAB:
      return { ok: true, sourceUrl: await getReaderSourceForTab(message.tabId, message.tabUrl) };
    // Broadcasts between the Reader and the side panel; nothing to do here.
    case MessageType.READER_NOTES_CHANGED:
    case MessageType.READER_JUMP_TO_ANNOTATION:
    case MessageType.READER_ANNOTATION_FOCUSED:
      return { ok: true };
    default:
      return null;
  }
}

// The Options page used to show "Open PDFs in the Reader" as off whatever it
// was, and saving any other setting there stored that "off". Switch it back
// on once, so a takeover turned off by that mistake comes back.
const TAKEOVER_RESET_KEY = "readerTakeoverResetV1";

async function resetMistakenTakeoverOff() {
  const stored = await chrome.storage.local.get([TAKEOVER_RESET_KEY, PARSING_SETTINGS_KEY]);
  if (stored[TAKEOVER_RESET_KEY]) return;
  const settings = stored[PARSING_SETTINGS_KEY];
  await chrome.storage.local.set({
    [TAKEOVER_RESET_KEY]: true,
    ...(settings && settings.readerTakeover === false
      ? { [PARSING_SETTINGS_KEY]: { ...settings, readerTakeover: true } }
      : {})
  });
}

export function registerReaderTakeover() {
  chrome.runtime.onInstalled.addListener(async () => {
    await resetMistakenTakeoverOff().catch(() => {});
    await applyTakeoverRules();
  });
  chrome.runtime.onStartup.addListener(() => applyTakeoverRules());

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && Object.hasOwn(changes, PARSING_SETTINGS_KEY)) applyTakeoverRules();
  });

  chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
    if (!changeInfo.url && changeInfo.status !== "loading") return;
    const url = changeInfo.url || tab.url || "";
    if (changeInfo.url) {
      const bypass = await readSession(BYPASS_KEY);
      if (Object.hasOwn(bypass, tabId) && bypass[tabId] !== stripHash(url)) await clearBypass(tabId);
      // A new page in the tab replaces whatever Reader frame the last one held.
      await clearFramedReader(tabId);
    }
    if (/^file:\/\/.*\.pdf([?#].*)?$/i.test(url) && await isTakeoverEnabled()) {
      const bypass = await readSession(BYPASS_KEY);
      if (bypass[tabId] !== stripHash(url)) {
        await chrome.tabs.update(tabId, { url: getReaderUrl(url) }).catch(() => {});
        return;
      }
    }
    await applySidePanelToTab({ ...tab, id: tabId, url });
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    clearBypass(tabId);
    clearFramedReader(tabId);
  });
}
