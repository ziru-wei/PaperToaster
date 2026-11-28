// The segmented control at the top of the dashboard: pinned views, the open
// view while it is not pinned, and a round button that opens the views menu.
// The menu lists every view; there views open, pin, rename, duplicate,
// delete, reorder by dragging, and new views start from a layout type.

import { PAPER_VIEW_OPTIONS } from "./paper-properties.js";
import { MAX_PINNED_VIEWS, countPinnedViews, getSegmentedViews } from "./saved-views.js";
import { openPopover } from "./dashboard-popover.js";

function createViewIcon(type, className = "") {
  const icon = document.createElement("span");
  icon.className = ["icon-mask", "paper-view-icon", className].filter(Boolean).join(" ");
  icon.dataset.view = type;
  icon.setAttribute("aria-hidden", "true");
  return icon;
}

function createMaskIcon(className) {
  const icon = document.createElement("span");
  icon.className = `icon-mask ${className}`;
  icon.setAttribute("aria-hidden", "true");
  return icon;
}

// `actions`: select(id), create(type) → id, rename(id, name), duplicate(id) → id,
// remove(id), togglePin(id), reorder(id, index), changeType(id, type).
export function renderViewSwitch(container, { views, activeViewId, actions, onOpenMenu }) {
  // Double-clicking a segment renames it in place. Listened for on the
  // container: the first click opens the view and redraws the segments.
  container._viewSwitchActions = actions;
  if (!container._viewSwitchRenameAttached) {
    container._viewSwitchRenameAttached = true;
    container.addEventListener("dblclick", (event) => {
      const button = event.target.closest?.(".paper-view-switch-option[data-view-id]");
      if (!button || button.tagName !== "BUTTON") return;
      event.preventDefault();
      startSegmentRename(container, button.dataset.viewId, container._viewSwitchActions);
    });
  }
  const buttons = getSegmentedViews(views, activeViewId).map((view) => {
    const active = view.id === activeViewId;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "paper-view-switch-option";
    button.classList.toggle("active", active);
    button.classList.toggle("temporary", Boolean(view.temporary));
    button.dataset.viewId = view.id;
    button.setAttribute("role", "tab");
    button.setAttribute("aria-selected", String(active));
    button.title = view.temporary ? `${view.name} (not pinned)` : view.name;
    const label = document.createElement("span");
    label.className = "paper-view-switch-label";
    label.textContent = view.name;
    button.append(createViewIcon(view.type), label);
    button.addEventListener("click", () => actions.select(view.id));
    // Right-click offers the same actions as the view's ⋯ in the menu.
    button.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      openViewActionsMenu({
        anchor: button,
        viewId: view.id,
        getViews: () => views,
        actions,
        onRename: () => startSegmentRename(container, view.id, actions)
      });
    });
    return button;
  });

  const more = document.createElement("button");
  more.type = "button";
  more.className = "paper-view-switch-more";
  more.title = "All views";
  more.setAttribute("aria-label", "All views");
  more.setAttribute("aria-haspopup", "dialog");
  more.append(createMaskIcon("paper-view-switch-more-icon"));
  more.addEventListener("click", (event) => {
    event.stopPropagation();
    onOpenMenu(more);
  });
  container.replaceChildren(...buttons, more);
  return more;
}

// Swaps a segment for a name field; Enter or leaving it saves, Escape cancels.
function startSegmentRename(container, viewId, actions) {
  const button = [...container.querySelectorAll(".paper-view-switch-option")].find((item) => item.dataset.viewId === viewId);
  const label = button?.querySelector(".paper-view-switch-label");
  if (!button || !label || button.tagName !== "BUTTON") return;
  const name = label.textContent;
  const field = document.createElement("span");
  field.className = `${button.className} renaming`;
  field.dataset.viewId = viewId;
  const input = document.createElement("input");
  input.type = "text";
  input.className = "paper-view-switch-rename";
  input.value = name;
  input.maxLength = 40;
  input.size = Math.max(4, Math.min(name.length + 1, 24));
  input.dataset.escapeLocal = "true";
  input.setAttribute("aria-label", "View name");
  input.addEventListener("input", () => {
    input.size = Math.max(4, Math.min(input.value.length + 1, 24));
  });
  const icon = button.querySelector(".paper-view-icon")?.cloneNode(true);
  field.append(...(icon ? [icon] : []), input);
  let finished = false;
  const finish = (commit) => {
    if (finished) return;
    finished = true;
    const value = input.value.trim();
    field.replaceWith(button);
    if (commit && value && value !== name) {
      label.textContent = value;
      actions.rename(viewId, value);
    }
  };
  input.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.isComposing) return;
    if (event.key === "Enter") {
      event.preventDefault();
      finish(true);
    } else if (event.key === "Escape") {
      event.preventDefault();
      finish(false);
    }
  });
  input.addEventListener("blur", () => finish(true));
  button.replaceWith(field);
  input.focus();
  input.select();
}

export function openViewsMenu({ anchor, getViews, getActiveViewId, actions, renameViewId = "" }) {
  const popover = openPopover({ anchor, className: "views-menu", label: "Views", align: "end", toggleSelector: ".paper-view-switch-more" });
  let renamingId = renameViewId;
  let showingNewTypes = false;

  const render = () => {
    if (popover.closed) return;
    const views = getViews();
    const activeViewId = getActiveViewId();
    const pinnedCount = countPinnedViews(views);
    const heading = document.createElement("p");
    heading.className = "click-menu-heading";
    heading.textContent = `Views · ${pinnedCount}/${MAX_PINNED_VIEWS} pinned`;
    const list = document.createElement("div");
    list.className = "views-menu-list";
    list.append(...views.map((view, index) => createRow(view, index, views, activeViewId, pinnedCount)));
    attachRowReordering(list);
    popover.element.replaceChildren(heading, list, createNewViewSection());
    popover.position();
    popover.element.querySelector(".views-menu-rename")?.focus();
    popover.element.querySelector(".views-menu-rename")?.select();
  };

  const createRow = (view, index, views, activeViewId, pinnedCount) => {
    const row = document.createElement("div");
    row.className = "views-menu-row";
    row.classList.toggle("active", view.id === activeViewId);
    row.dataset.viewId = view.id;
    row.dataset.index = String(index);
    row.draggable = renamingId !== view.id;

    const grip = createMaskIcon("views-menu-grip");
    grip.title = "Drag to reorder";

    let name;
    if (renamingId === view.id) {
      name = document.createElement("input");
      name.type = "text";
      name.className = "paper-property-menu-input views-menu-rename";
      name.value = view.name;
      name.maxLength = 40;
      name.dataset.escapeLocal = "true";
      name.setAttribute("aria-label", "View name");
      let finished = false;
      const finish = (commit) => {
        if (finished) return;
        finished = true;
        renamingId = "";
        const value = name.value.trim();
        Promise.resolve(commit && value && value !== view.name ? actions.rename(view.id, value) : null).finally(render);
      };
      name.addEventListener("keydown", (event) => {
        event.stopPropagation();
        if (event.isComposing) return;
        if (event.key === "Enter") {
          event.preventDefault();
          finish(true);
        } else if (event.key === "Escape") {
          event.preventDefault();
          finish(false);
        }
      });
      name.addEventListener("blur", () => finish(true));
    } else {
      name = document.createElement("button");
      name.type = "button";
      name.className = "views-menu-name";
      name.title = view.name;
      const text = document.createElement("span");
      text.textContent = view.name;
      name.append(createViewIcon(view.type), text);
      name.addEventListener("click", () => {
        actions.select(view.id);
        popover.close();
      });
      name.addEventListener("dblclick", () => {
        renamingId = view.id;
        render();
      });
    }

    const pin = document.createElement("button");
    pin.type = "button";
    pin.className = "views-menu-icon-button views-menu-pin";
    pin.classList.toggle("pinned", view.pinned);
    const pinBlocked = !view.pinned && pinnedCount >= MAX_PINNED_VIEWS;
    pin.disabled = pinBlocked;
    pin.title = view.pinned ? "Unpin" : pinBlocked ? `Up to ${MAX_PINNED_VIEWS} pinned views; unpin one first` : "Pin to the top";
    pin.setAttribute("aria-label", pin.title);
    pin.setAttribute("aria-pressed", String(view.pinned));
    pin.append(createMaskIcon("views-menu-pin-icon"));
    pin.addEventListener("click", () => Promise.resolve(actions.togglePin(view.id)).finally(render));

    const more = document.createElement("button");
    more.type = "button";
    more.className = "views-menu-icon-button";
    more.title = "More actions";
    more.setAttribute("aria-label", `More actions for ${view.name}`);
    more.append(createMaskIcon("views-menu-more-icon"));
    more.addEventListener("click", () => {
      openViewActionsMenu({
        anchor: more,
        viewId: view.id,
        getViews,
        actions: {
          ...actions,
          duplicate: (id) => Promise.resolve(actions.duplicate(id)).finally(render),
          remove: (id) => Promise.resolve(actions.remove(id)).finally(render),
          togglePin: (id) => Promise.resolve(actions.togglePin(id)).finally(render)
        },
        onRename: () => {
          renamingId = view.id;
          render();
        }
      });
    });

    row.append(grip, name, pin, more);
    return row;
  };

  const createNewViewSection = () => {
    const section = document.createElement("div");
    section.className = "views-menu-new";
    const add = document.createElement("button");
    add.type = "button";
    add.className = "click-menu-item views-menu-add";
    add.setAttribute("aria-expanded", String(showingNewTypes));
    add.textContent = "+ New view";
    add.addEventListener("click", () => {
      showingNewTypes = !showingNewTypes;
      render();
    });
    section.append(add);
    if (showingNewTypes) {
      const types = document.createElement("div");
      types.className = "views-menu-types";
      types.append(...PAPER_VIEW_OPTIONS.map((option) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "click-menu-item views-menu-type";
        const label = document.createElement("span");
        label.textContent = option.label;
        button.append(createViewIcon(option.id), label);
        button.addEventListener("click", async () => {
          showingNewTypes = false;
          // A new view opens right away with its name ready to type over.
          renamingId = await actions.create(option.id) || "";
          render();
        });
        return button;
      }));
      section.append(types);
    }
    return section;
  };

  const attachRowReordering = (list) => {
    let draggingId = "";
    list.addEventListener("dragstart", (event) => {
      const row = event.target.closest?.(".views-menu-row");
      if (!row) return;
      draggingId = row.dataset.viewId;
      row.classList.add("dragging");
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", draggingId);
    });
    const clearMarks = () => list.querySelectorAll(".drop-before, .drop-after").forEach((row) => row.classList.remove("drop-before", "drop-after"));
    list.addEventListener("dragover", (event) => {
      if (!draggingId) return;
      const row = event.target.closest?.(".views-menu-row");
      event.preventDefault();
      clearMarks();
      if (!row || row.dataset.viewId === draggingId) return;
      const rect = row.getBoundingClientRect();
      row.classList.add(event.clientY < rect.top + rect.height / 2 ? "drop-before" : "drop-after");
    });
    list.addEventListener("dragleave", (event) => {
      if (!list.contains(event.relatedTarget)) clearMarks();
    });
    list.addEventListener("drop", (event) => {
      if (!draggingId) return;
      event.preventDefault();
      const row = list.querySelector(".drop-before, .drop-after");
      const id = draggingId;
      draggingId = "";
      if (!row) return render();
      const views = getViews();
      const from = views.findIndex((view) => view.id === id);
      let to = Number(row.dataset.index) + (row.classList.contains("drop-after") ? 1 : 0);
      if (from < to) to -= 1;
      Promise.resolve(from === to ? null : actions.reorder(id, to)).finally(render);
    });
    list.addEventListener("dragend", () => {
      draggingId = "";
      clearMarks();
      list.querySelectorAll(".dragging").forEach((row) => row.classList.remove("dragging"));
    });
  };

  render();
  return { render, close: () => popover.close(), isOpen: () => !popover.closed };
}

// Rename, duplicate, pin and delete for one view, from its ⋯ or a right-click
// on its segment. Renaming from a segment opens the views menu's rename.
export function openViewActionsMenu({ anchor, viewId, getViews, actions, onRename }) {
  const views = getViews();
  const view = views.find((item) => item.id === viewId);
  if (!view) return null;
  const popover = openPopover({ anchor, className: "views-actions-menu", label: `${view.name} actions` });
  const pinBlocked = !view.pinned && countPinnedViews(views) >= MAX_PINNED_VIEWS;
  const items = [
    { label: "Rename", onSelect: () => (onRename ? onRename() : actions.startRename?.(view.id)) },
    { label: "Duplicate", onSelect: () => actions.duplicate(view.id) },
    {
      label: view.pinned ? "Unpin" : "Pin to the top",
      disabled: pinBlocked,
      title: pinBlocked ? `Up to ${MAX_PINNED_VIEWS} pinned views; unpin one first` : "",
      onSelect: () => actions.togglePin(view.id)
    },
    { label: "Delete", disabled: views.length <= 1, title: views.length <= 1 ? "The last view cannot be deleted" : "", danger: true, onSelect: () => actions.remove(view.id) }
  ];
  const actionButtons = items.map((item) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "click-menu-item";
    button.classList.toggle("danger", Boolean(item.danger));
    button.textContent = item.label;
    button.disabled = Boolean(item.disabled);
    if (item.title) button.title = item.title;
    button.addEventListener("click", () => {
      popover.close();
      item.onSelect();
    });
    return button;
  });
  popover.element.replaceChildren(...(actions.changeType ? [createLayoutSection(view, (type) => {
    popover.close();
    actions.changeType(view.id, type);
  })] : []), ...actionButtons);
  popover.position();
  return popover;
}

// Like Notion's "Layout": the view keeps its name, sort, grouping and filters
// and changes how its papers are laid out.
function createLayoutSection(view, onSelect) {
  const section = document.createElement("div");
  section.className = "sort-menu-section views-layout-section";
  section.setAttribute("role", "group");
  section.setAttribute("aria-label", "Layout");
  const heading = document.createElement("p");
  heading.className = "click-menu-heading";
  heading.textContent = "Layout";
  section.append(heading, ...PAPER_VIEW_OPTIONS.map((option) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "click-menu-item sort-menu-option views-layout-option";
    button.setAttribute("role", "menuitemradio");
    button.setAttribute("aria-checked", String(option.id === view.type));
    const label = document.createElement("span");
    label.textContent = option.label;
    button.append(createViewIcon(option.id), label);
    button.addEventListener("click", () => {
      if (option.id === view.type) return;
      onSelect(option.id);
    });
    return button;
  }));
  return section;
}
