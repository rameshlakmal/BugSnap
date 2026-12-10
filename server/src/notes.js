// Notes drawn on a recording in the player: at a moment of the video, a few shapes (pen, arrow,
// box, text) shown over the video for a short time. Kept on the record (record.notes), so the
// share player shows them too. Points are fractions of the video frame (0..1).

const KINDS = new Set(['pen', 'arrow', 'box', 'text']);
const MAX_NOTES = 100;
const MAX_SHAPES = 40;
const MAX_PEN_POINTS = 400;
const POINTS = { arrow: 2, box: 2, text: 1 };

const num = (v, lo, hi) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : null);
const frac = (v) => {
  const n = num(v, 0, 1);
  return n === null ? null : Math.round(n * 10000) / 10000;
};

function cleanShape(s) {
  if (!s || typeof s !== 'object' || !KINDS.has(s.kind)) return null;
  const color = typeof s.color === 'string' && /^#[0-9a-f]{6}$/i.test(s.color) ? s.color.toLowerCase() : '#ff4747';
  const max = POINTS[s.kind] || MAX_PEN_POINTS;
  const pts = (Array.isArray(s.pts) ? s.pts : [])
    .slice(0, max)
    .map((p) => (Array.isArray(p) ? [frac(p[0]), frac(p[1])] : [null, null]))
    .filter(([x, y]) => x !== null && y !== null);
  if (!pts.length || (s.kind !== 'text' && s.kind !== 'pen' && pts.length < 2)) return null;
  const shape = { kind: s.kind, color, pts };
  if (s.kind === 'text') {
    const text = typeof s.text === 'string' ? s.text.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
    if (!text) return null;
    shape.text = text;
  }
  return shape;
}

/** Validate notes sent by the player. Anything malformed is dropped, not an error. */
export function cleanNotes(input) {
  if (!Array.isArray(input)) return [];
  const seen = new Set();
  const out = [];
  for (const n of input.slice(0, MAX_NOTES)) {
    if (!n || typeof n !== 'object') continue;
    const t = num(n.t, 0, 24 * 3600);
    if (t === null) continue;
    const shapes = (Array.isArray(n.shapes) ? n.shapes : []).slice(0, MAX_SHAPES).map(cleanShape).filter(Boolean);
    if (!shapes.length) continue;
    let id = typeof n.id === 'string' && /^[\w-]{1,24}$/.test(n.id) ? n.id : '';
    while (!id || seen.has(id)) id = Math.random().toString(36).slice(2, 10);
    seen.add(id);
    out.push({ id, t: Math.round(t * 100) / 100, dur: num(n.dur, 1, 30) ?? 4, shapes });
  }
  return out.sort((a, b) => a.t - b.t);
}

/** After a trim from start..end (seconds): keep the notes inside it, on the new clock. */
export function trimNotes(notes, start, end) {
  return (Array.isArray(notes) ? notes : [])
    .filter((n) => n.t >= start - 0.05 && n.t <= end)
    .map((n) => ({ ...n, t: Math.max(0, Math.round((n.t - start) * 100) / 100) }));
}

/** One line per note for the AI writer: "[0:12 | 12s] box, arrow; text: "Should be 1,000"". */
export function describeNotes(notes) {
  const names = { pen: 'freehand mark', arrow: 'arrow', box: 'box' };
  return (Array.isArray(notes) ? notes : []).slice(0, 30).map((n) => {
    const s = Math.floor(n.t);
    const marks = [...new Set(n.shapes.filter((x) => x.kind !== 'text').map((x) => names[x.kind]))];
    const texts = n.shapes.filter((x) => x.kind === 'text').map((x) => `"${x.text}"`);
    const what = [marks.length ? `drew ${marks.join(', ')}` : '', texts.length ? `wrote ${texts.join(', ')}` : ''].filter(Boolean).join('; ');
    return `[${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')} | ${s}s] ${what}`;
  });
}
