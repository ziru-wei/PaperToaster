// Geometry between the screen and PDF pages. Annotations are stored in PDF
// points (origin bottom-left, y up), so they stay put at any zoom and on any
// device; `viewport` is a PDF.js page viewport.

// Screen rectangles (from a selection) as page rectangles in PDF points.
// `pages`: [{ pageNumber, bounds (the page element's client rect), clientLeft,
// clientTop (its border widths), viewport }].
export function clientRectsToPageRects(clientRects, pages) {
  const rects = [];
  for (const rect of clientRects) {
    if (rect.width < 1 || rect.height < 1) continue;
    const centerX = rect.left + rect.width / 2;
    const centerY = rect.top + rect.height / 2;
    const page = pages.find(({ bounds }) => (
      centerX >= bounds.left && centerX <= bounds.right && centerY >= bounds.top && centerY <= bounds.bottom
    ));
    if (!page) continue;
    const innerWidth = page.bounds.width - 2 * (page.clientLeft || 0);
    const innerHeight = page.bounds.height - 2 * (page.clientTop || 0);
    const scaleX = page.viewport.width / innerWidth;
    const scaleY = page.viewport.height / innerHeight;
    const left = (rect.left - page.bounds.left - (page.clientLeft || 0)) * scaleX;
    const top = (rect.top - page.bounds.top - (page.clientTop || 0)) * scaleY;
    const [x1, y1] = page.viewport.convertToPdfPoint(left, top);
    const [x2, y2] = page.viewport.convertToPdfPoint(left + rect.width * scaleX, top + rect.height * scaleY);
    rects.push({
      page: page.pageNumber,
      x1: Math.min(x1, x2),
      y1: Math.min(y1, y2),
      x2: Math.max(x1, x2),
      y2: Math.max(y1, y2)
    });
  }
  return rects;
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
}

// A selection gives a rectangle per text run, with duplicates and the odd
// container box. This leaves one rectangle per line (per column).
export function mergeLineRects(rects) {
  const merged = [];
  const pages = [...new Set(rects.map((rect) => rect.page))].sort((left, right) => left - right);
  for (const page of pages) {
    let list = rects.filter((rect) => rect.page === page);
    const typical = median(list.map((rect) => rect.y2 - rect.y1));
    // Boxes far taller than a line of text are containers, not text.
    list = list.filter((rect) => rect.y2 - rect.y1 <= typical * 3);
    list.sort((left, right) => (right.y2 - left.y2) || (left.x1 - right.x1));
    const lines = [];
    for (const rect of list) {
      const height = rect.y2 - rect.y1;
      const line = lines.find((item) => {
        const overlap = Math.min(item.y2, rect.y2) - Math.max(item.y1, rect.y1);
        const gap = Math.max(item.x1, rect.x1) - Math.min(item.x2, rect.x2);
        return overlap >= Math.min(height, item.y2 - item.y1) * 0.6 && gap <= Math.max(height, item.y2 - item.y1) * 1.5;
      });
      if (line) {
        line.x1 = Math.min(line.x1, rect.x1);
        line.x2 = Math.max(line.x2, rect.x2);
        line.y1 = Math.min(line.y1, rect.y1);
        line.y2 = Math.max(line.y2, rect.y2);
      } else {
        lines.push({ ...rect });
      }
    }
    merged.push(...lines);
  }
  return merged;
}

// A PDF rectangle's two corners in viewport pixels: [x1, y1, x2, y2].
export function pdfRectToViewportRect(rect, viewport) {
  return [...viewport.convertToViewportPoint(rect.x1, rect.y1), ...viewport.convertToViewportPoint(rect.x2, rect.y2)];
}

// Where a PDF rectangle sits on its page, in percent of the page's size.
export function pdfRectToPercentBox(rect, viewport) {
  const [vx1, vy1, vx2, vy2] = pdfRectToViewportRect(rect, viewport);
  const left = Math.min(vx1, vx2);
  const top = Math.min(vy1, vy2);
  return {
    left: (left / viewport.width) * 100,
    top: (top / viewport.height) * 100,
    width: (Math.abs(vx2 - vx1) / viewport.width) * 100,
    height: (Math.abs(vy2 - vy1) / viewport.height) * 100
  };
}

export function containsPoint(rect, x, y, tolerance = 0) {
  return x >= rect.x1 - tolerance && x <= rect.x2 + tolerance && y >= rect.y1 - tolerance && y <= rect.y2 + tolerance;
}
