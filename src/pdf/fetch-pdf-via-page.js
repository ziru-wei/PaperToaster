// Some publishers answer 403 to a PDF request that does not come from one of
// their own pages (the Reader is an extension page, so its request looks
// foreign). This fetches the PDF from inside a page of the same site instead:
// a tab of that site the person already has open, or else a background tab
// opened for a moment and closed again.

const HELPER_TAB_LOAD_TIMEOUT_MS = 15000;

// Runs in the site's page. Resolves to { ok, base64 } or { ok: false, error }.
async function fetchPdfInPage(targetUrl) {
  const toBase64 = (buffer) => {
    const bytes = new Uint8Array(buffer);
    let binary = "";
    for (let index = 0; index < bytes.length; index += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
    }
    return btoa(binary);
  };
  let lastError = "no attempt";
  for (const options of [{}, { cache: "force-cache" }]) {
    try {
      const response = await fetch(targetUrl, { credentials: "include", redirect: "follow", ...options });
      if (!response.ok) {
        lastError = `HTTP ${response.status}`;
        continue;
      }
      const buffer = await response.arrayBuffer();
      const head = String.fromCharCode(...new Uint8Array(buffer.slice(0, 5)));
      if (!head.startsWith("%PDF")) {
        lastError = `not a PDF (${response.headers.get("content-type") || "unknown type"})`;
        continue;
      }
      return { ok: true, base64: toBase64(buffer) };
    } catch (error) {
      lastError = error?.message || String(error);
    }
  }
  return { ok: false, error: lastError };
}

function base64ToArrayBuffer(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes.buffer;
}

async function fetchInTab(tabId, url) {
  const [injection] = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func: fetchPdfInPage,
    args: [url]
  });
  const result = injection?.result;
  if (!result?.ok) throw new Error(result?.error || "the page did not answer");
  return base64ToArrayBuffer(result.base64);
}

function waitForTabLoad(tabId) {
  return new Promise((resolve) => {
    const timer = setTimeout(done, HELPER_TAB_LOAD_TIMEOUT_MS);
    function done() {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    }
    function listener(updatedId, changeInfo) {
      if (updatedId === tabId && changeInfo.status === "complete") done();
    }
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.get(tabId).then((tab) => {
      if (tab?.status === "complete") done();
    }).catch(done);
  });
}

export async function fetchPdfBytesViaSitePage(url) {
  const origin = new URL(url).origin;
  const errors = [];
  const openTabs = await chrome.tabs.query({ url: `${origin}/*` }).catch(() => []);
  for (const tab of openTabs.filter((item) => !item.discarded && item.status === "complete").slice(0, 2)) {
    try {
      return await fetchInTab(tab.id, url);
    } catch (error) {
      errors.push(error.message || String(error));
    }
  }
  // No usable tab of this site is open: borrow one in the background.
  let helper = null;
  try {
    helper = await chrome.tabs.create({ url: `${origin}/`, active: false });
    await waitForTabLoad(helper.id);
    return await fetchInTab(helper.id, url);
  } catch (error) {
    errors.push(error.message || String(error));
  } finally {
    if (helper?.id) chrome.tabs.remove(helper.id).catch(() => {});
  }
  throw new Error(`The site refused the request (${[...new Set(errors)].join("; ")}).`);
}
