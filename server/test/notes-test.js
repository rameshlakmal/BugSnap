// Notes drawn on a recording: validation, trimming and the AI summary.
import assert from 'node:assert/strict';
import { cleanNotes, trimNotes, describeNotes } from '../src/notes.js';

const notes = cleanNotes([
  { t: 12.345, dur: 99, shapes: [
    { kind: 'box', color: '#FFD60A', pts: [[0.1, 0.2], [1.5, -1]] },
    { kind: 'text', pts: [[0.5, 0.5]], text: '  Should be   1,000 ' },
    { kind: 'script', pts: [[0, 0]] },
    { kind: 'arrow', pts: [[0, 0]] },
  ] },
  { t: 'soon', shapes: [{ kind: 'pen', pts: [[0, 0]] }] },
  { t: 3, shapes: [{ kind: 'pen', color: 'red', pts: [[0.1, 0.1], [0.2, 0.2], ['x', 1]] }] },
  { t: 5, shapes: [] },
  { t: 6, id: 'same', shapes: [{ kind: 'pen', pts: [[0, 0]] }] },
  { t: 7, id: 'same', shapes: [{ kind: 'pen', pts: [[0, 0]] }] },
]);
assert.deepEqual(notes.map((n) => n.t), [3, 6, 7, 12.35], 'sorted, bad ones dropped');
assert.equal(new Set(notes.map((n) => n.id)).size, 4, 'ids are unique');
const big = notes[3];
assert.equal(big.dur, 30, 'duration capped');
assert.deepEqual(big.shapes.map((s) => s.kind), ['box', 'text'], 'unknown kinds and one-point arrows dropped');
assert.deepEqual(big.shapes[0].pts, [[0.1, 0.2], [1, 0]], 'points kept inside the frame');
assert.equal(big.shapes[0].color, '#ffd60a');
assert.equal(big.shapes[1].text, 'Should be 1,000');
assert.equal(notes[0].shapes[0].color, '#ff4747', 'bad colour replaced');
assert.equal(notes[0].shapes[0].pts.length, 2, 'bad point dropped');
assert.deepEqual(cleanNotes('nope'), []);
assert.equal(cleanNotes(Array.from({ length: 500 }, (_, i) => ({ t: i, shapes: [{ kind: 'pen', pts: [[0, 0]] }] }))).length, 100, 'at most 100 notes');

assert.deepEqual(trimNotes(notes, 5, 10).map((n) => n.t), [1, 2], 'trim keeps notes inside the cut, on the new clock');
assert.deepEqual(describeNotes(notes.slice(3)), ['[0:12 | 12s] drew box; wrote "Should be 1,000"']);
console.log('notes test passed');
