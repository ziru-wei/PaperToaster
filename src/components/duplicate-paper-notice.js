import { findDuplicateOfLibraryPaper } from "../document/duplicate-paper-check.js";
import { openPaperUrlInExistingTab } from "../browser/open-paper-tab.js";
import { dismissLibraryPaperDuplicate, getLibraryPaperSummary } from "../storage/library-store.js";
import { archiveLibraryRecords } from "../storage/library-lifecycle-store.js";

const MAX_TITLE_CHARS = 90;

// Warns when the open paper repeats one already in the library (same title and
// year). The person picks: open the original, archive this copy, or keep both.
export function createDuplicatePaperNotice({ onArchived, onDiagnostic } = {}) {
  let notice = null;
  let checkId = 0;

  function hide() {
    notice?.remove();
    notice = null;
  }

  // Checks `documentKey` (the paper now shown); a newer call cancels an older one.
  async function check(documentKey) {
    const id = ++checkId;
    hide();
    const key = String(documentKey || "").trim();
    if (!key) return;
    try {
      const duplicate = await findDuplicateOfLibraryPaper(key);
      if (id !== checkId || !duplicate) return;
      show(duplicate);
    } catch (error) {
      onDiagnostic?.(`Duplicate check skipped: ${error.message || String(error)}`);
    }
  }

  function show({ paper, original, year }) {
    hide();
    notice = document.createElement("div");
    notice.className = "update-notice duplicate-paper-notice";
    notice.setAttribute("role", "status");

    const message = document.createElement("span");
    message.className = "update-notice-message";
    const where = original.archivedAt ? "in your Archive" : "in your library";
    message.textContent = `Duplicate paper: "${truncate(original.title)}" (${year}) is already ${where}.`;

    const keep = createButton("Keep both", async () => {
      await dismissLibraryPaperDuplicate(paper.documentKey, original.documentKey);
      hide();
    });
    keep.title = "Stop warning about this pair";

    const archive = createButton("Archive this copy", async () => {
      await archiveLibraryRecords({ documentKeys: [paper.documentKey] });
      message.textContent = "Archived this copy. You can restore it from the dashboard's Archive.";
      archive.remove();
      keep.remove();
      onArchived?.(paper.documentKey);
    });

    const open = createButton("Open original", async () => {
      const summary = await getLibraryPaperSummary(original.documentKey);
      await openPaperUrlInExistingTab(summary?.canonicalUrl || original.canonicalUrl);
    }, "primary");

    const close = createButton("×", hide);
    close.classList.add("duplicate-paper-notice-close");
    close.setAttribute("aria-label", "Hide");
    close.title = "Hide for now";

    const actions = document.createElement("div");
    actions.className = "duplicate-paper-notice-actions";
    actions.append(keep, archive, open);
    notice.append(message, close, actions);
    document.body.append(notice);
  }

  function createButton(label, onClick, variant = "") {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `update-notice-button${variant ? ` ${variant}` : ""}`;
    button.textContent = label;
    button.addEventListener("click", async () => {
      button.disabled = true;
      try {
        await onClick();
      } catch (error) {
        onDiagnostic?.(`Duplicate notice action failed: ${error.message || String(error)}`);
      } finally {
        button.disabled = false;
      }
    });
    return button;
  }

  return { check, hide };
}

function truncate(title) {
  const text = String(title || "").replace(/\s+/g, " ").trim() || "Untitled paper";
  return text.length > MAX_TITLE_CHARS ? `${text.slice(0, MAX_TITLE_CHARS - 1)}…` : text;
}
