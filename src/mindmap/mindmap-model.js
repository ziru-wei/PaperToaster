// A paper's mind map as plain data: cards (nodes) in a tree under an implicit
// root, each optionally tied to a highlight or area selection (an annotation).
//
// Node: { id, documentKey, parentId ("" = under the root), order, annotationId,
//         text, collapsed, floating, x, y, createdAt, updatedAt }
// A floating card (an "orphan") sits on the canvas at (x, y), outside the
// paper's tree; it can have cards of its own under it.
// Siblings sort by `order`; a card dropped between two others takes an order
// between theirs, so moving one card rewrites one record (which syncs well).

// A highlight dragged from the Reader into the side panel's mind map carries this type.
export const ANNOTATION_DRAG_TYPE = "application/x-papertoaster-annotation";
// chrome.storage.session: { [documentKey]: id of the card selected in the mind map }.
export const MIND_MAP_SELECTION_KEY = "mindMapSelection";

// Purple and lavender are for headings: sections and subsections (the
// "Map the sections" button uses them).
export const HIGHLIGHT_COLORS = ["yellow", "green", "cyan", "gray", "purple", "lavender"];
// What the everyday colors mean by default. Each paper can rename them (its
// map record's colorLabels); the others go by their color's name.
export const DEFAULT_COLOR_LABELS = {
  green: "Research method",
  yellow: "Opinion / insight",
  cyan: "Technical method"
};

// A color's name in a paper: its own name for it, the default meaning, or the color.
export function getColorLabel(color, labels = {}) {
  const own = typeof labels?.[color] === "string" ? labels[color].trim() : "";
  if (own) return own;
  if (DEFAULT_COLOR_LABELS[color]) return DEFAULT_COLOR_LABELS[color];
  if (color === "none") return "No color";
  if (color === "underline" || color === "red") return "Underline";
  return color ? color[0].toUpperCase() + color.slice(1) : "";
}
// A text annotation is a highlight (one of the colors), an underline, which
// is always red (the to-read list), or a "line": an underline in its own
// color, for headings below subsections (purple). Area selections use the colors.
export const HIGHLIGHT_STYLES = ["fill", "underline", "line"];
export const UNDERLINE_COLOR = "red";
export const DEFAULT_HIGHLIGHT_COLOR = "yellow";
export const DEFAULT_HIGHLIGHT_STYLE = "fill";

export function normalizeHighlightColor(value, style = DEFAULT_HIGHLIGHT_STYLE) {
  if (style === "underline") return UNDERLINE_COLOR;
  return HIGHLIGHT_COLORS.includes(value) ? value : DEFAULT_HIGHLIGHT_COLOR;
}

export function normalizeHighlightStyle(value) {
  return HIGHLIGHT_STYLES.includes(value) ? value : DEFAULT_HIGHLIGHT_STYLE;
}

export function createRecordId(prefix) {
  const random = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `${prefix}-${random}`;
}

function compareNodes(left, right) {
  return (left.order - right.order) || (left.createdAt - right.createdAt) || (left.id < right.id ? -1 : 1);
}

// The key floating cards are grouped under, beside the root's "".
export const FLOATING_KEY = "__floating__";

export function isFloating(node) {
  return Boolean(node?.floating) && !node.parentId;
}

// Children by parent id, sorted. Cards whose parent is missing (say, a parent
// deleted on another device) hang under the root rather than disappear.
// Floating cards are listed under FLOATING_KEY.
export function groupChildren(nodes) {
  const ids = new Set(nodes.map((node) => node.id));
  const children = new Map();
  for (const node of nodes) {
    const parentId = isFloating(node)
      ? FLOATING_KEY
      : node.parentId && ids.has(node.parentId) && node.parentId !== node.id ? node.parentId : "";
    if (!children.has(parentId)) children.set(parentId, []);
    children.get(parentId).push(node);
  }
  for (const list of children.values()) list.sort(compareNodes);
  return children;
}

export function getChildren(nodes, parentId = "") {
  return groupChildren(nodes).get(parentId) || [];
}

// A card and everything under it.
export function getSubtreeIds(nodes, nodeId) {
  const children = groupChildren(nodes);
  const ids = [];
  const visit = (id) => {
    ids.push(id);
    (children.get(id) || []).forEach((child) => visit(child.id));
  };
  visit(nodeId);
  return ids;
}

// Cards in reading order (depth first), each with its depth; collapsed cards hide their children.
export function flattenTree(nodes, { includeCollapsed = false } = {}) {
  const children = groupChildren(nodes);
  const rows = [];
  const visit = (parentId, depth) => {
    for (const node of children.get(parentId) || []) {
      rows.push({ node, depth, hasChildren: Boolean(children.get(node.id)?.length) });
      if (includeCollapsed || !node.collapsed) visit(node.id, depth + 1);
    }
  };
  visit("", 0);
  return rows;
}

// An order that puts a card at `index` among `siblings` (the card itself left out).
export function getOrderAt(siblings, index) {
  const list = [...siblings].sort(compareNodes);
  const position = Math.max(0, Math.min(index, list.length));
  const before = list[position - 1];
  const after = list[position];
  if (!before && !after) return 1;
  if (!before) return after.order - 1;
  if (!after) return before.order + 1;
  return (before.order + after.order) / 2;
}

export function createNode({ documentKey, parentId = "", order = 1, annotationId = "", text = "", now = Date.now() }) {
  return {
    id: createRecordId("node"),
    documentKey,
    parentId: parentId || "",
    order,
    annotationId: annotationId || "",
    text: String(text || ""),
    collapsed: false,
    createdAt: now,
    updatedAt: now
  };
}

// A new card under `parentId` at `index` (the end when left out).
export function createNodeAt(nodes, { documentKey, parentId = "", index = null, annotationId = "", text = "", now = Date.now() }) {
  const siblings = getChildren(nodes, parentId);
  return createNode({
    documentKey,
    parentId,
    order: getOrderAt(siblings, index === null ? siblings.length : index),
    annotationId,
    text,
    now
  });
}

// Moves a card under `parentId` at `index`. Resolves to the changed record, or
// null when the move is impossible (onto itself or into its own subtree).
export function moveNode(nodes, nodeId, parentId = "", index = null, now = Date.now()) {
  const node = nodes.find((item) => item.id === nodeId);
  if (!node) return null;
  if (parentId && getSubtreeIds(nodes, nodeId).includes(parentId)) return null;
  const siblings = getChildren(nodes, parentId).filter((item) => item.id !== nodeId);
  return {
    ...node,
    parentId: parentId || "",
    order: getOrderAt(siblings, index === null ? siblings.length : index),
    // Joining the tree ends a card's floating.
    floating: false,
    // A gap dragged in its old column does not follow it to a new place.
    dy: 0,
    dx: 0,
    updatedAt: now
  };
}

// Takes a card (with its subtree) out of the tree and leaves it floating at (x, y).
export function floatNode(nodes, nodeId, x, y, now = Date.now()) {
  const node = nodes.find((item) => item.id === nodeId);
  if (!node) return null;
  return { ...node, parentId: "", floating: true, x: Math.round(x), y: Math.round(y), updatedAt: now };
}

// A new floating card at (x, y).
export function createFloatingNode({ documentKey, x, y, annotationId = "", text = "", now = Date.now() }) {
  return { ...createNode({ documentKey, annotationId, text, now }), floating: true, x: Math.round(x), y: Math.round(y) };
}

export function getFloatingNodes(nodes) {
  return groupChildren(nodes).get(FLOATING_KEY) || [];
}

// Where a card sits: its parent and index among its siblings.
export function getNodePosition(nodes, nodeId) {
  const node = nodes.find((item) => item.id === nodeId);
  if (!node) return null;
  const children = groupChildren(nodes);
  for (const [parentId, list] of children) {
    const index = list.findIndex((item) => item.id === nodeId);
    if (index >= 0) return { parentId, index, siblings: list };
  }
  return null;
}

// What a card shows: its own text, else the text its highlight quotes.
export function getNodeText(node, annotationsById) {
  if (node.text) return node.text;
  const annotation = annotationsById?.get(node.annotationId);
  if (!annotation) return "";
  return annotation.kind === "area" ? "" : annotation.text || "";
}

// Deleting cards deletes their subtrees and the highlights those cards came from.
export function collectDeletion(nodes, nodeIds) {
  const removedNodeIds = new Set();
  for (const id of nodeIds) {
    for (const child of getSubtreeIds(nodes, id)) removedNodeIds.add(child);
  }
  const annotationIds = new Set(nodes
    .filter((node) => removedNodeIds.has(node.id) && node.annotationId)
    .map((node) => node.annotationId));
  return { nodeIds: [...removedNodeIds], annotationIds: [...annotationIds] };
}
