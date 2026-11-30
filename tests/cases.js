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

const BASE = '../tuning-data/';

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
  if (otherSide) {
    // What if the other side had moved (out of turn)?
    const parts = meta.fen.split(' ');
    parts[1] = parts[1] === 'w' ? 'b' : 'w';
    parts[3] = '-';
    try {
      const flipped = new Chess(parts.join(' '));
      const r = rankCandidates(buildCandidates(flipped.fen(), flipped.moves({ verbose: true })), change, MATCH, spill, pillar);
      other = decide({ ranked: r, maxChange: detail.maxChange, changedCount: detail.changedCount }, MATCH, VISION);
    } catch {
      other = null;
    }
  }
  return { detail, change, decision, other };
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
  d ? `${d.status} ${d.best ? (d.best.signal ? `result ${d.best.signal}` : d.best.options?.[0]?.map((m) => m.san).join(' ')) : ''}` : '–';

async function main() {
  const index = await (await fetch(`${BASE}index.json`)).json();
  const out = document.getElementById('cases');
  const rows = [];
  for (const dir of index) {
    const meta = await (await fetch(`${BASE}${dir}/case.json`)).json();
    const [before, after] = await Promise.all([loadImage(`${BASE}${dir}/before.jpg`), loadImage(`${BASE}${dir}/after.jpg`)]);
    const replay = replayCase(meta, before, after);
    const truth = meta.outcome?.move || meta.outcome?.how;
    rows.push({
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
      `Replay now: ${fmt(replay.decision)}. If the other side had moved: ${fmt(replay.other)}.`;
    const [cb, ca] = el.querySelectorAll('canvas');
    drawCase(cb, before, meta, null);
    drawCase(ca, after, meta, meta.detector.change);
    out.appendChild(el);
  }
  document.getElementById('summary').textContent = `${rows.length} cases`;
  window.caseRows = rows;
  window.casesReady = true;
}

window.replayAll = () => window.caseRows;
main();
