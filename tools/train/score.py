"""How well would the app pick moves with the held-out classifier output
(heldout.pkl from train.py)? Mirrors src/vision/boardFit.js: every legal
move (plus move-and-reply for two players, and the other side's moves) is
scored by how well the board it leaves fits what the classifier saw.

  python score.py [heldout.pkl]
"""
import os
import pickle
import sys

import chess
import numpy as np

from data import labels, load_cases

TWO_PLY = 3.0  # nats; keep in step with MODEL.twoPlyPenalty in src/config.js
NAMES = '.WB'


def fit(logp, board):
    return logp[np.arange(64), labels(board)].sum()


def candidates(fen, person):
    b = chess.Board(fen)
    b.clean_castling_rights()
    out = []
    for m in b.legal_moves:
        b1 = b.copy(); s1 = b1.san(m); b1.push(m)
        out.append((m.uci(), s1, b1, 0.0, 'own'))
        if person:
            for r in b1.legal_moves:
                b2 = b1.copy(); s2 = b2.san(r); b2.push(r)
                out.append((m.uci() + ' ' + r.uci(), f'{s1} {s2}', b2, TWO_PLY, 'own+reply'))
    f = b.copy(); f.turn = not f.turn; f.ep_square = None
    if f.is_valid():
        for m in f.legal_moves:
            b1 = f.copy(); s1 = b1.san(m); b1.push(m)
            out.append((m.uci(), s1, b1, 0.0, 'other side'))
    return out


def diff(c, p):
    before = labels(chess.Board(c['real_before'] + ' w - - 0 1'))
    got = p.argmax(1)
    return ', '.join(f'{chess.square_name(i)} {NAMES[before[i]]}->{NAMES[got[i]]} ({p[i].max():.2f})'
                     for i in range(64) if got[i] != before[i]) or 'no change'


if __name__ == '__main__':
    here = os.path.dirname(os.path.abspath(__file__))
    preds = pickle.load(open(sys.argv[1] if len(sys.argv) > 1 else os.path.join(here, 'heldout.pkl'), 'rb'))
    rows, sq = [], {}
    for c in load_cases():
        for which, cr, lab in c['photos']:
            p = preds.get((c['id'], which))
            if p is None:
                continue
            r = sq.setdefault(c['session'], [0, 0])
            r[0] += int((p.argmax(1) == lab).sum()); r[1] += 64
        if c['real_after'] is None or (c['id'], 'after') not in preds:
            continue
        pa = preds[(c['id'], 'after')]
        name = c['id'][5:19]
        if not c['move']:
            print(f'{name}  (not a legal move)  sees: {diff(c, pa)}')
            continue
        real_fen = c['real_before'] + ' ' + ' '.join(c['fen'].split()[1:])
        logp = np.log(np.clip(pa, 1e-4, 1))
        scored = sorted(((fit(logp, b) - pen, key, san, kind) for key, san, b, pen, kind in candidates(real_fen, c['person'])), reverse=True)
        i = next((i for i, s in enumerate(scored) if s[1] == c['move']), None)
        if i is None:
            print(f'{name}  real move {c["move"]} not legal here; sees: {diff(c, pa)}')
            continue
        margin = scored[0][0] - scored[1][0]
        rows.append((i, margin))
        print(f'{name} real {scored[i][2]:7s} {"RIGHT" if i == 0 else "WRONG"} margin {margin:4.1f}  '
              + ' | '.join(f'{san} ({kind}) {s:.1f}' for s, _, san, kind in scored[:3]))
    print()
    for s, (r, n) in sorted(sq.items()):
        print(f'{s}: {r}/{n} squares right ({r / n:.4f})')
    print(f'moves: {sum(i == 0 for i, _ in rows)}/{len(rows)} right first')
    for t in [1, 2, 3, 4]:
        ok = [r for r in rows if r[1] >= t]
        print(f'  accept at margin >= {t}: {sum(i == 0 for i, _ in ok)} right, {sum(i != 0 for i, _ in ok)} wrong, {len(rows) - len(ok)} ask')
