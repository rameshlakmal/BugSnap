// Screenshot editor: annotate the captured area (arrow, shapes, highlight, pen, text, numbered
// markers, blur), then save it to the BugSnap server, which shares it like a recording.
//
// Shapes (rectangle, ellipse, line, triangle, double arrow) share one toolbar button with a menu.
// Text is edited in place (click a selected text, double-click, or Enter) and has its own style
// bar: font size, bold, text colour and background (or none).
//
// Marks are kept as data and redrawn on every change, so they stay editable: click a mark to
// select it, drag to move, drag its handles to adjust (arrow ends, box corners), double-click
// text to edit, Delete to remove. Colour and thickness apply to the selected mark. Undo/redo
// keeps whole snapshots. The saved and copied PNG is full resolution without selection marks.
import { collectEnvironment } from './recorder-core.js';

const $ = (id) => document.getElementById(id);
const I = globalThis.ScreenRecIcons || {};
document.querySelectorAll('[data-icon]').forEach((el) => (el.innerHTML = I[el.dataset.icon] || ''));

const canvas = $('canvas');
const ctx = canvas.getContext('2d');
const base = new Image();
let draft = null;
let shapes = [];
let history = [[]]; // snapshots of `shapes`
let at = 0; // position in history
let tool = 'rect';
let color = '#e5484d';
let size = 0.6;
let selected = null; // index into shapes
let action = null; // current pointer gesture

const FONT = '"Figtree", "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif';
/** Light colours get dark text on top, everything else white. Works for any #rrggbb. */
function isLight(c) {
  const m = /^#([0-9a-f]{6})$/i.exec(String(c || ''));
  if (!m) return false;
  const n = parseInt(m[1], 16);
  return 0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255) > 170;
}
const onDark = (c) => !isLight(c);
const SHAPES = ['rect', 'ellipse', 'line', 'triangle', 'darrow'];
const LINEAR = ['arrow', 'line', 'darrow']; // two end points
const BOXED = ['rect', 'ellipse', 'triangle', 'highlight', 'blur']; // four corners
// Sizes scale with the image so marks look the same on small and large captures.
// A full page screenshot can be very tall: there they are sized as for one screen of it.
const markSpan = () => {
  const m = draft?.meta;
  return m?.fullPage ? Math.max(canvas.width, Math.min(canvas.height, (m.viewport?.height || 0) * (m.scale || 1))) : Math.max(canvas.width, canvas.height);
};
const unit = () => Math.max(3, Math.round(markSpan() / 300));
// Image pixels per CSS pixel (the canvas is shown scaled to fit).
const px = () => canvas.width / Math.max(1, canvas.getBoundingClientRect().width);
const clone = (v) => JSON.parse(JSON.stringify(v));

function showError(message, canRetry = false) {
  $('alert').hidden = !message;
  $('alertText').textContent = message || '';
  $('retry').hidden = !canRetry;
}

// ---------------------------------------------------------------- geometry

const norm = (s) => ({ x: Math.min(s.x1, s.x2), y: Math.min(s.y1, s.y2), w: Math.abs(s.x2 - s.x1), h: Math.abs(s.y2 - s.y1) });

function distToSegment(p, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy || 1;
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

// Text marks: { text (may hold line breaks), x, y (centre of the first line), fontPx (image px),
// fg (text colour, or unset = automatic), bg (background, 'none', or unset = the mark colour), bold }.
// Older marks only have color + size; the helpers below give them their original look.
const fontPxOf = (s) => s.fontPx || Math.max(16, unit() * 8 * (s.size || 1));
const bgOf = (s) => (s.bg === undefined ? s.color : s.bg);
const fgOf = (s) => s.fg || (bgOf(s) === 'none' ? s.color : onDark(bgOf(s)) ? '#ffffff' : '#18181b');
const fontOf = (s, fs) => `${s.bold === false ? 500 : 700} ${fs}px ${FONT}`;

function textMetrics(s) {
  const fs = fontPxOf(s);
  const lines = String(s.text || '').split('\n');
  ctx.save();
  ctx.font = fontOf(s, fs);
  const tw = Math.max(fs * 0.5, ...lines.map((l) => ctx.measureText(l).width));
  ctx.restore();
  const padX = fs * 0.45;
  const padY = fs * 0.3;
  const lh = fs * 1.25;
  const top = s.y - (padY * 2 + lh) / 2;
  return { fs, lines, padX, padY, lh, box: { x: s.x, y: top, w: tw + padX * 2, h: padY * 2 + lh * lines.length } };
}
const textBox = (s) => textMetrics(s).box;

const numberRadius = (s) => Math.max(12, unit() * 5 * Math.sqrt(s.size || 1));

/** Handles a mark can be adjusted by (image coordinates). */
function handlesOf(s) {
  if (LINEAR.includes(s.type)) return [{ key: 'p1', x: s.x1, y: s.y1 }, { key: 'p2', x: s.x2, y: s.y2 }];
  if (BOXED.includes(s.type)) {
    const { x, y, w, h } = norm(s);
    return [
      { key: 'nw', x, y },
      { key: 'ne', x: x + w, y },
      { key: 'sw', x, y: y + h },
      { key: 'se', x: x + w, y: y + h },
    ];
  }
  return [];
}

function bounds(s) {
  if (s.type === 'pen') {
    const xs = s.points.map((p) => p[0]);
    const ys = s.points.map((p) => p[1]);
    return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
  }
  if (s.type === 'text') return textBox(s);
  if (s.type === 'number') {
    const r = numberRadius(s);
    return { x: s.x - r, y: s.y - r, w: r * 2, h: r * 2 };
  }
  return norm(s);
}

/** Topmost mark under the point, or -1. */
function hitTest(p) {
  const tol = 9 * px();
  for (let i = shapes.length - 1; i >= 0; i--) {
    const s = shapes[i];
    if (LINEAR.includes(s.type) && distToSegment(p, { x: s.x1, y: s.y1 }, { x: s.x2, y: s.y2 }) <= tol + unit()) return i;
    if (s.type === 'ellipse') {
      const { x, y, w, h } = norm(s);
      const rx = Math.max(1, w / 2);
      const ry = Math.max(1, h / 2);
      const d = Math.hypot((p.x - x - rx) / rx, (p.y - y - ry) / ry);
      if (Math.abs(d - 1) * Math.min(rx, ry) <= tol + unit()) return i;
    }
    if (s.type === 'triangle') {
      const t = trianglePoints(s);
      if ([0, 1, 2].some((k) => distToSegment(p, t[k], t[(k + 1) % 3]) <= tol + unit())) return i;
    }
    if (s.type === 'pen') {
      for (let k = 1; k < s.points.length; k++) {
        if (distToSegment(p, { x: s.points[k - 1][0], y: s.points[k - 1][1] }, { x: s.points[k][0], y: s.points[k][1] }) <= tol + unit()) return i;
      }
    }
    if (s.type === 'rect') {
      const { x, y, w, h } = norm(s);
      const nearEdge =
        p.x >= x - tol && p.x <= x + w + tol && p.y >= y - tol && p.y <= y + h + tol &&
        !(p.x > x + tol && p.x < x + w - tol && p.y > y + tol && p.y < y + h - tol);
      if (nearEdge) return i;
    }
    if (s.type === 'highlight' || s.type === 'blur' || s.type === 'text') {
      const b = bounds(s);
      if (p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h) return i;
    }
    if (s.type === 'number' && Math.hypot(p.x - s.x, p.y - s.y) <= numberRadius(s) + tol) return i;
  }
  return -1;
}

function trianglePoints(s) {
  const { x, y, w, h } = norm(s);
  return [{ x: x + w / 2, y }, { x: x + w, y: y + h }, { x, y: y + h }];
}

function handleAt(p) {
  if (selected === null) return null;
  const tol = 10 * px();
  return handlesOf(shapes[selected]).find((h) => Math.hypot(p.x - h.x, p.y - h.y) <= tol) || null;
}

// ---------------------------------------------------------------- drawing

/** The rows of a full page that are on screen (with a little around them), in image pixels. */
function rowsOnScreen() {
  const r = canvas.getBoundingClientRect();
  const k = px();
  const y = Math.max(0, Math.floor((-r.top - 100) * k));
  return { y, h: Math.max(1, Math.min(canvas.height, Math.ceil((innerHeight - r.top + 100) * k)) - y) };
}

function render({ preview = null, clean = false } = {}) {
  // Redrawing all of a very tall image on every pointer move is slow: only what is on screen is
  // drawn, and scrolling draws the rest. The export (clean) always draws everything.
  const part = !clean && $('stage').classList.contains('tall') ? rowsOnScreen() : { y: 0, h: canvas.height };
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, part.y, canvas.width, part.h);
  ctx.clip();
  ctx.clearRect(0, part.y, canvas.width, part.h);
  ctx.drawImage(base, 0, part.y, canvas.width, part.h, 0, part.y, canvas.width, part.h);
  const all = preview ? [...shapes, preview] : shapes;
  // Blur first so other marks can sit on top of a blurred area.
  for (const s of all) if (s.type === 'blur') drawBlur(s);
  for (const s of all) if (s.type !== 'blur' && !(editing && s === editing.shape)) drawShape(s);
  if (!clean && !editing && selected !== null && shapes[selected]) drawSelection(shapes[selected]);
  ctx.restore();
  if (!clean) updateTextBar();
}

const blurTiles = new Map();

function drawBlur(s) {
  const { x, y, w, h } = norm(s);
  if (w < 2 || h < 2) return;
  // Pixelate: shrink the region then draw it back up without smoothing.
  const block = Math.max(8, Math.round(markSpan() / 110));
  const tw = Math.max(1, Math.round(w / block));
  const th = Math.max(1, Math.round(h / block));
  // The small pixelated copy is kept per area: redraws (every pointer move while dragging any
  // mark) reuse it instead of shrinking the image again.
  const key = `${base.src.length}:${x},${y},${w},${h},${tw},${th}`;
  let tmp = blurTiles.get(key);
  if (!tmp) {
    tmp = new OffscreenCanvas(tw, th);
    tmp.getContext('2d').drawImage(base, x, y, w, h, 0, 0, tw, th);
    blurTiles.set(key, tmp);
    if (blurTiles.size > 24) blurTiles.delete(blurTiles.keys().next().value); // forget the oldest
  }
  ctx.save();
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(tmp, 0, 0, tw, th, x, y, w, h);
  ctx.restore();
}

function drawShape(s) {
  const u = unit();
  const k = s.size || 1;
  ctx.save();
  ctx.strokeStyle = s.color;
  ctx.fillStyle = s.color;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  if (LINEAR.includes(s.type)) {
    const dx = s.x2 - s.x1;
    const dy = s.y2 - s.y1;
    const len = Math.hypot(dx, dy);
    if (len < 2) return ctx.restore();
    const lw = u * 1.6 * k;
    const head = s.type === 'line' ? 0 : Math.min(len * (s.type === 'darrow' ? 0.35 : 0.5), lw * 3.6 + u * 2);
    const ang = Math.atan2(dy, dx);
    const tip = (x, y, a) => {
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x - head * Math.cos(a - Math.PI / 7), y - head * Math.sin(a - Math.PI / 7));
      ctx.lineTo(x - head * Math.cos(a + Math.PI / 7), y - head * Math.sin(a + Math.PI / 7));
      ctx.closePath();
      ctx.fill();
    };
    ctx.shadowColor = 'rgb(0 0 0 / 0.25)';
    ctx.shadowBlur = u * 1.5;
    ctx.lineWidth = lw;
    const back = head * 0.6;
    const startBack = s.type === 'darrow' ? back : 0;
    ctx.beginPath();
    ctx.moveTo(s.x1 + Math.cos(ang) * startBack, s.y1 + Math.sin(ang) * startBack);
    ctx.lineTo(s.x2 - Math.cos(ang) * back, s.y2 - Math.sin(ang) * back);
    ctx.stroke();
    if (head) tip(s.x2, s.y2, ang);
    if (head && s.type === 'darrow') tip(s.x1, s.y1, ang + Math.PI);
  } else if (s.type === 'ellipse' || s.type === 'triangle') {
    const { x, y, w, h } = norm(s);
    ctx.lineWidth = u * 1.4 * k;
    ctx.shadowColor = 'rgb(0 0 0 / 0.2)';
    ctx.shadowBlur = u;
    ctx.beginPath();
    if (s.type === 'ellipse') ctx.ellipse(x + w / 2, y + h / 2, Math.max(1, w / 2), Math.max(1, h / 2), 0, 0, Math.PI * 2);
    else {
      const [a, b, c] = trianglePoints(s);
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.lineTo(c.x, c.y);
      ctx.closePath();
    }
    ctx.stroke();
  } else if (s.type === 'rect') {
    const { x, y, w, h } = norm(s);
    ctx.lineWidth = u * 1.4 * k;
    ctx.shadowColor = 'rgb(0 0 0 / 0.2)';
    ctx.shadowBlur = u;
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, u * 2);
    ctx.stroke();
  } else if (s.type === 'highlight') {
    const { x, y, w, h } = norm(s);
    ctx.globalAlpha = 0.3;
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, u);
    ctx.fill();
  } else if (s.type === 'pen') {
    if (s.points.length < 2) return ctx.restore();
    ctx.lineWidth = u * 1.3 * k;
    ctx.beginPath();
    ctx.moveTo(s.points[0][0], s.points[0][1]);
    for (let i = 1; i < s.points.length - 1; i++) {
      const [x, y] = s.points[i];
      const [nx, ny] = s.points[i + 1];
      ctx.quadraticCurveTo(x, y, (x + nx) / 2, (y + ny) / 2);
    }
    const last = s.points[s.points.length - 1];
    ctx.lineTo(last[0], last[1]);
    ctx.stroke();
  } else if (s.type === 'text') {
    const m = textMetrics(s);
    const bg = bgOf(s);
    const fg = fgOf(s);
    ctx.font = fontOf(s, m.fs);
    if (bg !== 'none') {
      ctx.fillStyle = bg;
      ctx.shadowColor = 'rgb(0 0 0 / 0.2)';
      ctx.shadowBlur = u * 2;
      ctx.beginPath();
      ctx.roundRect(m.box.x, m.box.y, m.box.w, m.box.h, m.fs * 0.3);
      ctx.fill();
      ctx.shadowBlur = 0;
    } else {
      // No background: a soft halo keeps the text readable on any screenshot.
      ctx.lineWidth = Math.max(2, m.fs * 0.16);
      ctx.strokeStyle = isLight(fg) ? 'rgb(0 0 0 / 0.55)' : 'rgb(255 255 255 / 0.9)';
    }
    ctx.fillStyle = fg;
    ctx.textBaseline = 'middle';
    m.lines.forEach((line, i) => {
      const ty = m.box.y + m.padY + m.lh * (i + 0.5) + m.fs * 0.04;
      if (bg === 'none') ctx.strokeText(line, s.x + m.padX, ty);
      ctx.fillText(line, s.x + m.padX, ty);
    });
  } else if (s.type === 'number') {
    const r = numberRadius(s);
    ctx.shadowColor = 'rgb(0 0 0 / 0.25)';
    ctx.shadowBlur = u * 2;
    ctx.beginPath();
    ctx.arc(s.x, s.y, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.lineWidth = Math.max(2, u * 0.8);
    ctx.strokeStyle = '#ffffff';
    ctx.stroke();
    ctx.fillStyle = onDark(s.color) ? '#ffffff' : '#18181b';
    ctx.font = `700 ${r * 1.1}px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(s.n), s.x, s.y + r * 0.06);
  }
  ctx.restore();
}

/** Dashed outline and round handles around the selected mark (never in the export). */
function drawSelection(s) {
  const p = px();
  const b = bounds(s);
  const pad = 6 * p;
  ctx.save();
  ctx.lineWidth = 1.5 * p;
  ctx.setLineDash([5 * p, 4 * p]);
  ctx.strokeStyle = '#18181b';
  if (!LINEAR.includes(s.type)) ctx.strokeRect(b.x - pad, b.y - pad, b.w + pad * 2, b.h + pad * 2);
  ctx.setLineDash([]);
  for (const h of handlesOf(s)) {
    ctx.beginPath();
    ctx.arc(h.x, h.y, 6.5 * p, 0, Math.PI * 2);
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.lineWidth = 2 * p;
    ctx.strokeStyle = '#18181b';
    ctx.stroke();
  }
  ctx.restore();
}

// ---------------------------------------------------------------- history

let pushHistory = function () {
  history = history.slice(0, at + 1);
  history.push(clone(shapes));
  if (history.length > 100) history.shift();
  at = history.length - 1;
  updateHistory();
};

function restore(i) {
  at = i;
  shapes = clone(history[at]);
  selected = null;
  updateHistory();
  render();
  marksChanged(); // undo and redo are changes to save too
}

function updateHistory() {
  $('undo').disabled = at === 0;
  $('redo').disabled = at >= history.length - 1;
  $('clear').disabled = !shapes.length;
}

const undo = () => at > 0 && restore(at - 1);
const redo = () => at < history.length - 1 && restore(at + 1);

function select(i) {
  selected = i;
  if (i !== null && shapes[i]) {
    // Show the selected mark's colour and thickness in the toolbar.
    const s = shapes[i];
    paintColor(s.type === 'text' ? (bgOf(s) !== 'none' ? bgOf(s) : fgOf(s)) : s.color);
    paintSize(shapes[i].size || 1);
  }
  render();
}

function removeSelected() {
  if (selected === null) return;
  shapes.splice(selected, 1);
  renumber();
  selected = null;
  pushHistory();
  render();
}

/** Keep numbered markers 1, 2, 3… after one is deleted. */
function renumber() {
  let n = 0;
  for (const s of shapes) if (s.type === 'number') s.n = ++n;
}

// ---------------------------------------------------------------- pointer

function toImage(e) {
  const r = canvas.getBoundingClientRect();
  return { x: ((e.clientX - r.left) / r.width) * canvas.width, y: ((e.clientY - r.top) / r.height) * canvas.height };
}

function moveShape(s, dx, dy) {
  if ('x1' in s) {
    s.x1 += dx;
    s.x2 += dx;
    s.y1 += dy;
    s.y2 += dy;
  } else if (s.type === 'pen') {
    s.points = s.points.map(([x, y]) => [x + dx, y + dy]);
  } else {
    s.x += dx;
    s.y += dy;
  }
}

function adjustShape(s, key, p) {
  if (key === 'p1') Object.assign(s, { x1: p.x, y1: p.y });
  else if (key === 'p2') Object.assign(s, { x2: p.x, y2: p.y });
  else {
    // Corner handles: move that corner, keep the opposite one.
    const b = norm(s);
    const left = key.includes('w') ? p.x : b.x;
    const right = key.includes('e') ? p.x : b.x + b.w;
    const top = key.includes('n') ? p.y : b.y;
    const bottom = key.includes('s') ? p.y : b.y + b.h;
    Object.assign(s, { x1: left, y1: top, x2: right, y2: bottom });
  }
}

canvas.addEventListener('pointerdown', (e) => {
  if (!draft || e.button !== 0) return;
  const p = toImage(e);

  // 1. A handle of the selected mark: adjust it.
  const handle = handleAt(p);
  if (handle) {
    canvas.setPointerCapture(e.pointerId);
    action = { kind: 'adjust', key: handle.key, changed: false };
    canvas.classList.add('dragging');
    return;
  }
  // 2. An existing mark: select it and get ready to move it.
  const hit = hitTest(p);
  if (hit !== -1) {
    // A text that is already selected, or any text with the Text tool: edit it on release.
    const editOnClick = shapes[hit].type === 'text' && (hit === selected || tool === 'text');
    canvas.setPointerCapture(e.pointerId);
    select(hit);
    action = { kind: 'move', last: p, changed: false, editOnClick };
    canvas.classList.add('dragging');
    return;
  }
  // 3. Empty space: draw with the current tool.
  select(null);
  if (tool === 'text') return startText(p);
  if (tool === 'number') {
    const n = shapes.filter((s) => s.type === 'number').length + 1;
    shapes.push({ type: 'number', x: p.x, y: p.y, n, color, size });
    pushHistory();
    return select(shapes.length - 1);
  }
  canvas.setPointerCapture(e.pointerId);
  const shape = tool === 'pen' ? { type: 'pen', points: [[p.x, p.y]], color, size } : { type: tool, x1: p.x, y1: p.y, x2: p.x, y2: p.y, color, size };
  action = { kind: 'draw', shape };
});

canvas.addEventListener('pointermove', (e) => {
  const p = toImage(e);
  if (!action) {
    // Hover feedback: move cursor over marks, grab cursor over handles.
    canvas.classList.toggle('over-handle', Boolean(handleAt(p)));
    canvas.classList.toggle('over-shape', !handleAt(p) && hitTest(p) !== -1);
    return;
  }
  if (action.kind === 'draw') {
    const s = action.shape;
    if (s.type === 'pen') s.points.push([p.x, p.y]);
    else Object.assign(s, { x2: p.x, y2: p.y });
    render({ preview: s });
  } else if (action.kind === 'move') {
    moveShape(shapes[selected], p.x - action.last.x, p.y - action.last.y);
    action.last = p;
    action.changed = true;
    render();
  } else if (action.kind === 'adjust') {
    adjustShape(shapes[selected], action.key, p);
    action.changed = true;
    render();
  }
});

function endPointer() {
  if (!action) return;
  const a = action;
  action = null;
  canvas.classList.remove('dragging');
  if (a.kind === 'draw') {
    const s = a.shape;
    const tiny = s.type === 'pen' ? s.points.length < 2 : Math.hypot(s.x2 - s.x1, s.y2 - s.y1) < 4;
    if (tiny) return render();
    shapes.push(s);
    pushHistory();
    select(shapes.length - 1); // ready to adjust straight away
  } else if (a.changed) {
    pushHistory();
  } else if (a.editOnClick && selected !== null) {
    startText(null, selected);
  }
  updateTextBar();
}
canvas.addEventListener('pointerup', endPointer);
canvas.addEventListener('pointercancel', endPointer);

canvas.addEventListener('dblclick', (e) => {
  const hit = hitTest(toImage(e));
  if (hit !== -1 && shapes[hit].type === 'text' && !editing) startText(null, hit);
});

// ---------------------------------------------------------------- text editing

const FS_STEPS = [10, 12, 14, 16, 18, 20, 24, 28, 32, 40, 48, 56, 64, 72, 96];
const SWATCHES = ['#e5484d', '#f5a524', '#16a34a', '#2563eb', '#8e4ec6', '#18181b', '#71717a', '#ffffff'];
const SWATCH_NAMES = ['Red', 'Amber', 'Green', 'Blue', 'Purple', 'Black', 'Grey', 'White'];
// Font sizes are shown in page pixels (a 2x screen captures twice the pixels).
const pageScale = () => draft?.meta?.scale || 1;
let editing = null; // { index (null for a new text), shape, before }
let lastTextStyle = null; // new texts start with the style used last

/** The text box on screen (CSS px) for a text mark. */
function screenBox(s) {
  const r = canvas.getBoundingClientRect();
  const k = px();
  const m = textMetrics(s);
  return { left: r.left + m.box.x / k, top: r.top + m.box.y / k, width: m.box.w / k, height: m.box.h / k, m, k };
}

/** Lay the textarea exactly over the text, same font, size and colours, so editing looks like the result. */
function placeEditor() {
  if (!editing) return;
  const s = editing.shape;
  const input = $('textInput');
  const { left, top, m, k } = screenBox({ ...s, text: input.value || ' ' });
  const bg = bgOf(s);
  const fg = fgOf(s);
  Object.assign(input.style, {
    left: `${left}px`,
    top: `${top}px`,
    width: `${(m.box.w + m.fs) / k}px`,
    height: `${m.box.h / k}px`,
    font: fontOf(s, m.fs / k),
    lineHeight: `${m.lh / k}px`,
    padding: `${m.padY / k}px ${m.padX / k}px`,
    borderRadius: `${(m.fs * 0.3) / k}px`,
    color: fg,
    background: bg === 'none' ? 'transparent' : bg,
    textShadow: bg === 'none' ? `0 0 ${Math.max(2, m.fs * 0.08) / k}px ${isLight(fg) ? 'rgb(0 0 0 / .8)' : '#fff'}` : 'none',
  });
}

/** Start editing a text: `editIndex` for an existing one, or a new text at image point `p`. */
function startText(p, editIndex = null) {
  if (editing) return;
  const input = $('textInput');
  const shape =
    editIndex !== null
      ? shapes[editIndex]
      : { type: 'text', x: p.x, y: p.y, text: '', color, size, fontPx: fontPxOf({ size }), bold: true, bg: color, ...(lastTextStyle || {}) };
  editing = { index: editIndex, shape, before: clone(shape) };
  selected = editIndex;
  input.value = shape.text || '';
  input.hidden = false;
  placeEditor();
  render();
  setTimeout(() => {
    input.focus();
    input.select();
  }, 0);
}

function finishText(keep) {
  if (!editing) return;
  const { index, shape, before } = editing;
  const input = $('textInput');
  const text = input.value.replace(/\s+$/, '');
  editing = null;
  input.hidden = true;
  closeSwatches();
  if (index === null) {
    if (keep && text.trim()) {
      shapes.push({ ...shape, text });
      pushHistory();
      select(shapes.length - 1);
    } else render();
    return;
  }
  if (!keep) {
    // Esc: drop the style changes made while editing too.
    for (const key of Object.keys(shape)) if (!(key in before)) delete shape[key];
    Object.assign(shape, before);
    return select(index);
  }
  if (!text.trim()) {
    selected = index;
    return removeSelected();
  }
  shape.text = text;
  if (JSON.stringify(shape) !== JSON.stringify(before)) pushHistory();
  select(index);
}

$('textInput').addEventListener('input', placeEditor);
$('textInput').addEventListener('keydown', (e) => {
  e.stopPropagation();
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    finishText(true); // Shift+Enter adds a line
  } else if (e.key === 'Escape') {
    e.preventDefault();
    finishText(false);
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') {
    e.preventDefault();
    styleText({ bold: textTarget().bold === false });
  }
});
// Clicking the style bar keeps the text in edit mode; clicking anywhere else finishes it.
$('textInput').addEventListener('blur', (e) => {
  if ($('textBar').contains(e.relatedTarget)) return;
  setTimeout(() => {
    if (editing && document.activeElement !== $('textInput') && !$('textBar').contains(document.activeElement)) finishText(true);
  }, 0);
});

/** The text the style bar acts on: the one being edited, else the selected one. */
function textTarget() {
  if (editing) return editing.shape;
  const s = selected !== null ? shapes[selected] : null;
  return s && s.type === 'text' ? s : null;
}

function styleText(patch) {
  const s = textTarget();
  if (!s) return;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete s[key];
    else s[key] = value;
  }
  if (s.bg && s.bg !== 'none') s.color = s.bg; // keep the old field meaningful
  lastTextStyle = { bg: bgOf(s), bold: s.bold !== false, fontPx: s.fontPx, ...(s.fg ? { fg: s.fg } : {}) };
  if (editing) {
    placeEditor();
    render();
    $('textInput').focus();
  } else {
    pushHistory();
    render();
  }
}

function stepFont(dir) {
  const s = textTarget();
  if (!s) return;
  const scale = pageScale();
  const now = fontPxOf(s) / scale;
  const next = dir > 0 ? FS_STEPS.find((v) => v > now + 0.5) || FS_STEPS.at(-1) : [...FS_STEPS].reverse().find((v) => v < now - 0.5) || FS_STEPS[0];
  styleText({ fontPx: Math.round(next * scale) });
}

function updateTextBar() {
  const bar = $('textBar');
  const s = textTarget();
  if (!s || (action && !editing)) {
    bar.hidden = true;
    closeSwatches();
    return;
  }
  bar.hidden = false;
  $('fsVal').textContent = Math.round(fontPxOf(s) / pageScale());
  $('boldBtn').setAttribute('aria-pressed', String(s.bold !== false));
  $('fgChip').style.setProperty('--c', fgOf(s));
  const bg = bgOf(s);
  $('bgChip').classList.toggle('none', bg === 'none');
  $('bgChip').style.setProperty('--c', bg === 'none' ? 'transparent' : bg);
  $('textEdit').hidden = !!editing;
  // Above the text, or below it when there is no room; always inside the window.
  const box = screenBox(editing ? { ...s, text: $('textInput').value || ' ' } : s);
  const bw = bar.offsetWidth;
  const bh = bar.offsetHeight;
  let top = box.top - bh - 12;
  if (top < 8) top = box.top + box.height + 12;
  const left = Math.max(8, Math.min(innerWidth - bw - 8, box.left));
  bar.style.left = `${left}px`;
  bar.style.top = `${Math.min(innerHeight - bh - 8, top)}px`;
}

let swatchFor = null;
function closeSwatches() {
  $('swatches').hidden = true;
  swatchFor = null;
}
function openSwatches(kind, anchor) {
  if (swatchFor === kind) return closeSwatches();
  const s = textTarget();
  if (!s) return;
  swatchFor = kind;
  const current = String(kind === 'fg' ? fgOf(s) : bgOf(s)).toLowerCase();
  const box = $('swatches');
  box.replaceChildren();
  const add = (value, label) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'sw';
    b.dataset.tip = label;
    b.setAttribute('aria-label', label);
    if (value === 'none') {
      b.classList.add('none');
      b.innerHTML = `<span class="icon">${I.prohibit || ''}</span>`;
    } else b.style.setProperty('--c', value);
    b.classList.toggle('on', current === value);
    b.addEventListener('click', () => {
      styleText(kind === 'fg' ? { fg: value } : { bg: value });
      closeSwatches();
    });
    box.append(b);
  };
  SWATCHES.forEach((c, i) => add(c, SWATCH_NAMES[i]));
  if (kind === 'bg') add('none', 'No background');
  // Any other colour.
  const custom = document.createElement('label');
  custom.className = 'sw';
  custom.dataset.tip = 'Custom colour';
  const picker = document.createElement('input');
  picker.type = 'color';
  picker.setAttribute('aria-label', 'Custom colour');
  picker.value = /^#[0-9a-f]{6}$/.test(current) ? current : '#e5484d';
  picker.addEventListener('input', () => styleText(kind === 'fg' ? { fg: picker.value } : { bg: picker.value }));
  picker.addEventListener('change', closeSwatches);
  custom.append(picker);
  box.append(custom);
  box.hidden = false;
  box.style.left = `${Math.max(0, anchor.offsetLeft - 8)}px`;
}

// Buttons in the bar must not take focus away from the text being edited.
$('textBar').addEventListener('mousedown', (e) => {
  if (!(e.target instanceof HTMLInputElement)) e.preventDefault();
});
$('fsDown').addEventListener('click', () => stepFont(-1));
$('fsUp').addEventListener('click', () => stepFont(1));
$('boldBtn').addEventListener('click', () => textTarget() && styleText({ bold: textTarget().bold === false }));
$('fgBtn').addEventListener('click', () => openSwatches('fg', $('fgBtn')));
$('bgBtn').addEventListener('click', () => openSwatches('bg', $('bgBtn')));
$('textEdit').addEventListener('click', () => selected !== null && startText(null, selected));
$('textDel').addEventListener('click', () => {
  if (editing) {
    const i = editing.index;
    finishText(false);
    if (i === null) return;
    selected = i;
  }
  removeSelected();
});
addEventListener('resize', () => {
  if (draft && $('stage').classList.contains('tall')) render();
  placeEditor();
  updateTextBar();
});
let scrollDraw = 0;
$('stage').addEventListener('scroll', () => {
  if ($('stage').classList.contains('tall') && !scrollDraw) {
    scrollDraw = requestAnimationFrame(() => {
      scrollDraw = 0;
      render(action?.kind === 'draw' ? { preview: action.shape } : {});
    });
  }
  placeEditor();
  updateTextBar();
});

// ---------------------------------------------------------------- toolbar

const SHAPE_ICONS = { rect: 'square', ellipse: 'circle', line: 'line-segment', triangle: 'triangle', darrow: 'arrows-left-right' };
const SHAPE_NAMES = { rect: 'Rectangle', ellipse: 'Ellipse', line: 'Line', triangle: 'Triangle', darrow: 'Double arrow' };
let lastShape = 'rect';

function setTool(name) {
  tool = name;
  if (SHAPES.includes(name)) {
    // The shapes button shows (and stands for) the shape picked last.
    lastShape = name;
    $('shapeBtn').dataset.tool = name;
    $('shapeBtn').dataset.tip = `${SHAPE_NAMES[name]} · click again for more shapes`;
    $('shapeIcon').innerHTML = I[SHAPE_ICONS[name]] || '';
    document.querySelectorAll('[data-shape]').forEach((b) => {
      b.classList.toggle('on', b.dataset.shape === name);
      b.setAttribute('aria-checked', String(b.dataset.shape === name));
    });
  }
  document.querySelectorAll('[data-tool]').forEach((b) => b.classList.toggle('on', b.dataset.tool === name));
  canvas.classList.toggle('text-mode', name === 'text');
}

function toggleShapeMenu(open = $('shapeMenu').hidden) {
  $('shapeMenu').hidden = !open;
  $('shapeBtn').setAttribute('aria-expanded', String(open));
}
$('shapeBtn').addEventListener('click', (e) => {
  // First click picks the shape tool; clicking it again (or the little arrow) opens the menu.
  const onCaret = !!e.target.closest('.caret');
  if (!SHAPES.includes(tool)) {
    setTool(lastShape);
    if (!onCaret) return;
  }
  toggleShapeMenu();
});
document.querySelectorAll('[data-shape]').forEach((b) =>
  b.addEventListener('click', () => {
    setTool(b.dataset.shape);
    toggleShapeMenu(false);
  }),
);
/** Colour + thickness live in one popover next to the rail. */
function toggleStylePop(open = $('stylePop').hidden) {
  $('stylePop').hidden = !open;
  $('styleBtn').setAttribute('aria-expanded', String(open));
  $('styleBtn').classList.toggle('open', open);
}
$('styleBtn').addEventListener('click', () => toggleStylePop());

/** Header "More" menu: download and theme. */
function toggleMoreMenu(open = $('moreMenu').hidden) {
  $('moreMenu').hidden = !open;
  $('moreBtn').setAttribute('aria-expanded', String(open));
}
$('moreBtn').addEventListener('click', () => toggleMoreMenu());
$('moreMenu').addEventListener('click', (e) => {
  // Download closes the menu; the theme item stays open so it can be clicked through.
  if (e.target.closest('#download')) setTimeout(() => toggleMoreMenu(false), 0);
});

document.addEventListener('pointerdown', (e) => {
  if (!$('shapePick').contains(e.target)) toggleShapeMenu(false);
  if (!$('stylePick').contains(e.target)) toggleStylePop(false);
  if (!e.target.closest('.menu-wrap')) toggleMoreMenu(false);
  if (!$('textBar').contains(e.target)) closeSwatches();
});

function paintColor(c) {
  document.querySelectorAll('[data-color]').forEach((x) => x.classList.toggle('on', x.dataset.color === c));
  $('styleBtn').style.setProperty('--c', c);
}
function paintSize(v) {
  document.querySelectorAll('[data-size]').forEach((x) => x.classList.toggle('on', Number(x.dataset.size) === v));
  $('styleBtn').style.setProperty('--w', `${Math.round(1 + v * 2.2)}px`);
}
paintColor(color);
paintSize(size);
// Tool tips sit beside the rail, or above it when it becomes a bottom bar on narrow windows.
const narrow = matchMedia('(max-width: 640px)');
const tipSide = () => (document.querySelector('.rail').dataset.tipSide = narrow.matches ? '' : 'right');
tipSide();
narrow.addEventListener('change', tipSide);

/** Colour/thickness: the default for new marks, and applied to the selected mark. */
function applyToSelected(patch) {
  if (selected === null || !shapes[selected]) return;
  const s = shapes[selected];
  if (Object.entries(patch).every(([k, v]) => s[k] === v)) return;
  Object.assign(s, patch);
  pushHistory();
  render();
}

document.querySelectorAll('[data-tool]').forEach((b) => b.addEventListener('click', () => setTool(b.dataset.tool)));
document.querySelectorAll('[data-color]').forEach((b) =>
  b.addEventListener('click', () => {
    color = b.dataset.color;
    paintColor(color);
    // A text takes it as its background (or as the text colour when it has no background).
    const t = textTarget();
    if (t) return styleText(bgOf(t) === 'none' ? { fg: color } : { bg: color, fg: undefined });
    applyToSelected({ color });
  }),
);
document.querySelectorAll('[data-size]').forEach((b) =>
  b.addEventListener('click', () => {
    size = Number(b.dataset.size);
    paintSize(size);
    applyToSelected({ size });
  }),
);
const SIZES = [0.6, 1, 1.6, 2.4];
function stepSize(dir) {
  if (textTarget()) return stepFont(dir);
  const i = Math.max(0, Math.min(SIZES.length - 1, SIZES.indexOf(size) + dir));
  size = SIZES[i];
  paintSize(size);
  applyToSelected({ size });
}

$('undo').addEventListener('click', undo);
$('redo').addEventListener('click', redo);
$('clear').addEventListener('click', () => {
  toggleStylePop(false);
  if (!shapes.length) return;
  shapes = [];
  selected = null;
  pushHistory();
  render();
});

const KEYS = { a: 'arrow', r: 'rect', e: 'ellipse', l: 'line', g: 'triangle', d: 'darrow', h: 'highlight', p: 'pen', t: 'text', n: 'number', b: 'blur' };
document.addEventListener('keydown', (e) => {
  const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;
  const k = e.key.toLowerCase();
  const mod = e.ctrlKey || e.metaKey;
  // Ctrl+C copies the annotated image, unless text is selected somewhere.
  if (mod && k === 'c' && !(typing && e.target.selectionStart !== e.target.selectionEnd) && !String(window.getSelection())) {
    if (draft) {
      e.preventDefault();
      copyImage();
    }
    return;
  }
  if (typing) return;
  if (mod && k === 'z') {
    e.preventDefault();
    e.shiftKey ? redo() : undo();
  } else if (mod && k === 'y') {
    e.preventDefault();
    redo();
  } else if (e.key === 'Enter' && textTarget()) {
    e.preventDefault();
    startText(null, selected);
  } else if (mod && k === 'b' && textTarget()) {
    e.preventDefault();
    styleText({ bold: textTarget().bold === false });
  } else if ((e.key === 'Delete' || e.key === 'Backspace') && selected !== null) {
    e.preventDefault();
    removeSelected();
  } else if (e.key === 'Escape' && (!$('stylePop').hidden || !$('shapeMenu').hidden || !$('moreMenu').hidden)) {
    toggleStylePop(false);
    toggleShapeMenu(false);
    toggleMoreMenu(false);
  } else if (e.key === 'Escape' && selected !== null) {
    select(null);
  } else if (e.key === 'Escape' && embedded) {
    closeSnap();
  } else if (e.key === '[') {
    stepSize(-1);
  } else if (e.key === ']') {
    stepSize(1);
  } else if (selected !== null && e.key.startsWith('Arrow')) {
    // Nudge the selected mark: 1 px, or 10 px with Shift.
    e.preventDefault();
    const d = (e.shiftKey ? 10 : 1) * px();
    moveShape(shapes[selected], e.key === 'ArrowLeft' ? -d : e.key === 'ArrowRight' ? d : 0, e.key === 'ArrowUp' ? -d : e.key === 'ArrowDown' ? d : 0);
    render();
    clearTimeout(nudgeTimer);
    nudgeTimer = setTimeout(pushHistory, 400);
  } else if (!mod && !e.altKey && KEYS[k]) {
    setTool(KEYS[k]);
  }
});
let nudgeTimer;

document.querySelectorAll('[data-kind]').forEach((b) =>
  b.addEventListener('click', () => document.querySelectorAll('[data-kind]').forEach((x) => x.classList.toggle('on', x === b))),
);

// ---------------------------------------------------------------- export, copy, save

/** Full-resolution PNG of the image with its marks, without selection outlines. */
function exportBlob() {
  render({ clean: true });
  return new Promise((resolve) =>
    canvas.toBlob((blob) => {
      render();
      resolve(blob);
    }, 'image/png'),
  );
}

let toastTimer;
function toast(text, ok = true, ms = 1800) {
  const t = $('toast');
  $('toastText').textContent = text;
  const ic = t.querySelector('.icon');
  ic.innerHTML = I[ok ? 'check' : 'warning-circle'] || '';
  t.classList.toggle('bad', !ok);
  t.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('on'), ms);
}

let copyTimer;
async function copyImage() {
  const btn = $('copyImage');
  const label = btn.querySelector('.label');
  btn.classList.remove('copied', 'failed');
  void btn.offsetWidth; // restart the animation on repeated copies
  try {
    // The write starts now, with the image still being made: browsers that only allow copying
    // right after a click (Brave, Safari) would refuse a write that waits for a large image.
    window.focus();
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': exportBlob() })]);
    btn.classList.add('copied');
    label.textContent = 'Copied';
    toast('Image copied. Paste it anywhere.');
  } catch (err) {
    console.warn('[BugSnap] copy image failed:', err);
    btn.classList.add('failed');
    label.textContent = "Couldn't copy";
    const why = /focus/i.test(err?.message || '')
      ? 'Click the image first, then copy again.'
      : /permission|policy|denied|allowed/i.test(err?.message || '')
        ? 'This website blocks copying from the dialog. Use Download, or open the editor in its own tab.'
        : 'Try Download instead.';
    toast(`Couldn't copy the image. ${why}`, false);
  }
  clearTimeout(copyTimer);
  copyTimer = setTimeout(() => {
    btn.classList.remove('copied', 'failed');
    label.textContent = 'Copy';
  }, 1800);
}
$('copyImage').addEventListener('click', copyImage);

$('download').addEventListener('click', async (e) => {
  if ($('download').dataset.ready) return;
  e.preventDefault();
  const url = URL.createObjectURL(await exportBlob());
  const a = $('download');
  a.href = url;
  a.download = `${($('title').value || 'screenshot').replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 60) || 'screenshot'}.png`;
  a.dataset.ready = '1';
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(url);
    delete a.dataset.ready;
  }, 1000);
});

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;opacity:0';
    document.body.append(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    ta.remove();
    return ok;
  }
}

// ---------------------------------------------------------------- autosave
// A new capture is saved the moment the editor opens, so it is always in Recordings even if
// this tab is closed. Every change (marks, title, description) saves again a moment later.

let server = null; // { url, auth }
// Where background.js leaves a new capture's image (see putSnapImage there).
const SNAP_CACHE = 'bugsnap-snap';
const SNAP_DRAFT_URL = 'https://bugsnap.invalid/draft';
let rid = null; // the screenshot's id on the server
let viewerUrl = null;
let shareUrl = null;
let saveTimer = null;
let saving = null; // promise of the save in progress
let dirty = false;
// Every change to the marks counts up; a save with nothing new is skipped (each one re-encodes
// and uploads the whole PNG, and the server then rebuilds the thumbnail and updates the bucket).
let version = 0;
let savedVersion = 0;

function marksChanged() {
  version++;
  scheduleSave();
}

async function settings() {
  const { settings: s } = await chrome.storage.local.get('settings');
  return { serverUrl: 'http://localhost:4800', uploadToken: '', reporterName: '', captureLocation: false, ...(s || {}) };
}

async function call(method, pathPart, body, headers = {}) {
  let res;
  try {
    res = await fetch(`${server.url}${pathPart}`, { method, body, headers: { ...server.auth, ...headers } });
  } catch {
    throw new Error(`Can't reach the server (${server.url}). Is it running?`);
  }
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out.error || `Server answered ${res.status}`);
  return out;
}

function setState(state, text) {
  $('saveState').dataset.state = state;
  $('saveText').textContent = text;
}

const kindNow = () => document.querySelector('[data-kind].on')?.dataset.kind || 'bug';

/** Save the image (with marks), the marks themselves, and the details. */
async function saveNow({ publishNow = false } = {}) {
  if (!rid) return;
  clearTimeout(saveTimer);
  saveTimer = null;
  if (saving) {
    dirty = true;
    return saving;
  }
  dirty = false;
  if (version === savedVersion) return setState('saved', 'All changes saved');
  const v = version;
  setState('saving', 'Saving…');
  showError('');
  saving = (async () => {
    try {
      const marks = JSON.stringify({ shapes });
      await Promise.all([
        exportBlob().then((png) => call('PUT', `/api/recordings/${rid}/image`, png, { 'Content-Type': 'image/png' })),
        call('PUT', `/api/recordings/${rid}/annotations`, marks, { 'Content-Type': 'application/json' }),
      ]);
      // Title, description and type are edited in the panel on the right (saved by the server).
      await call('POST', `/api/recordings/${rid}/finalize-shot${publishNow ? '?now=1' : ''}`, JSON.stringify({
        width: canvas.width,
        height: canvas.height,
      }), { 'Content-Type': 'application/json' });
      savedVersion = Math.max(savedVersion, v);
      setState('saved', 'All changes saved');
    } catch (err) {
      setState('error', "Couldn't save");
      showError(err.message, true);
    } finally {
      saving = null;
      if (dirty) scheduleSave();
    }
  })();
  return saving;
}

function scheduleSave() {
  if (!rid) return;
  setState('saving', 'Saving…');
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveNow();
  }, 1200);
}

/** First save of a new capture: create it on the server and reserve its share link. */
async function createOnServer() {
  const s = await settings();
  const title = $('title').value.trim() || draft.meta.title || 'Screenshot';
  // The location lookup can take seconds: it is added after the share panel is up.
  const envNow = collectEnvironment({ captureLocation: false }).catch(() => ({}));
  const original = fetch(draft.image).then((r) => r.blob());
  const created = await call('POST', '/api/recordings', JSON.stringify({ meta: { ...draft.meta, title, reporter: s.reporterName || undefined } }), { 'Content-Type': 'application/json' });
  rid = created.id;
  viewerUrl = created.viewerUrl;
  // Keep the unmarked capture so marks stay editable later (it never leaves this computer).
  // Both uploads at once; with no marks yet the shared image is the capture itself.
  const shotVersion = version; // marks added from here on are saved by the autosave
  const [env] = await Promise.all([
    envNow,
    original.then((blob) => call('PUT', `/api/recordings/${rid}/original`, blob, { 'Content-Type': 'image/png' })),
    (shapes.length ? exportBlob() : original).then((blob) => call('PUT', `/api/recordings/${rid}/image`, blob, { 'Content-Type': 'image/png' })),
  ]);
  await call('POST', `/api/recordings/${rid}/finalize-shot?now=1`, JSON.stringify({
    title,
    description: $('desc').value,
    kind: kindNow(),
    width: canvas.width,
    height: canvas.height,
    env,
  }), { 'Content-Type': 'application/json' });
  savedVersion = shotVersion;
  await chrome.storage.session.remove('snapDraft');
  await caches.open(SNAP_CACHE).then((c) => c.delete(SNAP_DRAFT_URL)).catch(() => {});
  // From now on this tab edits that screenshot (reloading keeps working).
  window.history.replaceState(null, '', `snap.html?id=${encodeURIComponent(rid)}`);
  chrome.runtime.sendMessage({ type: 'snap:saved', id: rid, viewerUrl, shareUrl: null, title }).catch(() => {});
  if (s.captureLocation) addLocation(rid);
}

/** Add the location to a saved screenshot's details (nothing else is changed). */
async function addLocation(id) {
  const env = await collectEnvironment({ captureLocation: true }).catch(() => null);
  if (!env?.location) return;
  await call('POST', `/api/recordings/${id}/finalize-shot`, JSON.stringify({
    width: canvas.width,
    height: canvas.height,
    env: { location: env.location },
  }), { 'Content-Type': 'application/json' }).catch(() => {});
}

/** The public link (reserved in the bucket in the background); shown as soon as it exists. */
async function fetchLink() {
  const r = await chrome.runtime.sendMessage({ type: 'share:link', id: rid }).catch(() => null);
  const link = r?.result || { url: viewerUrl, isPublic: false };
  shareUrl = link.url;
  $('link').value = link.url;
  $('copyLink').disabled = false;
  $('open').disabled = false;
  $('ghIssue').disabled = false;
  $('linkNote').textContent = link.isPublic
    ? 'Anyone with the link can view it. Saved automatically, even if you close this tab.'
    : `Only you can open this link. ${link.error || 'Set up S3 storage in Settings to share.'}`;
  if (link.isPublic) chrome.runtime.sendMessage({ type: 'snap:saved', id: rid, viewerUrl, shareUrl: link.url, title: $('title').value }).catch(() => {});
}

// Marks changed → save. (pushHistory is called for every committed change.)
const basePush = pushHistory;
pushHistory = function () {
  basePush();
  marksChanged();
};
// Title, description and type are saved by the panel on the right, not by this editor's autosave.
$('form').addEventListener('submit', (e) => {
  e.preventDefault();
  saveNow({ publishNow: true });
});
$('retry').addEventListener('click', () => saveNow());

$('copyLink').addEventListener('click', async () => {
  const btn = $('copyLink');
  const label = btn.querySelector('span:last-child');
  // Make sure the latest marks are what people see.
  if (dirty || saveTimer || saving) saveNow({ publishNow: true });
  const ok = await copyText($('link').value);
  label.textContent = ok ? 'Copied' : "Couldn't copy";
  if (ok) toast('Link copied');
  setTimeout(() => (label.textContent = 'Copy link'), 1400);
});
$('open').addEventListener('click', async () => {
  if (!viewerUrl) return;
  await saveNow({ publishNow: true });
  chrome.runtime.sendMessage({ type: 'open:url', url: `${viewerUrl}#report` });
});
// ---- Create GitHub issue without leaving the editor: the player's issue window (AI report,
// labels, boards) is loaded from the BugSnap server in a transparent frame over this page.

function closeGhLayer() {
  const layer = $('ghLayer');
  if (layer.hidden || layer.classList.contains('closing')) return;
  layer.classList.add('closing');
  setTimeout(() => {
    layer.hidden = true;
    layer.classList.remove('closing', 'ready');
    layer.querySelector('iframe')?.remove();
    $('ghIssue').focus();
  }, 180);
}

$('ghIssue').addEventListener('click', async () => {
  if (!viewerUrl) return;
  const btn = $('ghIssue');
  btn.disabled = true;
  // The issue window reads the latest description, type and image from the server.
  await saveNow({ publishNow: true });
  btn.disabled = false;
  const layer = $('ghLayer');
  layer.querySelector('iframe')?.remove();
  const url = new URL(viewerUrl);
  url.searchParams.set('embed', 'github');
  url.searchParams.set('theme', window.BugSnapTheme?.pref || 'system');
  const frame = document.createElement('iframe');
  frame.src = url.href;
  frame.title = 'Create GitHub issue';
  frame.allow = 'clipboard-write';
  layer.classList.remove('ready', 'closing');
  layer.hidden = false;
  layer.append(frame);
  // If the server does not answer, don't leave a spinner up forever.
  clearTimeout(closeGhLayer.timer);
  closeGhLayer.timer = setTimeout(() => {
    if (layer.hidden || layer.classList.contains('ready')) return;
    closeGhLayer();
    showError("Couldn't open the GitHub window. Is the BugSnap server running?");
  }, 15000);
});

// ---- Right side: "Create a [Link to share | GitHub issue]" from the BugSnap server (the player's
// panel). It asks this editor to save the latest marks before it creates anything.

const embedded = window.parent !== window || new URLSearchParams(location.search).has('embed');
if (embedded) document.documentElement.classList.add('embed');

function mountPanel() {
  if (!viewerUrl || $('panel').src) return;
  const url = new URL(viewerUrl);
  url.searchParams.set('embed', 'panel');
  url.searchParams.set('theme', window.BugSnapTheme?.pref || 'system');
  $('panel').src = url.href;
  clearTimeout(mountPanel.timer);
  mountPanel.timer = setTimeout(() => {
    if (!$('panel').hidden) return;
    $('panelWait').hidden = true;
    showError("Couldn't load the share options. Is the BugSnap server running?");
  }, 15000);
}

/** Close the editor: remove the dialog from the page, or close this tab. Changes are saved first. */
/** Save until nothing is pending (a save that was running may have left newer changes). */
async function flushSaves() {
  for (let i = 0; i < 5 && (saveTimer || saving || dirty || i === 0); i++) await saveNow({ publishNow: true }).catch(() => {});
}

async function closeSnap() {
  if (saveTimer || saving || dirty) await flushSaves();
  if (window.parent !== window) return window.parent.postMessage({ source: 'bugsnap-overlay', type: 'close' }, '*');
  window.close();
}
$('closeSnap').addEventListener('click', closeSnap);

window.addEventListener('message', async (e) => {
  if (!server || e.origin !== new URL(server.url).origin) return;
  const m = e.data;
  if (!m || m.source !== 'bugsnap-embed') return;
  const fromPanel = e.source === $('panel').contentWindow;
  if (fromPanel) {
    const reply = (msg) => $('panel').contentWindow?.postMessage({ source: 'bugsnap-host', ...msg }, new URL(server.url).origin);
    if (m.type === 'ready') {
      clearTimeout(mountPanel.timer);
      $('panelWait').hidden = true;
      $('panel').hidden = false;
    } else if (m.type === 'error') {
      $('panelWait').hidden = true;
      showError(m.message || "Couldn't load the share options.");
    } else if (m.type === 'flush') {
      // Creating a link or issue: the server must have the latest marks first.
      await flushSaves();
      reply({ type: 'flushed' });
    } else if (m.type === 'details') {
      if (typeof m.title === 'string') {
        $('title').value = m.title;
        $('pageName').textContent = m.title;
      }
      if (typeof m.description === 'string') $('desc').value = m.description;
    } else if (m.type === 'open' && /^https?:\/\//.test(m.url || '')) {
      chrome.runtime.sendMessage({ type: 'open:url', url: m.url }).catch(() => {});
    } else if (m.type === 'settings') {
      chrome.runtime.sendMessage({ type: 'settings:open', section: m.section }).catch(() => {});
    } else if (m.type === 'created' && m.kind === 'link') {
      chrome.runtime.sendMessage({ type: 'snap:saved', id: rid, viewerUrl, shareUrl: m.url, title: $('title').value }).catch(() => {});
    } else if (m.type === 'queued' && m.job) {
      chrome.runtime.sendMessage({ type: 'job:watch', job: { ...m.job, recording: rid } }).catch(() => {});
    } else if (m.type === 'created' && m.issue?.number) {
      toast(`Issue #${m.issue.number} created`);
    } else if (m.type === 'close') {
      closeSnap();
    }
    return;
  }
  // The older GitHub window (over the editor).
  if (m.type === 'ready') {
    $('ghLayer').classList.add('ready');
    $('ghLayer').querySelector('iframe')?.focus();
  }
  if (m.type === 'error') {
    closeGhLayer();
    showError(m.message || "Couldn't open the GitHub window.");
  }
  if (m.type === 'close') {
    closeGhLayer();
    if (m.issue?.number) toast(`Issue #${m.issue.number} created`);
  }
});

$('closeTab').addEventListener('click', async () => {
  if (saveTimer || saving) await saveNow({ publishNow: true });
  window.close();
});

window.addEventListener('beforeunload', (e) => {
  // Changes from the last second may still be on their way.
  if (saveTimer || saving) {
    saveNow();
    e.preventDefault();
  }
});

// ---------------------------------------------------------------- load

function fillMeta(meta) {
  let host = '';
  let pathName = '';
  try {
    const u = new URL(meta.startUrl);
    host = u.host;
    pathName = u.pathname;
  } catch {
    /* no URL */
  }
  $('pageName').textContent = meta.title || host || (meta.source === 'pasted' ? 'Pasted image' : '');
  const rows = [
    ['Page', host + pathName],
    ['Size', `${canvas.width} × ${canvas.height}`],
    ['Viewport', meta.viewport ? `${meta.viewport.width} × ${meta.viewport.height}` : ''],
    ['Taken', new Date(meta.takenAt || meta.recordedAt || Date.now()).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })],
  ].filter(([, v]) => v);
  $('meta').replaceChildren(...rows.flatMap(([k, v]) => {
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v;
    return [dt, dd];
  }));
}

function showEmpty(text) {
  $('wrap').hidden = true;
  $('empty').hidden = false;
  if (text) $('empty').querySelector('span:last-child').textContent = text;
  document.querySelector('.rail').hidden = true;
  setState('error', 'Nothing to edit');
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    base.onload = resolve;
    base.onerror = () => reject(new Error('Could not load the image'));
    base.src = src;
  });
}

(async () => {
  const s = await settings();
  server = { url: s.serverUrl.replace(/\/$/, ''), auth: s.uploadToken ? { 'X-Upload-Token': s.uploadToken } : {} };
  await document.fonts.load(`600 20px ${FONT}`).catch(() => {});
  // Only a real recording id: it goes into server paths with the access key attached.
  const rawId = new URLSearchParams(location.search).get('id');
  const editId = /^[A-Za-z0-9]{6,20}$/.test(rawId || '') ? rawId : null;

  try {
    if (editId) {
      // Editing a saved screenshot: original image + its marks, so everything stays editable.
      rid = editId;
      // The details, the original image and the marks are fetched together.
      const [rec, imgRes, ann] = await Promise.all([
        call('GET', `/api/recordings/${encodeURIComponent(rid)}?events=0`),
        fetch(`${server.url}/api/recordings/${rid}/original`, { headers: server.auth, cache: 'no-store' }).catch(() => null),
        call('GET', `/api/recordings/${rid}/annotations`).catch(() => ({ shapes: [] })),
      ]);
      if (rec.type !== 'screenshot') throw new Error('This is not a screenshot.');
      viewerUrl = rec.viewerUrl;
      draft = { meta: rec.meta || {} };
      if (!imgRes?.ok) throw new Error('The original image is not on this server.');
      const imgUrl = URL.createObjectURL(await imgRes.blob());
      await loadImage(imgUrl);
      URL.revokeObjectURL(imgUrl); // decoded into the image: the URL is no longer needed
      canvas.width = base.naturalWidth;
      canvas.height = base.naturalHeight;
      fitStage();
      shapes = Array.isArray(ann.shapes) ? ann.shapes : [];
      history = [clone(shapes)];
      at = 0;
      $('title').value = rec.meta?.title || '';
      $('desc').value = rec.meta?.description || '';
      document.querySelectorAll('[data-kind]').forEach((b) => b.classList.toggle('on', b.dataset.kind === (rec.meta?.kind || 'bug')));
      render();
      updateHistory();
      fillMeta(draft.meta);
      setState('saved', 'All changes saved');
      fetchLink();
      mountPanel();
      return;
    }

    if (new URLSearchParams(location.search).has('paste')) return waitForImage();
    const { snapDraft } = await chrome.storage.session.get('snapDraft');
    // The image itself waits in the extension's cache (kept until it is saved on the server).
    const drafted = snapDraft && (await caches.open(SNAP_CACHE).then((c) => c.match(SNAP_DRAFT_URL)).catch(() => null));
    if (!snapDraft || !drafted) return showEmpty('Take one with the BugSnap panel or Alt+Shift+S. Saved ones can be edited from Recordings.');
    draft = { ...snapDraft, image: URL.createObjectURL(await drafted.blob()) };
    await openDraft();
  } catch (err) {
    setState('error', "Couldn't save");
    $('panelWait').hidden = true;
    showError(err.message, !editId);
    if (editId && !base.naturalWidth) showEmpty(err.message);
  }
})();

/** A full page is shown at the width of the editor and scrolls; everything else fits whole. */
function fitStage() {
  $('stage').classList.toggle('tall', !!draft?.meta?.fullPage && canvas.height > canvas.width * 0.8);
}

/** A new capture: show it, then save it on the server straight away so it is never lost. */
async function openDraft() {
  await loadImage(draft.image);
  canvas.width = base.naturalWidth;
  canvas.height = base.naturalHeight;
  fitStage();
  render();
  updateHistory();
  fillMeta(draft.meta);
  $('title').value = draft.meta.title || '';
  $('desc').focus();
  // Save straight away so the capture is never lost.
  setState('saving', 'Saving…');
  await createOnServer();
  setState('saved', 'Saved');
  if (draft.meta.truncated) toast('This page is very long, so the picture stops before its end.', false, 6000);
  fetchLink();
  mountPanel();
  if (version !== savedVersion) scheduleSave();
}

// ---------------------------------------------------------------- an image from elsewhere
// snap.html?paste: a ticket from something taken or sent some other way: an image (Snipping Tool,
// Print Screen, a file), a video file a customer sent, or a link a customer shared (attached as
// it is, nothing downloaded). Images read straight from the clipboard when the browser allows it;
// otherwise Ctrl+V, a dropped file or "Choose a file". There is no page behind it, so no page
// address or steps.

function waitForImage() {
  const empty = $('empty');
  empty.classList.add('paste');
  empty.querySelector('[data-icon]').innerHTML = I['clipboard-text'] || '';
  empty.querySelector('strong').textContent = 'Paste an image or a link';
  empty.querySelector('span:last-child').textContent = 'Press Ctrl+V, drop an image or video here, or choose a file.';
  const pick = document.createElement('input');
  pick.type = 'file';
  pick.accept = 'image/*,video/*';
  pick.hidden = true;
  const choose = document.createElement('button');
  choose.type = 'button';
  choose.className = 'btn sm';
  choose.textContent = 'Choose a file';
  choose.addEventListener('click', () => pick.click());
  pick.addEventListener('change', () => pick.files[0] && takeFile(pick.files[0]));
  // A customer's link: typed or pasted into the box, or pasted anywhere on the page.
  const form = document.createElement('form');
  form.className = 'link-form';
  form.innerHTML = '<span class="or">or paste a link the customer shared: it is attached as it is</span><div class="link-row"><input type="url" id="importUrl" placeholder="https://… (image, video, Drive, Loom)" autocomplete="off" spellcheck="false" aria-label="Link to an image or a video"><button type="submit" class="btn sm primary">Open</button></div><span class="hint" id="importHint"></span>';
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const url = form.querySelector('input').value.trim();
    if (url) takeLink(url);
  });
  empty.append(choose, pick, form);
  $('wrap').hidden = true;
  empty.hidden = false;
  document.querySelector('.rail').hidden = true;
  $('panelWait').querySelector('span').textContent = 'The form to share or report shows here once the image is in.';
  $('panelWait').querySelector('svg').style.display = 'none';
  setState('idle', 'Paste an image or a link');
  document.title = 'New from an image or a link - BugSnap';

  let busy = false;
  const hint = form.querySelector('#importHint');
  const setBusy = (text) => {
    busy = Boolean(text);
    hint.textContent = text || '';
    form.querySelectorAll('input, button').forEach((el) => (el.disabled = busy));
    choose.disabled = busy;
    if (text) setState('saving', text);
    else setState('idle', 'Paste an image or a link');
  };
  const looksLikeLink = (text) => /^(https?:\/\/|www\.)\S+$/i.test(text) || /^[\w-]+(\.[\w-]+)+\/\S*$/.test(text);
  const fileOf = (items, kind) => [...(items || [])].find((it) => it.kind === 'file' && it.type.startsWith(kind))?.getAsFile();
  const onPaste = (e) => {
    if (busy) return;
    const file = fileOf(e.clipboardData?.items, 'image/') || fileOf(e.clipboardData?.items, 'video/');
    if (file) {
      e.preventDefault();
      return takeFile(file);
    }
    const text = (e.clipboardData?.getData('text/plain') || '').trim();
    if (text && looksLikeLink(text)) {
      e.preventDefault();
      form.querySelector('input').value = text;
      return takeLink(text);
    }
    if (e.target === form.querySelector('input')) return; // typing a link by hand
    showError('There is no image or link on the clipboard. Copy one first (Snipping Tool: Ctrl+C), then press Ctrl+V here.');
  };
  const stage = $('stage');
  const onDragOver = (e) => {
    const types = [...(e.dataTransfer?.types || [])];
    if (!types.includes('Files') && !types.includes('text/uri-list')) return;
    e.preventDefault();
    stage.classList.add('drop');
  };
  const onDragLeave = (e) => e.target === stage && stage.classList.remove('drop');
  const onDrop = (e) => {
    e.preventDefault();
    stage.classList.remove('drop');
    if (busy) return;
    const file = fileOf(e.dataTransfer?.items, 'image/') || fileOf(e.dataTransfer?.items, 'video/');
    if (file) return takeFile(file);
    const link = (e.dataTransfer?.getData('text/uri-list') || e.dataTransfer?.getData('text/plain') || '').split('\n').find((l) => l && !l.startsWith('#'))?.trim();
    if (link && looksLikeLink(link)) return takeLink(link);
    showError('That is not an image, a video or a link.');
  };
  document.addEventListener('paste', onPaste);
  document.addEventListener('dragover', onDragOver);
  document.addEventListener('dragleave', onDragLeave);
  document.addEventListener('drop', onDrop);
  const stopListening = () => {
    document.removeEventListener('paste', onPaste);
    document.removeEventListener('dragover', onDragOver);
    document.removeEventListener('dragleave', onDragLeave);
    document.removeEventListener('drop', onDrop);
  };

  function takeFile(file) {
    if (file.type.startsWith('video/')) return takeVideo(file);
    if (file.type.startsWith('image/')) return take(file);
    showError('That is not an image or a video.');
  }

  async function take(blob) {
    if (busy) return;
    busy = true;
    stopListening();
    showError('');
    try {
      const png = await asPng(blob);
      empty.hidden = true;
      $('wrap').hidden = false;
      document.querySelector('.rail').hidden = false;
      $('panelWait').querySelector('span').textContent = 'Saving the screenshot…';
      $('panelWait').querySelector('svg').style.display = '';
      document.title = 'Screenshot - BugSnap';
      const platform = await chrome.runtime.getPlatformInfo().catch(() => ({}));
      draft = {
        image: URL.createObjectURL(png),
        meta: {
          type: 'screenshot',
          mode: 'screenshot',
          source: 'pasted',
          title: '',
          takenAt: new Date().toISOString(),
          recordedAt: new Date().toISOString(),
          platform: { os: platform.os, arch: platform.arch },
          extensionVersion: chrome.runtime.getManifest().version,
        },
      };
      await openDraft();
    } catch (err) {
      setState('error', "Couldn't save");
      $('panelWait').hidden = true;
      showError(err.message, false);
    }
  }

  /** A customer's link is the attachment as it is: the bug opens in the player with the link as a card. */
  async function takeLink(url) {
    if (busy) return;
    showError('');
    setBusy('Adding the link…');
    try {
      const out = await call('POST', '/api/import/link', JSON.stringify({ url }), { 'Content-Type': 'application/json' });
      setBusy('Opening…');
      location.replace(`${server.url}/r/${encodeURIComponent(out.id)}?create=1`);
    } catch (err) {
      setBusy('');
      showError(err.message);
    }
  }

  /** A video file (a customer emailed an MP4): uploaded, converted on the server, opened in the player. */
  async function takeVideo(file) {
    if (busy) return;
    showError('');
    setBusy(`Uploading ${file.name || 'the video'}…`);
    try {
      const out = await call('POST', `/api/import/video?name=${encodeURIComponent(file.name || '')}`, file, { 'Content-Type': file.type || 'application/octet-stream' });
      setBusy('Opening the player…');
      location.replace(`${server.url}/r/${encodeURIComponent(out.id)}?create=1`);
    } catch (err) {
      setBusy('');
      showError(err.message);
    }
  }

  // Straight from the clipboard when the browser lets this page read it (no Ctrl+V needed).
  (async () => {
    try {
      for (const item of await navigator.clipboard.read()) {
        const type = item.types.find((t) => t.startsWith('image/'));
        if (type) return take(await item.getType(type));
      }
    } catch {
      /* not allowed, or the page isn't focused yet: Ctrl+V works */
    }
  })();
}

/** The server stores screenshots as PNG: other formats (JPEG, WebP, …) are converted. */
async function asPng(blob) {
  if (blob.type === 'image/png') return blob;
  let bitmap;
  try {
    bitmap = await createImageBitmap(blob);
  } catch {
    throw new Error("That image couldn't be opened. Try a PNG or JPEG.");
  }
  const c = new OffscreenCanvas(bitmap.width, bitmap.height);
  c.getContext('2d').drawImage(bitmap, 0, 0);
  bitmap.close();
  return c.convertToBlob({ type: 'image/png' });
}
