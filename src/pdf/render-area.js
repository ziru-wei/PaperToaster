// An area selection is a place in the PDF (a page and a rectangle in PDF
// points), not a picture. Its pixels are drawn from the PDF itself, here; the
// highlights and pen strokes that fall inside it are drawn over them live,
// from the annotations, wherever the area is shown (see areaOverlays).
//
// The pixels are kept per device as a cache (annotation images), tagged with
// the rectangle they were drawn for, so a resized or synced area is redrawn.

// "page:x1,y1,x2,y2" to a hundredth of a point.
export function areaRectKey(annotation) {
  const rect = annotation?.rects?.[0];
  if (!rect) return "";
  const page = rect.page || annotation.page;
  return `${page}:${[rect.x1, rect.y1, rect.x2, rect.y2].map((value) => Math.round(Number(value) * 100) / 100).join(",")}`;
}

// A cached image still shows this area: drawn for the same rectangle. Images
// from before areas were kept as places carry no key: they are shown until
// the PDF is at hand to redraw them.
export function isAreaImageCurrent(image, annotation) {
  return Boolean(image?.dataUrl) && image.rectKey === areaRectKey(annotation);
}

// The highlights and underlines on the area's page that touch it, newest last
// (drawn over older ones, as in the Reader). Areas and pen strokes are not
// included: strokes have their own layer.
export function getAreaHighlights(annotations, area) {
  const rect = area?.rects?.[0];
  if (!rect) return [];
  const page = rect.page || area.page;
  const x1 = Math.min(rect.x1, rect.x2), x2 = Math.max(rect.x1, rect.x2);
  const y1 = Math.min(rect.y1, rect.y2), y2 = Math.max(rect.y1, rect.y2);
  const out = [];
  for (const annotation of annotations) {
    if (annotation.kind !== "text" || annotation.id === area.id) continue;
    const rects = (annotation.rects || []).filter((item) => (
      (item.page || annotation.page) === page &&
      Math.max(item.x1, item.x2) > x1 && Math.min(item.x1, item.x2) < x2 &&
      Math.max(item.y1, item.y2) > y1 && Math.min(item.y1, item.y2) < y2
    ));
    if (rects.length) out.push({ annotation, rects });
  }
  return out.sort((left, right) => (left.annotation.createdAt || 0) - (right.annotation.createdAt || 0));
}

// Draws the area from `pdf` (a PDF.js document) at a resolution that does not
// depend on any zoom, so every device ends up with the same image.
export async function renderAreaFromPdf(pdf, annotation, { createCanvas = defaultCanvas } = {}) {
  const rect = annotation?.rects?.[0];
  if (!rect || !pdf) return null;
  const page = await pdf.getPage(rect.page || annotation.page);
  const base = page.getViewport({ scale: 1 });
  const [bx1] = base.convertToViewportPoint(rect.x1, rect.y1);
  const [bx2] = base.convertToViewportPoint(rect.x2, rect.y2);
  const scale = Math.max(1, Math.min(3, 900 / Math.max(1, Math.abs(bx2 - bx1))));
  const viewport = page.getViewport({ scale });
  const [vx1, vy1] = viewport.convertToViewportPoint(rect.x1, rect.y1);
  const [vx2, vy2] = viewport.convertToViewportPoint(rect.x2, rect.y2);
  const left = Math.floor(Math.min(vx1, vx2));
  const top = Math.floor(Math.min(vy1, vy2));
  const width = Math.max(1, Math.ceil(Math.abs(vx2 - vx1)));
  const height = Math.max(1, Math.ceil(Math.abs(vy2 - vy1)));
  const canvas = createCanvas(width, height);
  const context = canvas.getContext("2d");
  context.fillStyle = "#fff";
  context.fillRect(0, 0, width, height);
  await page.render({ canvas, canvasContext: context, viewport, transform: [1, 0, 0, 1, -left, -top], intent: "print" }).promise;
  return {
    annotationId: annotation.id,
    dataUrl: canvas.toDataURL("image/webp", 0.9),
    width,
    height,
    rectKey: areaRectKey(annotation)
  };
}

function defaultCanvas(width, height) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
}
