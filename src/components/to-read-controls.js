// The to-read folder line under Google sync (Settings and the Dashboard's
// sync menu): open it in Drive, or grant the permission it needs when the
// account was connected before the folder existed.
import { TO_READ_PUSHED_KEY, TO_READ_STATE_KEY } from "../sync/to-read-export.js";
import { GOOGLE_SYNC_STATE_KEY } from "../sync/google-sync.js";

const row = document.querySelector("#toReadRow");
if (row) initialize();

function initialize() {
  const status = document.querySelector("#toReadStatus");
  const allow = document.querySelector("#toReadAllow");
  const open = document.querySelector("#toReadOpen");

  async function render() {
    const data = await chrome.storage.local.get([TO_READ_STATE_KEY, TO_READ_PUSHED_KEY, GOOGLE_SYNC_STATE_KEY]);
    const sync = data[GOOGLE_SYNC_STATE_KEY] || {};
    const state = data[TO_READ_STATE_KEY] || {};
    row.hidden = !sync.enabled;
    // Until the folder exists, the button asks Google for access and syncs.
    const ready = Boolean(state.folderId) && !state.needsAccess;
    allow.hidden = ready;
    open.hidden = !ready;
    if (state.folderId) open.href = `https://drive.google.com/drive/folders/${encodeURIComponent(state.folderId)}`;
    const total = Object.keys(state.files || {}).length;
    const pushed = Object.keys(data[TO_READ_PUSHED_KEY] || {}).length;
    status.classList.toggle("error", Boolean(state.error));
    status.textContent = state.error || (total && !state.needsAccess ? `${pushed}/${total} pushed` : "");
    status.title = state.error || "";
  }

  allow.addEventListener("click", async () => {
    allow.disabled = true;
    status.classList.remove("error");
    status.textContent = "Setting up…";
    try {
      const response = await chrome.runtime.sendMessage({ type: "GOOGLE_SYNC_ALLOW_TO_READ" });
      if (!response?.ok) throw new Error(response?.error || "Google sync did not respond.");
      await render();
    } catch (error) {
      status.classList.add("error");
      status.textContent = /Unknown Google sync request/.test(error.message)
        ? "Reload Paper Toaster in chrome://extensions, then try again."
        : error.message;
    } finally {
      allow.disabled = false;
    }
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && (changes[TO_READ_STATE_KEY] || changes[TO_READ_PUSHED_KEY] || changes[GOOGLE_SYNC_STATE_KEY])) void render();
  });
  void render();
}
