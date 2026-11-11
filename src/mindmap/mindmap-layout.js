// Places a mind map's cards: the root on the left, each card's children in a
// column to its right, every card centered on the block its children take up.
// Pure geometry, so it runs the same in the panel and in tests.

export function layoutMindMap({ rootId, getChildren, getSize, hGap = 52, vGap = 10, padding = 16 }) {
  const heights = new Map();
  const measure = (id) => {
    const children = getChildren(id);
    const own = getSize(id).height;
    const block = children.reduce((sum, child) => sum + measure(child), 0) + vGap * Math.max(0, children.length - 1);
    const height = Math.max(own, block);
    heights.set(id, { height, block });
    return height;
  };
  measure(rootId);

  const boxes = new Map();
  const links = [];
  const place = (id, x, top) => {
    const size = getSize(id);
    const { height, block } = heights.get(id);
    const box = { x, y: top + (height - size.height) / 2, width: size.width, height: size.height };
    boxes.set(id, box);
    let childTop = top + (height - block) / 2;
    for (const child of getChildren(id)) {
      place(child, x + size.width + hGap, childTop);
      const childBox = boxes.get(child);
      links.push({
        from: id,
        to: child,
        x1: box.x + box.width,
        y1: box.y + box.height / 2,
        x2: childBox.x,
        y2: childBox.y + childBox.height / 2
      });
      childTop += heights.get(child).height + vGap;
    }
  };
  place(rootId, padding, padding);

  let width = 0;
  let height = 0;
  for (const box of boxes.values()) {
    width = Math.max(width, box.x + box.width);
    height = Math.max(height, box.y + box.height);
  }
  return { boxes, links, width: width + padding, height: height + padding };
}

// The paper's tree on both sides of its title: first-level cards marked
// "left" grow to the left, the rest to the right. Each side is laid out like a
// one-sided map and centered on the root; the left side is mirrored, so its
// cards may sit at negative x. Links on the left run from a parent's left edge
// to a child's right edge (x2 < x1).
export function layoutTwoSidedMindMap({ rootId, getChildren, getSize, isLeft, hGap, vGap, padding = 16 }) {
  const firstLevel = getChildren(rootId);
  const sideOf = (left) => layoutMindMap({
    rootId,
    getChildren: (id) => (id === rootId ? firstLevel.filter((child) => Boolean(isLeft(child)) === left) : getChildren(id)),
    getSize,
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
  return { boxes, links, minX, minY, width: width + padding, height: height + padding };
}
