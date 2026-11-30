// A paper's short note, edited where it is shown: the same element turns
// editable on click, keeps its font, width and wrapping, and turns back on
// save, so what you type is what the card or cell shows.
//
// Enter saves, Shift+Enter starts a new line (continuing a bullet), Escape
// cancels. A line typed as "- " becomes a bullet; it is stored as "- ".
// Tab indents the line (a nested bullet), Shift+Tab outdents it. Each level
// is stored as two spaces before the "- " and shown as two em spaces.

// One bullet per level, like a document: •, then ◦, then ▪, then • again.
const BULLETS = ["•", "◦", "▪"];
const BULLET_LINE = /(^|\n)([ \u2003]*)- /g;
const SHOWN_BULLET_LINE = /(^|\n)(\u2003*)[•◦▪] /g;
const INDENT = "\u2003\u2003";

const bulletFor = (indent) => `${BULLETS[Math.floor(indent.length / 2) % BULLETS.length]} `;

// Gives each shown bullet the glyph of its level (same length, so a caret
// offset stays put).
function setBulletGlyphs(text) {
  return text.replace(SHOWN_BULLET_LINE, (match, start, indent) => `${start}${indent}${bulletFor(indent)}`);
}

// Stored text → shown text: "- " at a line start shows as a bullet, and
// leading spaces show as wide spaces so nesting reads clearly.
export function formatShortNote(note) {
  return String(note || "")
    .replace(/^ +/gm, (spaces) => "\u2003".repeat(spaces.length))
    .replace(BULLET_LINE, (match, start, indent) => `${start}${indent}${bulletFor(indent)}`);
}

// Shown text → stored text.
export function parseShortNote(text) {
  return String(text || "")
    .replace(/\r\n?/g, "\n")
    .replace(/^[\u2003\t]+/gm, (indent) => indent.replace(/\t/g, "  ").replace(/\u2003/g, " "))
    .replace(/(^|\n)( *)[•◦▪] /g, "$1$2- ")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\n+|\s+$/g, "");
}

// `element` shows the note; clicking it edits in place. `onSave(text)` gets
// the stored form. Returns { startEditing, save, isEditing }.
// `trigger`: "click" starts editing on a click; "none" leaves it to the
// caller (the map edits on double-click).
export function attachShortNoteEditor(element, { value = "", placeholder = "Short note", maxLength = 500, trigger = "click", onSave, onEditingChange } = {}) {
  let current = String(value || "");
  let editing = false;

  const render = () => {
    element.textContent = formatShortNote(current);
    element.dataset.placeholder = placeholder;
    element.classList.toggle("empty", !current);
  };

  const save = (text) => {
    const next = parseShortNote(text).slice(0, maxLength);
    if (next === current) return;
    current = next;
    Promise.resolve(onSave?.(next)).catch((error) => {
      console.debug("[Paper Toaster] Could not save the short note", error);
    });
  };

  const finish = (commit) => {
    if (!editing) return;
    editing = false;
    if (commit) save(element.textContent);
    element.removeAttribute("contenteditable");
    element.classList.remove("editing");
    element.removeEventListener("keydown", handleKeydown);
    element.removeEventListener("input", handleInput);
    element.removeEventListener("blur", handleBlur);
    render();
    onEditingChange?.(false);
  };

  const handleKeydown = (event) => {
    event.stopPropagation();
    if (event.isComposing) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      finish(true);
      element.blur();
    } else if (event.key === "Enter") {
      event.preventDefault();
      const { text, caret } = readCaret(element);
      const lineStart = text.lastIndexOf("\n", caret - 1) + 1;
      const line = text.slice(lineStart, caret);
      const bullet = line.match(/^(\u2003*)[•◦▪] /);
      if (bullet && line === bullet[0] && bullet[1]) {
        // Shift+Enter on an empty nested bullet moves it out a level…
        outdentLine(element, text, caret);
      } else if (bullet && line === bullet[0]) {
        // …and on an empty top-level bullet ends the list.
        replaceText(element, text.slice(0, lineStart) + text.slice(caret), lineStart);
      } else {
        // A new line under a bullet is a bullet at the same level.
        insertText(element, bullet ? `\n${bullet[0]}` : "\n");
      }
    } else if (event.key === "Tab") {
      event.preventDefault();
      const { text, caret } = readCaret(element);
      if (event.shiftKey) outdentLine(element, text, caret);
      else {
        const lineStart = text.lastIndexOf("\n", caret - 1) + 1;
        replaceText(element, setBulletGlyphs(text.slice(0, lineStart) + INDENT + text.slice(lineStart)), caret + INDENT.length);
      }
    } else if (event.key === "Escape") {
      event.preventDefault();
      finish(false);
      element.blur();
    }
  };

  // "- " at a line start turns into a bullet as it is typed.
  const handleInput = () => {
    const { text, caret } = readCaret(element);
    if (!/(^|\n)[\u2003]*- /.test(text)) return;
    replaceText(element, setBulletGlyphs(formatShortNote(text)), caret);
  };

  // A re-render that drops the element mid-edit is not a finish.
  const handleBlur = () => {
    if (element.isConnected) finish(true);
  };

  const startEditing = ({ draft = null, caret = null, focus = true } = {}) => {
    if (editing) return;
    editing = true;
    element.setAttribute("contenteditable", "plaintext-only");
    element.spellcheck = false;
    element.classList.add("editing");
    element.classList.remove("empty");
    if (draft !== null) element.textContent = formatShortNote(draft);
    element.addEventListener("keydown", handleKeydown);
    element.addEventListener("input", handleInput);
    element.addEventListener("blur", handleBlur);
    onEditingChange?.(true);
    if (!focus) return;
    element.focus({ preventScroll: true });
    placeCaret(element, caret ?? element.textContent.length);
  };

  element.classList.add("paper-short-note-editable");
  element.addEventListener("click", (event) => {
    if (trigger !== "click" && !editing) return;
    if (event.shiftKey || editing) {
      if (editing) event.stopPropagation();
      return;
    }
    event.stopPropagation();
    startEditing();
  });
  element.addEventListener("dblclick", (event) => {
    if (editing || trigger === "click") event.stopPropagation();
  });
  element.addEventListener("pointerdown", (event) => {
    if (editing) event.stopPropagation();
  });
  render();
  return {
    startEditing,
    save,
    isEditing: () => editing,
    getDraft: () => (editing ? parseShortNote(element.textContent) : null),
    getCaret: () => (editing ? readCaret(element).caret : null),
    // Called before a refresh drops this element mid-edit.
    detach: () => {
      editing = false;
    }
  };
}

// Removes one level of indent from the caret's line.
function outdentLine(element, text, caret) {
  const lineStart = text.lastIndexOf("\n", caret - 1) + 1;
  const indent = text.slice(lineStart).match(/^\u2003{1,2}/)?.[0] || "";
  if (!indent) return;
  replaceText(element, setBulletGlyphs(text.slice(0, lineStart) + text.slice(lineStart + indent.length)), Math.max(lineStart, caret - indent.length));
}

function readCaret(element) {
  const text = element.textContent;
  const selection = window.getSelection();
  if (!selection.rangeCount || !element.contains(selection.focusNode)) return { text, caret: text.length };
  const range = document.createRange();
  range.setStart(element, 0);
  range.setEnd(selection.focusNode, selection.focusOffset);
  return { text, caret: range.toString().length };
}

function placeCaret(element, offset) {
  const selection = window.getSelection();
  const range = document.createRange();
  let remaining = Math.max(0, offset);
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node) {
    if (remaining <= node.length) {
      range.setStart(node, remaining);
      range.collapse(true);
      selection.removeAllRanges();
      selection.addRange(range);
      return;
    }
    remaining -= node.length;
    node = walker.nextNode();
  }
  range.selectNodeContents(element);
  range.collapse(false);
  selection.removeAllRanges();
  selection.addRange(range);
}

function replaceText(element, text, caret) {
  element.textContent = text;
  placeCaret(element, caret);
}

function insertText(element, text) {
  // insertText keeps the browser's undo history; fall back to a manual edit.
  // `element` must be inline (a span): in a block element Chrome inserts a
  // line break as a <br> or a <div>, which the note's text would lose.
  if (document.execCommand?.("insertText", false, text)) return;
  const { text: current, caret } = readCaret(element);
  replaceText(element, current.slice(0, caret) + text + current.slice(caret), caret + text.length);
}
