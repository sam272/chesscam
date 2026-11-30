// The flat on-screen board: current position, last move, the computer's move
// still to be made (arrow), and tap-to-enter moves.

import { placementFromFen } from '../vision/matcher.js';
import { SQUARES } from '../vision/geometry.js';

const GLYPH = { k: '♚', q: '♛', r: '♜', b: '♝', n: '♞', p: '♟' };
const NAME = { k: 'king', q: 'queen', r: 'rook', b: 'bishop', n: 'knight', p: 'pawn' };

export class BoardView {
  constructor(el, { onSquareTap } = {}) {
    this.el = el;
    this.el.classList.add('board');
    this.onSquareTap = onSquareTap;
    this.cells = new Map();
    this.orientation = 'w';
    this.grid = document.createElement('div');
    this.grid.className = 'board-grid';
    this.el.appendChild(this.grid);
    this.svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    this.svg.setAttribute('viewBox', '0 0 8 8');
    this.svg.setAttribute('class', 'board-arrows');
    this.svg.setAttribute('aria-hidden', 'true');
    this.el.appendChild(this.svg);
    this.build();
  }

  build() {
    this.grid.textContent = '';
    this.cells.clear();
    for (let row = 0; row < 8; row++) {
      for (let col = 0; col < 8; col++) {
        const [f, r] = this.orientation === 'w' ? [col, 7 - row] : [7 - col, row];
        const sq = SQUARES[r * 8 + f];
        const cell = document.createElement('button');
        cell.type = 'button';
        cell.className = `sq ${(f + r) % 2 ? 'light' : 'dark'}`;
        cell.dataset.square = sq;
        const slot = document.createElement('span');
        slot.className = 'pc-slot';
        cell.appendChild(slot);
        if (col === 0) cell.insertAdjacentHTML('beforeend', `<span class="coord rank">${sq[1]}</span>`);
        if (row === 7) cell.insertAdjacentHTML('beforeend', `<span class="coord file">${sq[0]}</span>`);
        cell.addEventListener('click', () => this.onSquareTap?.(sq));
        this.grid.appendChild(cell);
        this.cells.set(sq, cell);
      }
    }
  }

  setOrientation(color) {
    if (color === this.orientation) return;
    this.orientation = color;
    this.build();
  }

  center(sq) {
    const f = sq.charCodeAt(0) - 97;
    const r = Number(sq[1]) - 1;
    return this.orientation === 'w' ? [f + 0.5, 7.5 - r] : [7.5 - f, r + 0.5];
  }

  render({ fen, lastMove, pending, selected, targets = [], interactive = false }) {
    const placement = placementFromFen(fen);
    this.el.classList.toggle('interactive', interactive);
    for (let i = 0; i < 64; i++) {
      const sq = SQUARES[i];
      const cell = this.cells.get(sq);
      const p = placement[i];
      const white = p && p === p.toUpperCase();
      const glyph = p ? GLYPH[p.toLowerCase()] + '︎' : '';
      if (cell.dataset.piece !== p) {
        cell.dataset.piece = p;
        cell.firstChild.innerHTML = p ? `<span class="pc ${white ? 'w' : 'b'}">${glyph}</span>` : '';
      }
      cell.setAttribute('aria-label', p ? `${sq} ${white ? 'white' : 'black'} ${NAME[p.toLowerCase()]}` : sq);
      cell.classList.toggle('last', !!lastMove && (lastMove.from === sq || lastMove.to === sq));
      cell.classList.toggle('pending', !!pending && (pending.from === sq || pending.to === sq));
      cell.classList.toggle('selected', selected === sq);
      cell.classList.toggle('target', targets.includes(sq));
    }
    this.svg.innerHTML = '';
    if (pending) this.arrow(pending.from, pending.to);
  }

  arrow(from, to) {
    const [x1, y1] = this.center(from);
    const [x2, y2] = this.center(to);
    const len = Math.hypot(x2 - x1, y2 - y1);
    const ux = (x2 - x1) / len;
    const uy = (y2 - y1) / len;
    const ex = x2 - ux * 0.3;
    const ey = y2 - uy * 0.3;
    const ns = 'http://www.w3.org/2000/svg';
    const line = document.createElementNS(ns, 'line');
    line.setAttribute('x1', x1);
    line.setAttribute('y1', y1);
    line.setAttribute('x2', ex);
    line.setAttribute('y2', ey);
    line.setAttribute('class', 'arrow-line');
    const head = document.createElementNS(ns, 'polygon');
    const px = -uy * 0.28;
    const py = ux * 0.28;
    head.setAttribute('points', `${x2},${y2} ${ex + px},${ey + py} ${ex - px},${ey - py}`);
    head.setAttribute('class', 'arrow-head');
    this.svg.append(line, head);
  }
}
