// Notion-style filters for a saved view.
//
// A view keeps `filters: { conditions, advanced }`:
//   - `conditions` are the simple filters, one chip each, all of which must match;
//   - `advanced` is at most one advanced filter: a group of rules joined by
//     "and" or "or", which may hold nested groups (up to MAX_FILTER_DEPTH levels).
// A rule still missing its value is ignored, the way Notion ignores a filter
// that is not filled in yet.

export const FILTER_TYPE = {
  TEXT: "text",
  NUMBER: "number",
  DATE: "date",
  CHECKBOX: "checkbox",
  MULTI_SELECT: "multi_select",
  FILES: "files"
};

// Groups nest like Notion's advanced filter: a group, a group inside it, and
// one more level inside that.
export const MAX_FILTER_DEPTH = 3;

export const FILTER_OPERATORS = {
  [FILTER_TYPE.TEXT]: ["is", "is_not", "contains", "does_not_contain", "starts_with", "ends_with", "is_empty", "is_not_empty"],
  [FILTER_TYPE.NUMBER]: ["equals", "not_equals", "greater_than", "less_than", "greater_than_or_equal", "less_than_or_equal", "is_empty", "is_not_empty"],
  [FILTER_TYPE.DATE]: ["is", "is_before", "is_after", "is_on_or_before", "is_on_or_after", "is_within", "is_empty", "is_not_empty"],
  [FILTER_TYPE.CHECKBOX]: ["is", "is_not"],
  [FILTER_TYPE.MULTI_SELECT]: ["contains", "does_not_contain", "is_empty", "is_not_empty"],
  [FILTER_TYPE.FILES]: ["is_not_empty", "is_empty"]
};

export const FILTER_OPERATOR_LABELS = {
  is: "Is",
  is_not: "Is not",
  contains: "Contains",
  does_not_contain: "Does not contain",
  starts_with: "Starts with",
  ends_with: "Ends with",
  is_empty: "Is empty",
  is_not_empty: "Is not empty",
  equals: "=",
  not_equals: "≠",
  greater_than: ">",
  less_than: "<",
  greater_than_or_equal: "≥",
  less_than_or_equal: "≤",
  is_before: "Is before",
  is_after: "Is after",
  is_on_or_before: "Is on or before",
  is_on_or_after: "Is on or after",
  is_within: "Is within"
};

const VALUELESS_OPERATORS = new Set(["is_empty", "is_not_empty"]);

export const DATE_RELATIVE_OPTIONS = [
  { id: "today", label: "Today" },
  { id: "yesterday", label: "Yesterday" },
  { id: "tomorrow", label: "Tomorrow" },
  { id: "one_week_ago", label: "One week ago" },
  { id: "one_week_from_now", label: "One week from now" },
  { id: "one_month_ago", label: "One month ago" },
  { id: "one_month_from_now", label: "One month from now" }
];

export const DATE_WITHIN_OPTIONS = [
  { id: "past_week", label: "The past week" },
  { id: "past_month", label: "The past month" },
  { id: "past_year", label: "The past year" },
  { id: "next_week", label: "The next week" },
  { id: "next_month", label: "The next month" },
  { id: "next_year", label: "The next year" }
];

// Checkbox values: "yes", "no", and, for label checkbox columns, "unset".
export const CHECKBOX_VALUE_LABELS = { yes: "Checked", no: "Unchecked", unset: "Not set" };

export function getFilterOperators(type) {
  return FILTER_OPERATORS[type] || FILTER_OPERATORS[FILTER_TYPE.TEXT];
}

export function isValuelessOperator(operator) {
  return VALUELESS_OPERATORS.has(operator);
}

export function createFilterId() {
  return `f-${Math.random().toString(36).slice(2, 10)}`;
}

export function createEmptyFilters() {
  return { conditions: [], advanced: null };
}

// A new rule on a property starts with its type's first operator, like Notion.
export function createFilterCondition(propertyId, type, overrides = {}) {
  const operator = getFilterOperators(type)[0];
  return {
    type: "condition",
    id: createFilterId(),
    property: propertyId,
    operator,
    value: getDefaultFilterValue(type, operator),
    ...overrides
  };
}

export function createFilterGroup(items = [], conjunction = "and") {
  return { type: "group", id: createFilterId(), conjunction, items };
}

export function getDefaultFilterValue(type, operator) {
  if (isValuelessOperator(operator)) return null;
  if (type === FILTER_TYPE.CHECKBOX) return "yes";
  if (type === FILTER_TYPE.MULTI_SELECT) return [];
  if (type === FILTER_TYPE.DATE) return operator === "is_within" ? "past_week" : "today";
  return "";
}

export function countFilterRules(filters) {
  const countGroup = (group) => (group?.items || []).reduce((sum, item) => (
    sum + (item.type === "group" ? countGroup(item) : 1)
  ), 0);
  return (filters?.conditions?.length || 0) + (filters?.advanced ? countGroup(filters.advanced) : 0);
}

export function hasFilters(filters) {
  return Boolean(filters?.conditions?.length || filters?.advanced);
}

// Keeps rules whose property still exists, with an operator and value that
// fit the property's current type (a label column's type can change).
export function normalizeViewFilters(value, getPropertyType = () => FILTER_TYPE.TEXT) {
  const conditions = (Array.isArray(value?.conditions) ? value.conditions : [])
    .map((item) => normalizeCondition(item, getPropertyType))
    .filter(Boolean);
  const advanced = value?.advanced ? normalizeGroup(value.advanced, getPropertyType, 1) : null;
  return { conditions, advanced };
}

function normalizeCondition(item, getPropertyType) {
  if (!item || typeof item.property !== "string") return null;
  const type = getPropertyType(item.property);
  if (!type) return null;
  const operators = getFilterOperators(type);
  const operator = operators.includes(item.operator) ? item.operator : operators[0];
  const value = operator === item.operator ? normalizeFilterValue(type, operator, item.value) : getDefaultFilterValue(type, operator);
  return { type: "condition", id: typeof item.id === "string" && item.id ? item.id : createFilterId(), property: item.property, operator, value };
}

function normalizeGroup(group, getPropertyType, depth) {
  if (!group || group.type !== "group") return null;
  const items = (Array.isArray(group.items) ? group.items : []).map((item) => (
    item?.type === "group"
      ? depth < MAX_FILTER_DEPTH ? normalizeGroup(item, getPropertyType, depth + 1) : null
      : normalizeCondition(item, getPropertyType)
  )).filter(Boolean);
  return {
    type: "group",
    id: typeof group.id === "string" && group.id ? group.id : createFilterId(),
    conjunction: group.conjunction === "or" ? "or" : "and",
    items
  };
}

function normalizeFilterValue(type, operator, value) {
  if (isValuelessOperator(operator)) return null;
  switch (type) {
    case FILTER_TYPE.CHECKBOX:
      return ["yes", "no", "unset"].includes(value) ? value : "yes";
    case FILTER_TYPE.MULTI_SELECT:
      return (Array.isArray(value) ? value : []).map((item) => String(item)).filter(Boolean);
    case FILTER_TYPE.DATE:
      return isValidDateValue(operator, value) ? value : getDefaultFilterValue(type, operator);
    case FILTER_TYPE.NUMBER:
      return value === "" || value === null || value === undefined || !Number.isFinite(Number(value)) ? "" : String(value);
    default:
      return typeof value === "string" ? value : "";
  }
}

function isValidDateValue(operator, value) {
  if (operator === "is_within") return DATE_WITHIN_OPTIONS.some((option) => option.id === value);
  return DATE_RELATIVE_OPTIONS.some((option) => option.id === value) || /^\d{4}-\d{2}-\d{2}$/.test(String(value));
}

// Whether a rule has what it needs to filter; unfinished rules are skipped.
export function isFilterConditionActive(condition) {
  if (isValuelessOperator(condition.operator)) return true;
  const { value } = condition;
  if (Array.isArray(value)) return value.length > 0;
  return value !== null && value !== undefined && String(value).trim() !== "";
}

// `getValue(propertyId)` gives a record's value for a property:
// text → string, number → number|null, date → ms|null, checkbox → true|false|null,
// multi_select → string[], files → boolean. `getPropertyType` names its type.
export function matchesViewFilters(filters, getValue, getPropertyType, now = Date.now()) {
  if (!filters) return true;
  const conditions = filters.conditions || [];
  if (!conditions.every((condition) => matchesCondition(condition, getValue, getPropertyType, now))) return false;
  return filters.advanced ? matchesGroup(filters.advanced, getValue, getPropertyType, now) : true;
}

function matchesGroup(group, getValue, getPropertyType, now) {
  const results = (group.items || [])
    .map((item) => item.type === "group"
      ? (hasActiveRule(item) ? matchesGroup(item, getValue, getPropertyType, now) : null)
      : (isFilterConditionActive(item) ? matchesCondition(item, getValue, getPropertyType, now) : null))
    .filter((result) => result !== null);
  if (!results.length) return true;
  return group.conjunction === "or" ? results.some(Boolean) : results.every(Boolean);
}

function hasActiveRule(group) {
  return (group.items || []).some((item) => item.type === "group" ? hasActiveRule(item) : isFilterConditionActive(item));
}

export function matchesCondition(condition, getValue, getPropertyType, now = Date.now()) {
  if (!isFilterConditionActive(condition)) return true;
  const type = getPropertyType(condition.property);
  if (!type) return true;
  const value = getValue(condition.property);
  switch (type) {
    case FILTER_TYPE.NUMBER: return matchNumber(condition, value);
    case FILTER_TYPE.DATE: return matchDate(condition, value, now);
    case FILTER_TYPE.CHECKBOX: return matchCheckbox(condition, value);
    case FILTER_TYPE.MULTI_SELECT: return matchMultiSelect(condition, value);
    case FILTER_TYPE.FILES: return condition.operator === "is_empty" ? !value : Boolean(value);
    default: return matchText(condition, value);
  }
}

function matchText({ operator, value: target }, raw) {
  const value = String(raw ?? "").trim().toLowerCase();
  const query = String(target ?? "").trim().toLowerCase();
  switch (operator) {
    case "is": return value === query;
    case "is_not": return value !== query;
    case "contains": return value.includes(query);
    case "does_not_contain": return !value.includes(query);
    case "starts_with": return value.startsWith(query);
    case "ends_with": return value.endsWith(query);
    case "is_empty": return !value;
    case "is_not_empty": return Boolean(value);
    default: return true;
  }
}

function matchNumber({ operator, value: target }, raw) {
  const value = raw === null || raw === undefined || raw === "" ? null : Number(raw);
  if (operator === "is_empty") return value === null || !Number.isFinite(value);
  if (operator === "is_not_empty") return value !== null && Number.isFinite(value);
  if (value === null || !Number.isFinite(value)) return operator === "not_equals";
  const number = Number(target);
  switch (operator) {
    case "equals": return value === number;
    case "not_equals": return value !== number;
    case "greater_than": return value > number;
    case "less_than": return value < number;
    case "greater_than_or_equal": return value >= number;
    case "less_than_or_equal": return value <= number;
    default: return true;
  }
}

function matchCheckbox({ operator, value: target }, raw) {
  // Two-state properties (Star, isOpen) always give true or false, so they
  // are never "not set".
  const value = raw === true ? "yes" : raw === false ? "no" : "unset";
  const matches = value === target;
  return operator === "is_not" ? !matches : matches;
}

function matchMultiSelect({ operator, value: target }, raw) {
  const values = (Array.isArray(raw) ? raw : []).map((item) => String(item).toLowerCase());
  const wanted = (Array.isArray(target) ? target : []).map((item) => String(item).toLowerCase());
  switch (operator) {
    case "contains": return wanted.some((item) => values.includes(item));
    case "does_not_contain": return !wanted.some((item) => values.includes(item));
    case "is_empty": return values.length === 0;
    case "is_not_empty": return values.length > 0;
    default: return true;
  }
}

function startOfDay(time) {
  const date = new Date(time);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function shiftDays(time, days) {
  const date = new Date(time);
  date.setDate(date.getDate() + days);
  return date.getTime();
}

function shiftMonths(time, months) {
  const date = new Date(time);
  date.setMonth(date.getMonth() + months);
  return date.getTime();
}

// The start of the day a date filter value names, in local time.
export function resolveFilterDate(value, now = Date.now()) {
  const today = startOfDay(now);
  switch (value) {
    case "today": return today;
    case "yesterday": return shiftDays(today, -1);
    case "tomorrow": return shiftDays(today, 1);
    case "one_week_ago": return shiftDays(today, -7);
    case "one_week_from_now": return shiftDays(today, 7);
    case "one_month_ago": return shiftMonths(today, -1);
    case "one_month_from_now": return shiftMonths(today, 1);
    default: {
      const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ""));
      return match ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).getTime() : null;
    }
  }
}

function matchDate({ operator, value: target }, raw, now) {
  const time = Number(raw) > 0 ? Number(raw) : null;
  if (operator === "is_empty") return time === null;
  if (operator === "is_not_empty") return time !== null;
  if (time === null) return false;
  const day = startOfDay(time);
  if (operator === "is_within") {
    const today = startOfDay(now);
    const ranges = {
      past_week: [shiftDays(today, -7), today],
      past_month: [shiftMonths(today, -1), today],
      past_year: [shiftMonths(today, -12), today],
      next_week: [today, shiftDays(today, 7)],
      next_month: [today, shiftMonths(today, 1)],
      next_year: [today, shiftMonths(today, 12)]
    };
    const range = ranges[target];
    return range ? day >= range[0] && day <= range[1] : true;
  }
  const targetDay = resolveFilterDate(target, now);
  if (targetDay === null) return true;
  switch (operator) {
    case "is": return day === targetDay;
    case "is_before": return day < targetDay;
    case "is_after": return day > targetDay;
    case "is_on_or_before": return day <= targetDay;
    case "is_on_or_after": return day >= targetDay;
    default: return true;
  }
}

// A short description of a rule's value, for its chip ("Topic: RL, HCI").
export function describeFilterCondition(condition, type) {
  const { operator, value } = condition;
  if (isValuelessOperator(operator)) return FILTER_OPERATOR_LABELS[operator].toLowerCase();
  let text = "";
  if (type === FILTER_TYPE.CHECKBOX) text = CHECKBOX_VALUE_LABELS[value] || "";
  else if (type === FILTER_TYPE.MULTI_SELECT) text = (value || []).join(", ");
  else if (type === FILTER_TYPE.DATE) {
    text = [...DATE_RELATIVE_OPTIONS, ...DATE_WITHIN_OPTIONS].find((option) => option.id === value)?.label || String(value || "");
  } else text = String(value ?? "");
  if (!isFilterConditionActive(condition)) return "";
  const prefixes = {
    is: type === FILTER_TYPE.CHECKBOX || type === FILTER_TYPE.TEXT || type === FILTER_TYPE.DATE ? "" : "is ",
    is_not: "not ",
    does_not_contain: "not ",
    starts_with: "starts with ",
    ends_with: "ends with ",
    equals: "= ",
    not_equals: "≠ ",
    greater_than: "> ",
    less_than: "< ",
    greater_than_or_equal: "≥ ",
    less_than_or_equal: "≤ ",
    is_before: "before ",
    is_after: "after ",
    is_on_or_before: "on or before ",
    is_on_or_after: "on or after ",
    is_within: "within "
  };
  return `${prefixes[operator] || ""}${text}`;
}
