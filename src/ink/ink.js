// Pen strokes on PDF pages: drawn anywhere on a page in the Reader, and shown
// (and drawn) on area cards in the mind map, which show the part of the page
// they cut out. Taken from md2book's handwriting (static/epub-ink.js):
// perfect-freehand outlines, drawn as a technical pen: one width all along,
// the body a little see-through, an opaque dot of ink where the pen comes down
// and where it lifts.
//
// A stroke: { id, color, size, pts }. `pts` are the points in the page's PDF
// coordinates (points, y up), encoded as integers (see encodePoints). A page's
// strokes are kept on one "ink" annotation for that page, so they sync like
// any annotation.

import { getStroke } from "../../vendor/perfect-freehand/index.mjs";

const SVG = "http://www.w3.org/2000/svg";
// Black, blue and red ink.
export const INKS = { black: "#222222", blue: "#1f4fbf", red: "#c62f2f" };
// Two widths, in PDF points.
export const INK_WIDTHS = { thin: 1.1, thick: 2.8 };
export const INK_SIZE = INK_WIDTHS.thin;
const BODY_OPACITY = 0.78;
// The ink dot at each end, as a multiple of the line's half-width (md2book's
// 1.6 px dot on its 1.4 px pen): the same proportion at either width.
const DOT_RATIO = 1.3;
// The eraser's reach, in PDF points.
const ERASE = 7;
export const MAX_STROKES = 1000;
const MAX_POINTS = 4000;

// --- Pure helpers (no DOM) ----------------------------------------------------

// Points ([x, y, pressure]) as integers: quarter points and hundredths, each
// point after the first as a difference from the one before.
export function encodePoints(points) {
  const out = [];
  let px = 0, py = 0, pp = 0;
  for (const [x, y, p] of points) {
    const qx = Math.round(x * 4), qy = Math.round(y * 4), qp = Math.round(Math.max(0, Math.min(1, p ?? 0.5)) * 100);
    out.push(qx - px, qy - py, qp - pp);
    px = qx; py = qy; pp = qp;
  }
  return out;
}

export function decodePoints(pts) {
  const out = [];
  let x = 0, y = 0, p = 0;
  for (let i = 0; i + 2 < (pts?.length || 0); i += 3) {
    x += pts[i]; y += pts[i + 1]; p += pts[i + 2];
    out.push([x / 4, y / 4, p / 100]);
  }
  return out;
}

// What a pen sends, made fit to draw: points too close together dropped (the
// last one kept), a missing pressure takes the one before, pressure eased, and
// each point averaged with two neighbours each side (ends kept).
export function cleanPoints(points, gap = 0.3) {
  const out = [];
  let p = null;
  points.forEach(([x, y, raw], i) => {
    const given = raw > 0 && raw <= 1 ? raw : null;
    p = p === null ? (given ?? 0.5) : p + ((given ?? p) - p) * 0.35;
    const last = out[out.length - 1];
    if (last && Math.hypot(x - last[0], y - last[1]) < gap) {
      if (i === points.length - 1 && out.length > 1) out[out.length - 1] = [x, y, p];
      return;
    }
    out.push([x, y, p]);
  });
  return out.map(([x, y, p], i) => {
    if (i === 0 || i === out.length - 1) return [x, y, p];
    let sx = 0, sy = 0, n = 0;
    for (let j = Math.max(0, i - 2); j <= Math.min(out.length - 1, i + 2); j++) { sx += out[j][0]; sy += out[j][1]; n++; }
    return [sx / n, sy / n, p];
  });
}

// A pen pressing lightly (0.03 to 0.2) spread over the width's range.
export const penPressure = (raw) => raw > 0 ? Math.min(1, 0.35 + 0.65 * Math.sqrt(Math.min(1, raw / 0.35))) : 0;

// An outline as an SVG path.
export function pathOf(outline) {
  if (outline.length < 2) return "";
  const r = (n) => Math.round(n * 100) / 100;
  let d = `M${r(outline[0][0])} ${r(outline[0][1])}Q`;
  for (let i = 0; i < outline.length; i++) {
    const [x0, y0] = outline[i], [x1, y1] = outline[(i + 1) % outline.length];
    d += `${r(x0)} ${r(y0)} ${r((x0 + x1) / 2)} ${r((y0 + y1) / 2)} `;
  }
  return `${d}Z`;
}

// The last `reach` points of a line at one end, from inside out to the tip,
// with a pressure rising smoothly from 0 to 1 at the tip: the line swells into
// its ink dot instead of meeting it.
export function capPoints(points, atStart, reach = 3) {
  const pts = atStart ? points : points.slice().reverse();
  let total = 0;
  for (let i = 1; i < pts.length; i++) total += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  const L = Math.min(reach, total / 2);
  const out = [[pts[0][0], pts[0][1], 1]];
  if (!L) return out;
  let d = 0;
  for (let i = 1; i < pts.length; i++) {
    const [x0, y0] = pts[i - 1], [x1, y1] = pts[i], seg = Math.hypot(x1 - x0, y1 - y0);
    if (d + seg >= L) { const k = (L - d) / (seg || 1); out.push([x0 + (x1 - x0) * k, y0 + (y1 - y0) * k, 0]); break; }
    d += seg;
    const t = 1 - d / L;
    out.push([x1, y1, t * t * (3 - 2 * t)]);
  }
  return out.reverse();
}

// Strokes as stored: only well-formed ones, at most MAX_STROKES.
export function normalizeStrokes(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((stroke) => stroke && typeof stroke.id === "string" && Array.isArray(stroke.pts) && stroke.pts.length >= 3 &&
      stroke.pts.every(Number.isFinite))
    .slice(-MAX_STROKES)
    .map((stroke) => ({
      id: stroke.id.slice(0, 64),
      color: Object.values(INKS).includes(stroke.color) ? stroke.color : INKS.black,
      size: Math.max(0.5, Math.min(8, Number(stroke.size) || INK_SIZE)),
      pts: stroke.pts.slice(0, MAX_POINTS * 3)
    }));
}

export function createStroke(points, { color = INKS.black, size = INK_SIZE, id = newId() } = {}) {
  return { id, color, size, pts: encodePoints(cleanPoints(points).slice(0, MAX_POINTS)) };
}

// Whether a stroke passes within the eraser's reach of [x, y].
export function strokeHit(stroke, [x, y], reach = ERASE) {
  const r = reach + stroke.size * 1.1;
  return decodePoints(stroke.pts).some(([px, py]) => Math.abs(px - x) < r && Math.abs(py - y) < r && Math.hypot(px - x, py - y) < r);
}

const newId = () => (globalThis.crypto?.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`);

// --- Drawing ------------------------------------------------------------------

const outlineOf = (points, size, last) => getStroke(cleanPoints(points), {
  size: size * 1.75, thinning: 0, smoothing: 0.6, streamline: 0.45, simulatePressure: false, last
});

let capSeq = 0;
function capOutline(clean, atStart, size) {
  const r0 = size * 1.75 / 2, dot = r0 * DOT_RATIO, cap = capPoints(clean, atStart, size * 2);
  const ring = getStroke(cap, { size: r0 + dot, thinning: (dot - r0) / (dot + r0), smoothing: 0.5, streamline: 0, simulatePressure: false, easing: (t) => t, last: true });
  return { d: pathOf(ring), tip: cap[cap.length - 1], inner: cap[0] };
}

// One stroke: its body and its two ink dots, together.
export function strokeShape(points, size, color, id = "") {
  const g = document.createElementNS(SVG, "g");
  g.setAttribute("fill", color);
  if (id) g.dataset.id = id;
  const body = document.createElementNS(SVG, "path");
  body.setAttribute("d", pathOf(outlineOf(points, size, true)));
  body.setAttribute("fill-opacity", BODY_OPACITY);
  g.append(body);
  const clean = cleanPoints(points);
  for (const atStart of clean.length > 1 ? [true, false] : [true]) {
    const { d, tip, inner } = capOutline(clean, atStart, size);
    if (!d) continue;
    const path = document.createElementNS(SVG, "path");
    path.setAttribute("d", d);
    if (Math.hypot(tip[0] - inner[0], tip[1] - inner[1]) > 0.05) {
      const grad = document.createElementNS(SVG, "linearGradient"), gid = `pt-ink-cap-${++capSeq}`;
      grad.id = gid;
      grad.setAttribute("gradientUnits", "userSpaceOnUse");
      for (const [k, v] of Object.entries({ x1: tip[0], y1: tip[1], x2: inner[0], y2: inner[1] })) grad.setAttribute(k, v);
      grad.innerHTML = `<stop offset="0" stop-color="${color}"/><stop offset="1" stop-color="${color}" stop-opacity="0"/>`;
      g.append(grad);
      path.setAttribute("fill", `url(#${gid})`);
    }
    g.append(path);
  }
  return g;
}

// An SVG showing part of a page: `viewBox` [x, y, width, height] in the SVG's
// own units, and `transform` from PDF coordinates into them. Its strokes go in
// the group (`svg.inkGroup`).
export function createInkSurface({ viewBox, transform = "", strokes = [], className = "pt-ink-layer" }) {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("class", className);
  svg.setAttribute("viewBox", viewBox.map((n) => Math.round(n * 1000) / 1000).join(" "));
  svg.setAttribute("preserveAspectRatio", "none");
  svg.setAttribute("aria-hidden", "true");
  const group = document.createElementNS(SVG, "g");
  group.setAttribute("class", "pt-ink-strokes");
  if (transform) group.setAttribute("transform", transform);
  svg.append(group);
  svg.inkGroup = group;
  paintStrokes(group, strokes);
  return svg;
}

export function paintStrokes(group, strokes) {
  group.replaceChildren(...normalizeStrokes(strokes).map((stroke) => strokeShape(decodePoints(stroke.pts), stroke.size, stroke.color, stroke.id)));
}

// --- Writing --------------------------------------------------------------------

// Pen, eraser and ink on one ink surface (from createInkSurface). `getStrokes()`
// gives the strokes now; `onChange(strokes)` saves a new list (after each
// stroke or erase). A pen writes and its eraser end erases; the mouse does
// what the tool says. A finger never writes: on a tablet the finger (and a
// palm resting on the screen) scrolls and pans while the pencil writes.
export function attachInkWriting(svg, { getStrokes, onChange, getTool = () => "pen", getInk = () => "black", getWidth = () => "thin" }) {
  let drawing = null;
  let frame = 0;
  const group = svg.inkGroup || svg;
  const live = document.createElementNS(SVG, "g");
  live.setAttribute("class", "pt-ink-live");
  const size = () => INK_WIDTHS[getWidth()] || INK_SIZE;
  const toLocal = (event) => {
    const matrix = group.getScreenCTM();
    if (!matrix) return null;
    const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
    return [point.x, point.y, event.pointerType === "pen" ? penPressure(event.pressure) : 0.5];
  };
  const erasing = (event) => getTool() === "eraser" || event.button === 5 || (event.buttons & 32) === 32;

  function drawLive() {
    if (frame || !drawing || drawing.erase) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (!drawing || drawing.erase) return;
      live.replaceChildren(strokeShape(drawing.points, size(), INKS[getInk()] || INKS.black));
      if (!live.isConnected) group.append(live);
    });
  }

  function eraseAt(point) {
    for (const stroke of getStrokes()) {
      if (drawing.hits.has(stroke.id) || !strokeHit(stroke, point)) continue;
      drawing.hits.add(stroke.id);
      const shape = svg.querySelector(`[data-id="${CSS.escape(stroke.id)}"]`);
      if (shape) shape.style.display = "none";
    }
  }

  function onDown(event) {
    // Left alone, so the page under the layer scrolls or pans.
    if (event.pointerType === "touch") return;
    if (drawing || (event.pointerType === "mouse" && event.button !== 0 && event.button !== 5)) return;
    // A selection tool (box or lasso, where offered) is handled by the page.
    if (String(getTool()).startsWith("select") && !erasing(event)) return;
    const point = toLocal(event);
    if (!point) return;
    event.preventDefault();
    event.stopPropagation();
    try { svg.setPointerCapture(event.pointerId); } catch {}
    drawing = { id: event.pointerId, points: [point], erase: erasing(event), hits: new Set(), last: event.timeStamp };
    if (drawing.erase) eraseAt(point);
    else drawLive();
  }

  function onMove(event) {
    if (!drawing || event.pointerId !== drawing.id) return;
    event.preventDefault();
    event.stopPropagation();
    const samples = event.getCoalescedEvents?.() || [];
    const fresh = (samples.length ? samples : [event]).filter((sample) => sample.timeStamp > drawing.last || sample === event);
    if (!fresh.length) return;
    drawing.last = fresh[fresh.length - 1].timeStamp;
    for (const sample of fresh) {
      const point = toLocal(sample);
      if (!point) continue;
      if (drawing.erase) eraseAt(point);
      else drawing.points.push(point);
    }
    drawLive();
  }

  function onUp(event) {
    if (!drawing || event.pointerId !== drawing.id) return;
    event.preventDefault();
    event.stopPropagation();
    const done = drawing;
    drawing = null;
    try { svg.releasePointerCapture(done.id); } catch {}
    cancelAnimationFrame(frame);
    frame = 0;
    if (done.erase) {
      if (done.hits.size) onChange(getStrokes().filter((stroke) => !done.hits.has(stroke.id)));
      return;
    }
    const stroke = createStroke(done.points, { color: INKS[getInk()] || INKS.black, size: size() });
    // The live copy stays until the saved strokes are painted.
    onChange([...getStrokes(), stroke].slice(-MAX_STROKES));
  }

  const stop = (event) => event.stopPropagation();
  // The layer lets fingers scroll (touch-action in ink.css); the pencil must
  // not, so its touches have their default (scrolling) cancelled. iPad Safari
  // marks a pencil's touches as "stylus".
  const holdPencil = (event) => {
    if ([...event.changedTouches].some((touch) => touch.touchType === "stylus")) event.preventDefault();
  };
  svg.addEventListener("touchstart", holdPencil, { passive: false });
  svg.addEventListener("touchmove", holdPencil, { passive: false });
  svg.addEventListener("pointerdown", onDown);
  svg.addEventListener("pointermove", onMove);
  svg.addEventListener("pointerup", onUp);
  svg.addEventListener("pointercancel", onUp);
  // Nothing under the layer reacts while writing: no drag, no click, no menu.
  for (const type of ["click", "dblclick", "dragstart", "mousedown"]) svg.addEventListener(type, stop);
  svg.addEventListener("dragstart", (event) => event.preventDefault());
  svg.classList.add("writing");
  return () => {
    svg.removeEventListener("pointerdown", onDown);
    svg.removeEventListener("pointermove", onMove);
    svg.removeEventListener("pointerup", onUp);
    svg.removeEventListener("pointercancel", onUp);
    svg.removeEventListener("touchstart", holdPencil);
    svg.removeEventListener("touchmove", holdPencil);
    for (const type of ["click", "dblclick", "dragstart", "mousedown"]) svg.removeEventListener(type, stop);
    svg.classList.remove("writing");
    live.remove();
  };
}

// The ink tools: three inks, two widths, the eraser, (with `selectTools`)
// box and lasso selection, undo and (when `done`) Done. `state` is
// { ink, width, tool }; tool is "pen", "eraser", "select-box" or
// "select-lasso"; `onAction("undo" | "done")`.
export function createInkBar({ state, onAction, iconBase, done = true, selectTools = false, className = "pt-ink-bar" }) {
  const bar = document.createElement("div");
  bar.className = className;
  bar.setAttribute("role", "toolbar");
  bar.setAttribute("aria-label", "Pen");
  const render = () => {
    for (const button of bar.querySelectorAll("[data-ink]")) button.setAttribute("aria-pressed", String(state.tool === "pen" && button.dataset.ink === state.ink));
    for (const button of bar.querySelectorAll("[data-width]")) button.setAttribute("aria-pressed", String(button.dataset.width === state.width));
    for (const button of bar.querySelectorAll("[data-tool]")) button.setAttribute("aria-pressed", String(state.tool === button.dataset.tool));
  };
  for (const [name, color] of Object.entries(INKS)) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "pt-ink-colour";
    button.dataset.ink = name;
    button.setAttribute("aria-label", button.title);
    const dot = document.createElement("i");
    dot.style.background = color;
    button.append(dot);
    button.addEventListener("click", () => { state.ink = name; state.tool = "pen"; render(); });
    bar.append(button);
  }
  for (const [name, label] of [["thin", "Thin"], ["thick", "Thick"]]) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `pt-ink-width ${name}`;
    button.dataset.width = name;
    button.setAttribute("aria-label", button.title);
    button.append(document.createElement("i"));
    button.addEventListener("click", () => { state.width = name; state.tool = "pen"; render(); });
    bar.append(button);
  }
  const iconButton = (icon, label, run, data = {}) => {
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("aria-label", label);
    Object.assign(button.dataset, data);
    const mask = document.createElement("span");
    mask.className = "pt-ink-icon";
    mask.style.setProperty("--icon", `url(${iconBase}${icon}.svg)`);
    button.append(mask);
    button.addEventListener("click", run);
    return button;
  };
  const toggleTool = (tool) => () => { state.tool = state.tool === tool ? "pen" : tool; render(); };
  bar.append(iconButton("eraser", "Eraser", toggleTool("eraser"), { tool: "eraser" }));
  if (selectTools) {
    bar.append(
      iconButton("square-dashed", "Select strokes with a box", toggleTool("select-box"), { tool: "select-box" }),
      iconButton("lasso", "Select strokes with a lasso", toggleTool("select-lasso"), { tool: "select-lasso" })
    );
  }
  bar.append(iconButton("rotate-ccw-clock", "Undo", () => onAction("undo")));
  if (done) {
    bar.append(Object.assign(document.createElement("button"), { type: "button", className: "pt-ink-done", textContent: "Done", onclick: () => onAction("done") }));
  }
  bar.addEventListener("pointerdown", (event) => event.stopPropagation());
  bar.addEventListener("mousedown", (event) => event.preventDefault());
  render();
  bar.renderInkState = render;
  return bar;
}
