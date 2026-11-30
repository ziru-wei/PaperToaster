// Places a mind map's cards: the root on the left, each card's children in a
// column to its right, every card centered on the block its children take up.
// Cards of one level share a column: they line up on its left edge, and the
// column is as wide as its widest card.
// Pure geometry, so it runs the same in the panel and in tests.
//
// getOffset(id) (optional) is how far a card was dragged up (-) or down (+)
// from its place, in map pixels. It moves only that card: its children, its
// siblings, its parent and the rest of the map stay where the layout puts
// them (the links stretch to follow it).
//
// getAnchor(id) (optional) is how far below a card's top edge its links meet
// it and its children's block is centered; by default its middle. The title
// card anchors on its title line, so a long short note under the title grows
// downward instead of pushing the title up.

const middle = (size) => size.height / 2;

export function layoutMindMap({ rootId, getChildren, getSize, getOffset = () => 0, getAnchor, hGap = 52, vGap = 10, padding = 16 }) {
  const anchorOf = (id) => {
    const size = getSize(id);
    const anchor = Number(getAnchor?.(id));
    return Number.isFinite(anchor) ? Math.max(0, Math.min(size.height, anchor)) : middle(size);
  };
  // Each subtree's reach above and below its card's center, and where each
  // child's center sits relative to its parent's center.
  const extents = new Map();
  const childCenters = new Map();
  const offsets = new Map();
  const measure = (id) => {
    const own = getSize(id).height;
    const anchor = anchorOf(id);
    const children = getChildren(id);
    let top = -anchor;
    let bottom = own - anchor;
    if (children.length) {
      const childExtents = children.map((child) => measure(child));
      const base = childExtents.reduce((sum, extent) => sum + extent.bottom - extent.top, 0) + vGap * (children.length - 1);
      let cursor = 0;
      const centers = [];
      children.forEach((child, index) => {
        offsets.set(child, Number(getOffset(child)) || 0);
        cursor += index ? vGap : 0;
        const center = cursor - childExtents[index].top - base / 2;
        centers.push(center);
        top = Math.min(top, center + childExtents[index].top);
        bottom = Math.max(bottom, center + childExtents[index].bottom);
        cursor += childExtents[index].bottom - childExtents[index].top;
      });
      childCenters.set(id, centers);
    }
    const extent = { top, bottom };
    extents.set(id, extent);
    return extent;
  };
  measure(rootId);

  // Each level's column: the widest card at that level sets where the next starts.
  const columnWidths = [];
  const measureColumns = (id, depth) => {
    columnWidths[depth] = Math.max(columnWidths[depth] || 0, getSize(id).width);
    getChildren(id).forEach((child) => measureColumns(child, depth + 1));
  };
  measureColumns(rootId, 0);
  const columnX = [padding];
  for (let depth = 1; depth < columnWidths.length; depth += 1) columnX[depth] = columnX[depth - 1] + columnWidths[depth - 1] + hGap;

  const boxes = new Map();
  const links = [];
  // `centerY` is the card's place in the layout; it is drawn `offset` from it.
  const place = (id, depth, centerY, offset = 0) => {
    const x = columnX[depth];
    const size = getSize(id);
    const box = { x, y: centerY + offset - anchorOf(id), width: size.width, height: size.height };
    boxes.set(id, box);
    const centers = childCenters.get(id) || [];
    getChildren(id).forEach((child, index) => {
      place(child, depth + 1, centerY + centers[index], offsets.get(child));
      const childBox = boxes.get(child);
      links.push({
        from: id,
        to: child,
        x1: box.x + box.width,
        y1: box.y + anchorOf(id),
        x2: childBox.x,
        y2: childBox.y + anchorOf(child)
      });
    });
  };
  place(rootId, 0, padding - extents.get(rootId).top);

  let width = 0;
  let height = 0;
  for (const box of boxes.values()) {
    width = Math.max(width, box.x + box.width);
    height = Math.max(height, box.y + box.height);
  }
  return { boxes, links, offsets, width: width + padding, height: height + padding };
}

// The paper's tree on both sides of its title: first-level cards marked
// "left" grow to the left, the rest to the right. Each side is laid out like a
// one-sided map and centered on the root; the left side is mirrored, so its
// cards may sit at negative x. Links on the left run from a parent's left edge
// to a child's right edge (x2 < x1).
export function layoutTwoSidedMindMap({ rootId, getChildren, getSize, getOffset, getAnchor, isLeft, hGap, vGap, padding = 16 }) {
  const firstLevel = getChildren(rootId);
  const sideOf = (left) => layoutMindMap({
    rootId,
    getChildren: (id) => (id === rootId ? firstLevel.filter((child) => Boolean(isLeft(child)) === left) : getChildren(id)),
    getSize,
    ...(getOffset === undefined ? {} : { getOffset }),
    ...(getAnchor === undefined ? {} : { getAnchor }),
    ...(hGap === undefined ? {} : { hGap }),
    ...(vGap === undefined ? {} : { vGap }),
    padding
  });
  const right = sideOf(false);
  const left = sideOf(true);
  const root = right.boxes.get(rootId);
  const leftRoot = left.boxes.get(rootId);
  const dy = root.y - leftRoot.y;
  const center = root.x + root.width / 2;
  const mirror = (x) => 2 * center - x;
  const boxes = new Map(right.boxes);
  const links = [...right.links];
  for (const [id, box] of left.boxes) {
    if (id === rootId) continue;
    boxes.set(id, { ...box, x: mirror(box.x + box.width), y: box.y + dy, side: "left" });
  }
  for (const link of left.links) {
    // Mirrored, a parent's right edge becomes its left edge; the root itself
    // is not mirrored, so its left links start at its left edge.
    const x1 = link.from === rootId ? root.x : mirror(link.x1);
    links.push({ ...link, x1, y1: link.y1 + dy, x2: mirror(link.x2), y2: link.y2 + dy, side: "left" });
  }
  let minX = Infinity;
  let minY = Infinity;
  let width = 0;
  let height = 0;
  for (const box of boxes.values()) {
    minX = Math.min(minX, box.x);
    minY = Math.min(minY, box.y);
    width = Math.max(width, box.x + box.width);
    height = Math.max(height, box.y + box.height);
  }
  const offsets = new Map([...right.offsets, ...left.offsets]);
  return { boxes, links, offsets, minX, minY, width: width + padding, height: height + padding };
}
