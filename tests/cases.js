// Viewer and replay harness for real tuning cases uploaded from the phone.
// Draws each case's before/after photos with the board grid and what the
// phone measured, and re-runs the current detection code on the photos so
// changes can be tested against real games. window.replayAll() returns a
// summary for scripting.

import { Chess } from '../vendor/chessjs/chess.js';
import { SquareSampler } from '../src/vision/sampler.js';
import { BoardTracker } from '../src/vision/tracker.js';
import { applyHomography, boardToImage, cellsToSquares, spillMap, squareToGrid, FILES } from '../src/vision/geometry.js';
import { buildCandidates, rankCandidates, decide, kingSignalCandidates } from '../src/vision/matcher.js';
import { VISION, MATCH } from '../src/config.js';
import { readOutOfTurn } from '../src/game.js';

const BASE = '../tuning-data/';

// What the move really was, for cases where the outcome doesn't say it
// directly: read off the before/after photos.
const TRUTH_FROM_PHOTOS = {
  '2026-11-30T06-41-40-129Z-undone': 'd7d5', // correct read, undone over a turn mix-up
  '2026-11-30T06-44-15-852Z-undone': 'f7f5', // ditto
  '2026-11-30T07-05-08-604Z-undone': 'b3b8', // Qxb8 (camera said Qb7 Rxb7)
  '2026-11-30T07-06-04-': 'c8b7', // correct read (re-read the same afterwards)
  '2026-11-30T07-09-07-': 'f6f3', // correct read (picked the same afterwards)
  '2026-11-30T07-10-28-575Z-undone': 'e2f3', // exf3 (camera said e3 Be2)
  '2026-11-30T07-13-07-066Z-undone': 'e3e8', // Rxe8# (camera said Rd3 Re3)
  '2026-11-30T07-03-37-': 'd8f6', // Qf6, read on the next look
  '2026-11-30T07-12-22-': 'c1e3', // Bxe3+; the picked "move" was the 2-move pair Bxe3+ Kxe3
  '2026-11-30T07-11-31-': 'f1f2', // Rxf2 (camera said Rxf2 Bg2; only the reply was undone)
};

/** The real move (from+to of the first move), or null if unknown. */
export function truthOf(meta) {
  const key = Object.keys(TRUTH_FROM_PHOTOS).find((k) => meta.id.startsWith(k));
  if (key) return TRUTH_FROM_PHOTOS[key];
  const o = meta.outcome;
  if (o && (o.how === 'picked' || o.how === 'entered') && /^[a-h][1-8][a-h][1-8]$/.test(o.move || '')) return o.move;
  return null;
}

async function loadImage(url) {
  const img = new Image();
  img.src = url;
  await img.decode();
  return img;
}

/** The photo scaled so the board is the size the phone processed it at. */
function asFrame(img, photoCorners, frameCorners) {
  const d = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const s = d(frameCorners[0], frameCorners[2]) / d(photoCorners[0], photoCorners[2]);
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(img.width * s);
  canvas.height = Math.round(img.height * s);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return { image: ctx.getImageData(0, 0, canvas.width, canvas.height), corners: photoCorners.map(([x, y]) => [x * s, y * s]) };
}

/** Run today's detection on the two photos. */
export function replayCase(meta, before, after, { otherSide = true } = {}) {
  const b = asFrame(before, meta.photos.before.corners, meta.corners);
  const a = asFrame(after, meta.photos.after.corners, meta.corners);
  const sampler = new SquareSampler({ samplesPerSide: VISION.samplesPerSide, inset: VISION.sampleInset });
  sampler.setCorners(a.corners, a.image.width, a.image.height);
  const tracker = new BoardTracker(VISION);
  // The camera's usual noise at the time (recorded since 2026-12-13).
  const usual = meta.detector?.usualNoise;
  if (usual) tracker.noises = Array(VISION.usualNoiseMinLooks).fill(usual);
  tracker.setReference(sampler.sample(b.image));
  const detail = tracker.evaluate(sampler.sample(a.image));
  const rot = meta.rotation;
  const change = cellsToSquares(detail.change, rot);
  const pillar = cellsToSquares(detail.pillarChange, rot);
  const chess = new Chess(meta.fen);
  const legal = chess.moves({ verbose: true });
  const followUps = meta.opponent === 'person' ? (m) => new Chess(m.after).moves({ verbose: true }) : null;
  const cands = [...buildCandidates(meta.fen, legal, followUps), ...kingSignalCandidates(meta.fen)];
  const spill = spillMap(a.corners, rot);
  const ranked = rankCandidates(cands, change, MATCH, spill, pillar);
  const decision = decide({ ranked, maxChange: detail.maxChange, changedCount: detail.changedCount }, MATCH, VISION);
  let other = null;
  if (otherSide && decision.status === 'uncertain') {
    // Would the app say the other side moved (out of turn)?
    const m = readOutOfTurn(meta.fen, { change, maxChange: detail.maxChange, changedCount: detail.changedCount, spill, pillar }, ranked[0]?.cost ?? Infinity);
    other = m ? `says ${m.color === 'w' ? 'White' : 'Black'} moved ${m.san}` : 'no';
  }
  return { detail, change, pillar, corners: a.corners, decision, other, ranked };
}

function drawCase(canvas, img, meta, changeBySquare) {
  canvas.width = img.width;
  canvas.height = img.height;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0);
  const H = boardToImage(meta.photos.after.corners);
  const P = (u, v) => applyHomography(H, u, v);
  if (changeBySquare) {
    for (const [sq, c] of Object.entries(changeBySquare)) {
      if (c < 0.05) continue;
      const [gx, gy] = squareToGrid(sq.charCodeAt(0) - 97, Number(sq[1]) - 1, meta.rotation);
      ctx.beginPath();
      [[gx, gy], [gx + 1, gy], [gx + 1, gy + 1], [gx, gy + 1]].forEach(([u, v], i) => (i ? ctx.lineTo(...P(u, v)) : ctx.moveTo(...P(u, v))));
      ctx.fillStyle = `rgba(255,30,30,${0.15 + 0.5 * c})`;
      ctx.fill();
    }
  }
  ctx.strokeStyle = 'rgba(40,200,255,0.8)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let i = 0; i <= 8; i++) {
    ctx.moveTo(...P(i, 0));
    ctx.lineTo(...P(i, 8));
    ctx.moveTo(...P(0, i));
    ctx.lineTo(...P(8, i));
  }
  ctx.stroke();
  ctx.font = '600 11px system-ui';
  ctx.fillStyle = '#fff';
  ctx.textAlign = 'center';
  for (let f = 0; f < 8; f++) {
    for (let r = 0; r < 8; r++) {
      const [gx, gy] = squareToGrid(f, r, meta.rotation);
      const [x, y] = P(gx + 0.5, gy + 0.5);
      ctx.fillText(FILES[f] + (r + 1), x, y + 4);
    }
  }
}

const fmt = (d) =>
  typeof d === 'string' ? d :
  d ? `${d.status} ${d.best ? (d.best.signal ? `result ${d.best.signal}` : d.best.options?.[0]?.map((m) => m.san).join(' ')) : ''}` : '–';

async function main() {
  // ?only=2026-12-01 shows just the cases whose folder contains that text.
  const only = new URLSearchParams(location.search).get('only');
  const index = (await (await fetch(`${BASE}index.json`)).json()).filter((d) => !only || d.includes(only));
  const out = document.getElementById('cases');
  const rows = [];
  for (const dir of index) {
    const meta = await (await fetch(`${BASE}${dir}/case.json`)).json();
    const [before, after] = await Promise.all([loadImage(`${BASE}${dir}/before.jpg`), loadImage(`${BASE}${dir}/after.jpg`)]);
    const replay = replayCase(meta, before, after);
    const truth = meta.outcome?.move || meta.outcome?.how;
    const real = truthOf(meta);
    const best = replay.decision.best;
    const firstMove = best?.options?.[0]?.[0];
    const verdict = !real
      ? 'unknown'
      : replay.decision.status !== 'confident'
        ? 'asks'
        : firstMove && firstMove.from + firstMove.to === real && (best.options[0].length === 1)
          ? 'right'
          : 'WRONG';
    rows.push({
      verdict,
      real,
      id: meta.id,
      kind: meta.kind,
      toMove: meta.fen.split(' ')[1],
      truth,
      phone: meta.candidates[0]?.moves,
      replay: fmt(replay.decision),
      otherSide: fmt(replay.other),
    });
    const el = document.createElement('section');
    el.className = 'case';
    el.innerHTML = `<h2></h2><p class="info"></p><div class="photos"><canvas></canvas><canvas></canvas></div>`;
    el.querySelector('h2').textContent = `${meta.id} — ${meta.kind}, ${meta.fen.split(' ')[1] === 'w' ? 'White' : 'Black'} to move`;
    el.querySelector('.info').textContent =
      `Outcome: ${JSON.stringify(meta.outcome)}. Phone's top choices: ${meta.candidates.slice(0, 3).map((c) => `${c.moves} (${c.cost})`).join(', ')}. ` +
      `Replay now: ${fmt(replay.decision)}. Out of turn call: ${fmt(replay.other)}.`;
    const [cb, ca] = el.querySelectorAll('canvas');
    drawCase(cb, before, meta, null);
    drawCase(ca, after, meta, meta.detector.change);
    out.appendChild(el);
  }
  const count = (v) => rows.filter((r) => r.verdict === v).length;
  document.getElementById('summary').textContent =
    `${rows.length} cases. With a known real move: ${count('right')} read right, ${count('asks')} would ask, ${count('WRONG')} wrong.`;
  window.caseRows = rows;
  window.casesReady = true;
}

/**
 * Score today's detection on every case with a known real move, optionally
 * with some MATCH settings changed: { right, asks, wrong, list }.
 */
let loaded = null;
export async function scoreCases(overrides = {}) {
  if (!loaded) {
    loaded = [];
    const index = await (await fetch(`${BASE}index.json`)).json();
    for (const dir of index) {
      const meta = await (await fetch(`${BASE}${dir}/case.json`)).json();
      const real = truthOf(meta);
      if (!real) continue;
      const [before, after] = await Promise.all([loadImage(`${BASE}${dir}/before.jpg`), loadImage(`${BASE}${dir}/after.jpg`)]);
      loaded.push({ meta, before, after, real });
    }
  }
  const saved = { ...MATCH };
  Object.assign(MATCH, overrides);
  const res = { right: 0, asks: 0, wrong: 0, list: [] };
  try {
    for (const { meta, before, after, real } of loaded) {
      const r = replayCase(meta, before, after, { otherSide: false });
      const opt = r.decision.best?.options?.[0];
      const v =
        r.decision.status !== 'confident' ? 'asks' : opt?.length === 1 && opt[0].from + opt[0].to === real ? 'right' : 'wrong';
      res[v]++;
      const [t, s] = r.ranked;
      if (v !== 'right') {
        res.list.push(`${meta.id.slice(11, 19)} real=${real} ${v}: top=${t.key} cost=${t.cost.toFixed(2)} margin=${(s.cost - t.cost).toFixed(2)} 2nd=${s.key}`);
      }
    }
  } finally {
    for (const k of Object.keys(MATCH)) delete MATCH[k];
    Object.assign(MATCH, saved);
  }
  return res;
}

window.replayAll = () => window.caseRows;
window.scoreCases = scoreCases;
if (document.getElementById('cases')) main();
