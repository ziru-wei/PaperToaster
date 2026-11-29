import { AI_SETTINGS_KEY, getAiSettings } from "../storage/ai-settings-store.js";
import { buildLocalAgentCommand } from "../shared/local-agent-command.js";

const PROBE_TIMEOUT_MS = 2500;
const FOCUS_PROBE_THROTTLE_MS = 5000;
const RECOVERY_POLL_INTERVAL_MS = 3000;
const RECOVERY_POLL_LIMIT_MS = 2 * 60 * 1000;
const COPY_LABEL = "Copy agent command";

// When the local Agent bridge is not running, the composer shows a copy button
// with the terminal command that starts it, right inside the input box.
export function createAgentOfflineComposerHint({ promptField, textarea, button, onDiagnostic }) {
  const labelElement = button.querySelector(".agent-connection-copy-label");
  let offline = false;
  let lastProbeAt = 0;
  let probeInFlight = null;
  let recoveryTimer = null;
  let recoveryStartedAt = 0;
  let feedbackTimer = null;

  button.addEventListener("pointerdown", (event) => event.preventDefault());
  button.addEventListener("click", copyCommand);
  textarea.addEventListener("focus", () => probe({ throttle: true }));
  window.addEventListener("focus", () => probe({ throttle: true }));
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === "local" && changes[AI_SETTINGS_KEY]) {
      probe();
    }
  });

  function start() {
    probe();
  }

  function setOffline(nextOffline) {
    offline = Boolean(nextOffline);
    button.hidden = !offline;
    promptField.classList.toggle("agent-offline", offline);
    if (offline) {
      startRecoveryPolling();
    } else {
      stopRecoveryPolling();
      resetFeedback();
    }
  }

  // An Agent request failed with a network error: the bridge is not reachable.
  function reportConnectionError() {
    setOffline(true);
  }

  function probe({ throttle = false } = {}) {
    if (throttle && Date.now() - lastProbeAt < FOCUS_PROBE_THROTTLE_MS) {
      return probeInFlight || Promise.resolve(offline);
    }
    if (probeInFlight) {
      return probeInFlight;
    }
    lastProbeAt = Date.now();
    probeInFlight = isAgentReachable()
      .then((reachable) => {
        setOffline(!reachable);
        return !reachable;
      })
      .catch((error) => {
        onDiagnostic?.(`Local agent probe skipped: ${error.message || String(error)}`);
        return offline;
      })
      .finally(() => {
        probeInFlight = null;
      });
    return probeInFlight;
  }

  function startRecoveryPolling() {
    if (recoveryTimer) {
      return;
    }
    recoveryStartedAt = Date.now();
    recoveryTimer = window.setInterval(() => {
      if (Date.now() - recoveryStartedAt > RECOVERY_POLL_LIMIT_MS) {
        stopRecoveryPolling();
        return;
      }
      probe();
    }, RECOVERY_POLL_INTERVAL_MS);
  }

  function stopRecoveryPolling() {
    window.clearInterval(recoveryTimer);
    recoveryTimer = null;
  }

  async function copyCommand(event) {
    event.preventDefault();
    event.stopPropagation();
    try {
      const settings = await getAiSettings();
      await navigator.clipboard.writeText(buildLocalAgentCommand({
        authToken: settings.localAuthToken,
        repoPath: settings.localAgentRepoPath
      }));
      showFeedback("Copied · paste in Terminal", true);
      // Keep watching for the Agent while the person starts it.
      stopRecoveryPolling();
      startRecoveryPolling();
    } catch (error) {
      showFeedback("Copy failed", false);
      onDiagnostic?.(`Could not copy local agent command: ${error.message || String(error)}`);
    }
  }

  function showFeedback(label, copied) {
    window.clearTimeout(feedbackTimer);
    labelElement.textContent = label;
    button.classList.toggle("copied", copied);
    feedbackTimer = window.setTimeout(resetFeedback, 1600);
  }

  function resetFeedback() {
    window.clearTimeout(feedbackTimer);
    feedbackTimer = null;
    labelElement.textContent = COPY_LABEL;
    button.classList.remove("copied");
  }

  return {
    start,
    probe,
    reportConnectionError,
    isOffline: () => offline
  };
}

async function isAgentReachable() {
  const settings = await getAiSettings();
  if (settings.debugMode) {
    return true;
  }
  const url = new URL(String(settings.localEndpoint || "").trim());
  url.pathname = url.pathname.replace(/\/ask\/?$/, "/models");
  url.search = "";
  url.hash = "";
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    // Any HTTP response, even an auth error, means the bridge process is running.
    await fetch(url.href, {
      headers: { "Authorization": `Bearer ${String(settings.localAuthToken || "").trim()}` },
      signal: controller.signal
    });
    return true;
  } catch (error) {
    if (controller.signal.aborted) {
      return false;
    }
    if (error instanceof TypeError) {
      return false;
    }
    throw error;
  } finally {
    window.clearTimeout(timer);
  }
}
