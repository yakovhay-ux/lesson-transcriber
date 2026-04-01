/**
 * One-off: normalized word-bag comparison (no niqqud, strip edge punctuation).
 * Run: node scripts/compare-normalized-transcripts.cjs
 */
const fs = require('fs');

const p1 = 'd:/Documents/Desktop/גולמי שלנו1.txt';
const p2 = 'd:/Documents/Desktop/גולמי נוטבוק1.txt';

const stripNiq = (s) => s.replace(/[\u05B0-\u05C7]/gu, '');

const normTok = (t) =>
  stripNiq(t)
    .replace(/^[.,;:!?"״"''()\[\]{}*–—\-«»]+/gu, '')
    .replace(/[.,;:!?"״"''()\[\]{}*–—\-«»]+$/gu, '')
    .toLowerCase();

function bag(path) {
  const txt = fs.readFileSync(path, 'utf8');
  const words = txt
    .trim()
    .split(/\s+/u)
    .filter(Boolean)
    .map(normTok)
    .filter((w) => w.length > 0);
  const m = new Map();
  for (const w of words) {
    m.set(w, (m.get(w) || 0) + 1);
  }
  return { words, m };
}

const A = bag(p1);
const B = bag(p2);
const typesA = new Set(A.m.keys());
const typesB = new Set(B.m.keys());
let onlyA = 0;
let onlyB = 0;
let both = 0;
let l1 = 0;
const union = new Set([...typesA, ...typesB]);
for (const w of union) {
  const a = A.m.get(w) || 0;
  const b = B.m.get(w) || 0;
  l1 += Math.abs(a - b);
  if (a && !b) onlyA++;
  else if (b && !a) onlyB++;
  else if (a && b) both++;
}

const out = {
  files: { ours: p1, notebook: p2 },
  tokensA: A.words.length,
  tokensB: B.words.length,
  tokenDelta: A.words.length - B.words.length,
  typesA: typesA.size,
  typesB: typesB.size,
  typesIntersection: both,
  typesOnlyA: onlyA,
  typesOnlyB: onlyB,
  typesSymmetricDifference: onlyA + onlyB,
  tokenBagL1Sum: l1,
  approxMinimalTokenMovesToMatchBags: l1 / 2,
};

console.log(JSON.stringify(out, null, 2));
