// Places a mind map's cards: the root on the left, each card's children in a
// column to its right, every card centered on the block its children take up.
// Pure geometry, so it runs the same in the panel and in tests.
//
// getOffset(id) (optional) is extra vertical room a card was dragged to have
// above it, in map pixels. It moves the card, its subtree and the siblings
// below it, but not its parent, so a dragged gap stays where it was dropped.
// A card below a sibling can close the gap down to touching it (-vGap), never
// overlap it; the first card of a column can move either way.

export function layoutMindMap({ rootId, getChildren, getSize, getOffset = () => 0, hGap = 52, vGap = 10, padding = 16 }) {
  // Each subtree's reach above and below its card's center, and where each
  // child's center sits relative to its parent's center.
  const extents = new Map();
  const childCenters = new Map();
  const offsets = new Map();
  const measure = (id) => {
    const own = getSize(id).height;
    const children = getChildren(id);
    let top = -own / 2;
    let bottom = own / 2;
    if (children.length) {
      const childExtents = children.map((child) => measure(child));
      const base = childExtents.reduce((sum, extent) => sum + extent.bottom - extent.top, 0) + vGap * (children.length - 1);
      let cursor = 0;
      const centers = [];
      children.forEach((child, index) => {
        const raw = Number(getOffset(child)) || 0;
        const offset = index ? Math.max(-vGap, raw) : raw;
        offsets.set(child, offset);
        cursor += (index ? vGap : 0) + offset;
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

  const boxes = new Map();
  const links = [];
  const place = (id, x, centerY) => {
    const size = getSize(id);
    const box = { x, y: centerY - size.height / 2, width: size.width, height: size.height };
    boxes.set(id, box);
    const centers = childCenters.get(id) || [];
    getChildren(id).forEach((child, index) => {
      place(child, x + size.width + hGap, centerY + centers[index]);
      const childBox = boxes.get(child);
      links.push({
        from: id,
        to: child,
        x1: box.x + box.width,
        y1: box.y + box.height / 2,
        x2: childBox.x,
        y2: childBox.y + childBox.height / 2
      });
    });
  };
  place(rootId, padding, padding - extents.get(rootId).top);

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
export function layoutTwoSidedMindMap({ rootId, getChildren, getSize, getOffset, isLeft, hGap, vGap, padding = 16 }) {
  const firstLevel = getChildren(rootId);
  const sideOf = (left) => layoutMindMap({
    rootId,
    getChildren: (id) => (id === rootId ? firstLevel.filter((child) => Boolean(isLeft(child)) === left) : getChildren(id)),
    getSize,
    ...(getOffset === undefined ? {} : { getOffset }),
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
