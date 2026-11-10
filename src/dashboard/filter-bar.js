// Notion-style filters for the open view: a Filter button in the toolbar, a row
// of filter chips under it, an editor per chip, and one advanced filter whose
// rules join with "and" or "or" and can be grouped.

import { createPaperPropertyIcon } from "./paper-properties.js";
import { openPopover } from "./dashboard-popover.js";
import {
  CHECKBOX_VALUE_LABELS,
  DATE_RELATIVE_OPTIONS,
  DATE_WITHIN_OPTIONS,
  FILTER_OPERATOR_LABELS,
  FILTER_TYPE,
  MAX_FILTER_DEPTH,
  countFilterRules,
  createFilterCondition,
  createFilterGroup,
  describeFilterCondition,
  getDefaultFilterValue,
  getFilterOperators,
  hasFilters,
  isFilterConditionActive,
  isValuelessOperator
} from "./view-filters.js";

const TEXT_INPUT_DELAY_MS = 250;

function cloneFilters(filters) {
  return JSON.parse(JSON.stringify(filters || { conditions: [], advanced: null }));
}

function findInGroup(group, id) {
  if (!group) return null;
  for (let index = 0; index < group.items.length; index += 1) {
    const item = group.items[index];
    if (item.id === id) return { parent: group, index, item };
    if (item.type === "group") {
      const found = findInGroup(item, id);
      if (found) return found;
    }
  }
  return null;
}

function createIconButton(className, label) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `view-filter-icon-button ${className}`;
  button.title = label;
  button.setAttribute("aria-label", label);
  const icon = document.createElement("span");
  icon.className = "icon-mask";
  icon.setAttribute("aria-hidden", "true");
  button.append(icon);
  return button;
}

function createSelect(options, value, onChange, label) {
  const select = document.createElement("select");
  select.className = "view-filter-select";
  if (label) select.setAttribute("aria-label", label);
  select.append(...options.map((option) => {
    const element = document.createElement("option");
    element.value = option.id;
    element.textContent = option.label;
    element.selected = option.id === value;
    return element;
  }));
  select.addEventListener("change", () => onChange(select.value));
  return select;
}

// `getProperties()` → [{ id, label, type, tristate }]; `getPropertyOptions(id)` →
// the labels a multi-label property can be filtered by.
export function createFilterBar({ bar, button, getFilters, setFilters, getProperties, getPropertyOptions }) {
  let pendingEditId = "";

  const getProperty = (id) => getProperties().find((property) => property.id === id) || null;
  const update = (mutate) => {
    const next = cloneFilters(getFilters());
    mutate(next);
    setFilters(next);
  };

  // Text and number values save shortly after typing stops.
  const debounced = new Map();
  const updateSoon = (key, mutate) => {
    window.clearTimeout(debounced.get(key));
    debounced.set(key, window.setTimeout(() => {
      debounced.delete(key);
      update(mutate);
    }, TEXT_INPUT_DELAY_MS));
  };

  const render = () => {
    const filters = getFilters();
    const active = hasFilters(filters);
    button.classList.toggle("has-filters", active);
    button.title = active ? `Filter · ${countFilterRules(filters)} rule${countFilterRules(filters) === 1 ? "" : "s"}` : "Filter";
    bar.hidden = !active;
    if (!active) {
      bar.replaceChildren();
      return;
    }
    const chips = filters.conditions.map((condition) => createConditionChip(condition));
    if (filters.advanced) chips.push(createAdvancedChip(filters.advanced));
    const add = document.createElement("button");
    add.type = "button";
    add.className = "view-filter-add";
    add.textContent = "+ Filter";
    add.addEventListener("click", () => openAddMenu(add));
    bar.replaceChildren(...chips, add);
    if (pendingEditId) {
      const chip = bar.querySelector(`[data-filter-id="${pendingEditId}"]`);
      pendingEditId = "";
      chip?.click();
    }
  };

  const createConditionChip = (condition) => {
    const property = getProperty(condition.property);
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "view-filter-chip";
    chip.dataset.filterId = condition.id;
    chip.classList.toggle("active", isFilterConditionActive(condition));
    const summary = describeFilterCondition(condition, property?.type);
    const label = document.createElement("span");
    label.className = "view-filter-chip-label";
    label.textContent = summary ? `${property?.label || condition.property}: ${summary}` : property?.label || condition.property;
    chip.title = label.textContent;
    chip.append(createPaperPropertyIcon(condition.property, "view-filter-chip-icon"), label);
    chip.addEventListener("click", () => openConditionEditor(chip, condition.id));
    return chip;
  };

  const createAdvancedChip = (group) => {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "view-filter-chip advanced active";
    chip.dataset.filterId = group.id;
    const count = countFilterRules({ conditions: [], advanced: group });
    const label = document.createElement("span");
    label.className = "view-filter-chip-label";
    label.textContent = `${count} rule${count === 1 ? "" : "s"}`;
    chip.title = "Advanced filter";
    chip.append(label);
    chip.addEventListener("click", () => openAdvancedEditor(chip));
    return chip;
  };

  // Pick a property to filter by; the advanced filter waits at the bottom.
  const openAddMenu = (anchor) => {
    const popover = openPopover({ anchor, className: "view-filter-add-menu", label: "Add filter" });
    const search = document.createElement("input");
    search.type = "text";
    search.className = "paper-property-menu-input";
    search.placeholder = "Filter by…";
    search.setAttribute("aria-label", "Filter by property");
    const list = document.createElement("div");
    list.className = "view-filter-property-list";
    const renderList = () => {
      const query = search.value.trim().toLowerCase();
      const properties = getProperties().filter((property) => property.label.toLowerCase().includes(query));
      list.replaceChildren(...properties.map((property) => {
        const item = document.createElement("button");
        item.type = "button";
        item.className = "click-menu-item";
        const text = document.createElement("span");
        text.textContent = property.label;
        item.append(createPaperPropertyIcon(property.id, "view-filter-chip-icon"), text);
        item.addEventListener("click", () => {
          popover.close();
          const condition = createFilterCondition(property.id, property.type);
          pendingEditId = condition.id;
          update((filters) => filters.conditions.push(condition));
        });
        return item;
      }));
      popover.position();
    };
    search.addEventListener("input", renderList);
    search.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Enter") list.querySelector("button")?.click();
    });
    const advanced = document.createElement("button");
    advanced.type = "button";
    advanced.className = "click-menu-item view-filter-advanced-add";
    advanced.textContent = getFilters()?.advanced ? "Edit advanced filter" : "+ Add advanced filter";
    advanced.addEventListener("click", () => {
      popover.close();
      if (!getFilters()?.advanced) {
        const first = getProperties()[0];
        const group = createFilterGroup(first ? [createFilterCondition(first.id, first.type)] : []);
        pendingEditId = group.id;
        update((filters) => { filters.advanced = group; });
      } else {
        bar.querySelector(".view-filter-chip.advanced")?.click();
      }
    });
    popover.element.replaceChildren(search, list, advanced);
    renderList();
    search.focus();
    return popover;
  };

  // One simple filter: its operator, value and a delete button.
  const openConditionEditor = (chip, conditionId) => {
    const popover = openPopover({ anchor: chip, className: "view-filter-editor", label: "Edit filter" });
    const renderEditor = () => {
      const condition = getFilters()?.conditions.find((item) => item.id === conditionId);
      if (!condition) return popover.close();
      const property = getProperty(condition.property);
      const header = document.createElement("div");
      header.className = "view-filter-editor-header";
      const name = document.createElement("span");
      name.className = "view-filter-editor-property";
      name.textContent = property?.label || condition.property;
      const operator = createOperatorSelect(condition, property, (next) => {
        update((filters) => applyOperator(filters.conditions.find((item) => item.id === conditionId), next, property));
        renderEditor();
      });
      const remove = createIconButton("view-filter-delete", "Delete filter");
      remove.addEventListener("click", () => {
        popover.close();
        update((filters) => { filters.conditions = filters.conditions.filter((item) => item.id !== conditionId); });
      });
      header.append(name, operator, remove);
      const value = createValueEditor(condition, property, (mutateValue, { soon = false } = {}) => {
        const apply = (filters) => {
          const target = filters.conditions.find((item) => item.id === conditionId);
          if (target) target.value = mutateValue(target.value);
        };
        if (soon) updateSoon(conditionId, apply);
        else update(apply);
      });
      popover.element.replaceChildren(header, ...(value ? [value] : []));
      popover.position();
      popover.element.querySelector("input:not([type=checkbox]), select.view-filter-value")?.focus();
    };
    renderEditor();
  };

  // The advanced filter: rules joined by "and" or "or", with nested groups.
  const openAdvancedEditor = (chip) => {
    const popover = openPopover({ anchor: chip, className: "view-filter-editor view-filter-advanced", label: "Advanced filter" });
    const rerender = () => renderAdvanced();
    const mutate = (fn, { keepOpen = true } = {}) => {
      update(fn);
      if (!getFilters()?.advanced) return popover.close();
      if (keepOpen) rerender();
    };

    const renderGroup = (group, depth) => {
      const box = document.createElement("div");
      box.className = "view-filter-group";
      box.dataset.depth = String(depth);
      if (!group.items.length) {
        const empty = document.createElement("p");
        empty.className = "view-filter-empty";
        empty.textContent = "No filter rules";
        box.append(empty);
      }
      group.items.forEach((item, index) => {
        const row = document.createElement("div");
        row.className = "view-filter-rule";
        const prefix = document.createElement("div");
        prefix.className = "view-filter-conjunction";
        if (index === 0) prefix.textContent = "Where";
        else if (index === 1) {
          prefix.append(createSelect([{ id: "and", label: "And" }, { id: "or", label: "Or" }], group.conjunction, (value) => {
            mutate((filters) => {
              const target = group.id === filters.advanced.id ? filters.advanced : findInGroup(filters.advanced, group.id)?.item;
              if (target) target.conjunction = value;
            });
          }, "Join rules with"));
        } else prefix.textContent = group.conjunction === "or" ? "Or" : "And";
        row.append(prefix);
        if (item.type === "group") {
          row.classList.add("has-group");
          row.append(renderGroup(item, depth + 1));
        } else {
          row.append(...renderRuleFields(item));
        }
        const remove = createIconButton("view-filter-delete", item.type === "group" ? "Delete group" : "Delete rule");
        remove.addEventListener("click", () => mutate((filters) => {
          const found = findInGroup(filters.advanced, item.id);
          if (found) found.parent.items.splice(found.index, 1);
          if (!filters.advanced.items.length) filters.advanced = null;
        }));
        row.append(remove);
        box.append(row);
      });
      const actions = document.createElement("div");
      actions.className = "view-filter-group-actions";
      const addRule = document.createElement("button");
      addRule.type = "button";
      addRule.className = "view-filter-add";
      addRule.textContent = "+ Add filter rule";
      addRule.addEventListener("click", () => mutate((filters) => {
        const target = group.id === filters.advanced.id ? filters.advanced : findInGroup(filters.advanced, group.id)?.item;
        const first = getProperties()[0];
        if (target && first) target.items.push(createFilterCondition(first.id, first.type));
      }));
      actions.append(addRule);
      if (depth < MAX_FILTER_DEPTH) {
        const addGroup = document.createElement("button");
        addGroup.type = "button";
        addGroup.className = "view-filter-add";
        addGroup.textContent = "+ Add filter group";
        addGroup.addEventListener("click", () => mutate((filters) => {
          const target = group.id === filters.advanced.id ? filters.advanced : findInGroup(filters.advanced, group.id)?.item;
          const first = getProperties()[0];
          if (target) target.items.push(createFilterGroup(first ? [createFilterCondition(first.id, first.type)] : []));
        }));
        actions.append(addGroup);
      }
      box.append(actions);
      return box;
    };

    const renderRuleFields = (rule) => {
      const property = getProperty(rule.property);
      const propertySelect = createSelect(
        getProperties().map((item) => ({ id: item.id, label: item.label })),
        rule.property,
        (id) => mutate((filters) => {
          const found = findInGroup(filters.advanced, rule.id);
          const next = getProperty(id);
          if (found && next) Object.assign(found.item, createFilterCondition(id, next.type, { id: rule.id }));
        }),
        "Property"
      );
      const operator = createOperatorSelect(rule, property, (next) => mutate((filters) => {
        applyOperator(findInGroup(filters.advanced, rule.id)?.item, next, property);
      }));
      const value = createValueEditor(rule, property, (mutateValue, { soon = false } = {}) => {
        const apply = (filters) => {
          const target = findInGroup(filters.advanced, rule.id)?.item;
          if (target) target.value = mutateValue(target.value);
        };
        if (soon) updateSoon(rule.id, apply);
        else update(apply);
      }, { compact: true });
      return [propertySelect, operator, value || document.createElement("span")];
    };

    const renderAdvanced = () => {
      const advanced = getFilters()?.advanced;
      if (!advanced) return popover.close();
      const footer = document.createElement("div");
      footer.className = "view-filter-advanced-footer";
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "view-filter-add danger";
      remove.textContent = "Delete filter";
      remove.addEventListener("click", () => {
        popover.close();
        update((filters) => { filters.advanced = null; });
      });
      footer.append(remove);
      popover.element.replaceChildren(renderGroup(advanced, 1), footer);
      popover.position();
    };
    renderAdvanced();
  };

  const createOperatorSelect = (condition, property, onChange) => createSelect(
    getFilterOperators(property?.type).map((id) => ({ id, label: FILTER_OPERATOR_LABELS[id] })),
    condition.operator,
    onChange,
    "Condition"
  );

  // Switching operators keeps the value when it still fits.
  const applyOperator = (condition, operator, property) => {
    if (!condition) return;
    const type = property?.type;
    const keep = !isValuelessOperator(operator) && !isValuelessOperator(condition.operator) &&
      !(type === FILTER_TYPE.DATE && (operator === "is_within") !== (condition.operator === "is_within"));
    condition.operator = operator;
    if (!keep) condition.value = getDefaultFilterValue(type, operator);
  };

  // `onValue(mutate, { soon })` saves a new value; text waits for typing to pause.
  const createValueEditor = (condition, property, onValue, { compact = false } = {}) => {
    if (!property || isValuelessOperator(condition.operator)) return null;
    const wrap = document.createElement("div");
    wrap.className = "view-filter-value-wrap";
    wrap.classList.toggle("compact", compact);
    switch (property.type) {
      case FILTER_TYPE.CHECKBOX: {
        const options = ["yes", "no", ...(property.tristate ? ["unset"] : [])]
          .map((id) => ({ id, label: CHECKBOX_VALUE_LABELS[id] }));
        const select = createSelect(options, condition.value, (value) => onValue(() => value), "Value");
        select.classList.add("view-filter-value");
        wrap.append(select);
        return wrap;
      }
      case FILTER_TYPE.DATE: {
        if (condition.operator === "is_within") {
          const select = createSelect(DATE_WITHIN_OPTIONS, condition.value, (value) => onValue(() => value), "Range");
          select.classList.add("view-filter-value");
          wrap.append(select);
          return wrap;
        }
        const exact = /^\d{4}-\d{2}-\d{2}$/.test(String(condition.value || ""));
        const select = createSelect([...DATE_RELATIVE_OPTIONS, { id: "exact", label: "Exact date" }], exact ? "exact" : condition.value, (value) => {
          const today = new Date();
          const iso = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
          onValue(() => (value === "exact" ? iso : value));
          // The exact-date field appears or goes away with the choice.
          dateInput.hidden = value !== "exact";
          if (value === "exact") dateInput.value = iso;
        }, "Date");
        select.classList.add("view-filter-value");
        const dateInput = document.createElement("input");
        dateInput.type = "date";
        dateInput.className = "view-filter-input";
        dateInput.hidden = !exact;
        dateInput.value = exact ? condition.value : "";
        dateInput.addEventListener("change", () => {
          if (dateInput.value) onValue(() => dateInput.value);
        });
        wrap.append(select, dateInput);
        return wrap;
      }
      case FILTER_TYPE.MULTI_SELECT: {
        const selected = new Set((condition.value || []).map((item) => item.toLowerCase()));
        const options = getPropertyOptions(property.id);
        const list = document.createElement("div");
        list.className = "view-filter-options";
        if (!options.length) {
          const empty = document.createElement("p");
          empty.className = "view-filter-empty";
          empty.textContent = "No labels yet";
          list.append(empty);
        }
        list.append(...options.map((option) => {
          const label = document.createElement("label");
          label.className = "view-filter-option";
          const box = document.createElement("input");
          box.type = "checkbox";
          box.checked = selected.has(option.name.toLowerCase());
          box.addEventListener("change", () => {
            onValue((current) => {
              const values = (current || []).filter((item) => item.toLowerCase() !== option.name.toLowerCase());
              return box.checked ? [...values, option.name] : values;
            });
          });
          const pill = document.createElement("span");
          pill.className = ["paper-group-pill", option.toneClass].filter(Boolean).join(" ");
          pill.textContent = option.name;
          label.append(box, pill);
          return label;
        }));
        wrap.append(list);
        return wrap;
      }
      default: {
        const input = document.createElement("input");
        input.type = property.type === FILTER_TYPE.NUMBER ? "number" : "text";
        input.className = "view-filter-input";
        input.placeholder = property.type === FILTER_TYPE.NUMBER ? "Number" : "Type a value…";
        input.value = condition.value ?? "";
        input.setAttribute("aria-label", "Value");
        input.addEventListener("keydown", (event) => event.stopPropagation());
        input.addEventListener("input", () => {
          const value = input.value;
          onValue(() => value, { soon: true });
        });
        wrap.append(input);
        return wrap;
      }
    }
  };

  let addMenu = null;
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    // The Filter button toggles its menu.
    if (addMenu && !addMenu.closed) {
      addMenu.close();
      return;
    }
    addMenu = openAddMenu(button);
  });

  return { render, openAddMenu };
}
