// The quotes docked above the AI composer: the text selected in the PDF, plus
// any cards sent from the mind map (select several and press Return). Each
// quote is its own small card that scrolls on its own and can be removed.
// They go to the AI together as the question's selected text.

const PDF_QUOTE_ID = "pdf";

export function createSelectionPanelController({
  quoteElement,
  clearButton
}) {
  // [{ id, text }] in the order they arrived; the PDF selection is id "pdf".
  let quotes = [];
  let dismissedSelectionText = "";
  let hasDocument = false;
  let answerBusy = false;
  let readyToAsk = false;

  // Each quote has its own remove button; the old shared one is not used.
  if (clearButton) clearButton.hidden = true;
  quoteElement.classList.add("selection-quote-list");
  quoteElement.removeAttribute("tabindex");
  quoteElement.removeAttribute("aria-expanded");

  function renderQuotes() {
    quoteElement.replaceChildren(...quotes.map((quote) => {
      const card = document.createElement("div");
      card.className = "selection-quote-card";
      card.dataset.quoteId = quote.id;
      const text = document.createElement("div");
      text.className = "selection-quote-card-text";
      text.textContent = quote.text;
      text.tabIndex = 0;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "selection-quote-card-remove";
      remove.setAttribute("aria-label", "Remove this quote");
      remove.title = "Remove";
      remove.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        removeQuote(quote.id);
      });
      card.append(text, remove);
      return card;
    }));
    quoteElement.classList.toggle("empty", !quotes.length);
    quoteElement.classList.toggle("multiple", quotes.length > 1);
    updateReadiness();
  }

  function removeQuote(id) {
    if (id === PDF_QUOTE_ID) {
      dismissedSelectionText = quotes.find((quote) => quote.id === id)?.text || "";
    }
    quotes = quotes.filter((quote) => quote.id !== id);
    renderQuotes();
  }

  // The latest text selected in the PDF (null when there is none).
  function render(selection) {
    const text = String(selection?.text || "").trim();
    const current = quotes.find((quote) => quote.id === PDF_QUOTE_ID);
    if (!text) {
      dismissedSelectionText = "";
      if (current) {
        quotes = quotes.filter((quote) => quote.id !== PDF_QUOTE_ID);
        renderQuotes();
      } else {
        updateReadiness();
      }
      return;
    }
    if (text === dismissedSelectionText || text === current?.text) {
      updateReadiness();
      return;
    }
    dismissedSelectionText = "";
    quotes = [...quotes.filter((quote) => quote.id !== PDF_QUOTE_ID), { id: PDF_QUOTE_ID, text }];
    renderQuotes();
  }

  // Adds quotes (from mind map cards); one already there is not added twice.
  function addQuotes(items) {
    const known = new Set(quotes.map((quote) => quote.id));
    const added = (items || [])
      .map((item) => ({ id: String(item.id || ""), text: String(item.text || "").trim() }))
      .filter((item) => item.id && item.text && !known.has(item.id));
    if (!added.length) return;
    quotes = [...quotes, ...added];
    renderQuotes();
  }

  // All quotes, as the AI receives them: numbered when there are several.
  function getVisibleText() {
    if (quotes.length <= 1) return quotes[0]?.text || "";
    return quotes.map((quote, index) => `[${index + 1}] ${quote.text}`).join("\n\n");
  }

  function clearComposerSelection() {
    quotes = [];
    renderQuotes();
  }

  function dismissComposerSelection() {
    removeQuote(PDF_QUOTE_ID);
  }

  function setAnswerBusy(busy) {
    answerBusy = Boolean(busy);
    updateReadiness();
  }

  function updateReadiness(state = {}) {
    if (Object.hasOwn(state, "hasDocument")) {
      hasDocument = Boolean(state.hasDocument);
    }

    readyToAsk = hasDocument && !answerBusy;
  }

  function canAsk() {
    return readyToAsk;
  }

  renderQuotes();

  return {
    render,
    addQuotes,
    getVisibleText,
    clearComposerSelection,
    dismissComposerSelection,
    setAnswerBusy,
    updateReadiness,
    canAsk
  };
}
