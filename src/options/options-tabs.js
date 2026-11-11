// Left-rail tabs for the Settings page, plus quiet save indicators: a routine
// "✓ Auto saved" shows for a moment and fades; errors and progress stay.

const TAB_KEY = "paperToasterSettingsTab";
const tabs = [...document.querySelectorAll(".tab[data-tab]")];
const pages = [...document.querySelectorAll(".page[data-page]")];

function selectTab(name) {
  const target = tabs.some((tab) => tab.dataset.tab === name) ? name : tabs[0]?.dataset.tab;
  for (const tab of tabs) {
    const active = tab.dataset.tab === target;
    tab.classList.toggle("active", active);
    tab.setAttribute("aria-selected", String(active));
  }
  for (const page of pages) page.hidden = page.dataset.page !== target;
  try { localStorage.setItem(TAB_KEY, target); } catch {}
}

for (const tab of tabs) tab.addEventListener("click", () => selectTab(tab.dataset.tab));

let initial = "";
try { initial = localStorage.getItem(TAB_KEY) || ""; } catch {}
selectTab(location.hash.slice(1) || initial);

// Routine confirmations set while the page loads are not news.
const loadedAt = Date.now();
for (const indicator of document.querySelectorAll(".save-indicator:not(#toReadStatus)")) {
  let timer = 0;
  new MutationObserver(() => {
    clearTimeout(timer);
    const routine = /^✓/.test(indicator.textContent.trim());
    indicator.classList.toggle("shown", !routine || Date.now() - loadedAt > 1000);
    if (routine) timer = setTimeout(() => indicator.classList.remove("shown"), 1600);
  }).observe(indicator, { childList: true, characterData: true, subtree: true });
}
