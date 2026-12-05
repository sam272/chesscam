"""How well would the app read each real move with the held-out classifier
output (heldout.pkl from train.py)? Mirrors readBoard() in
src/vision/boardFit.js: every legal move (plus move-and-reply for two
players, the other side's moves, and "nothing moved") is scored by how well
the board it leaves fits what the classifier saw, with squares the change
detector saw no change on held to what they were.

  python score.py [heldout.pkl]
"""
import os
import pickle
import sys

import chess
import numpy as np

from data import labels, load_cases

# Keep in step with MODEL in src/config.js.
CFG = dict(acceptMargin=2, noneMargin=1, twoPlyPenalty=3, changedMin=0.35, sure=0.8, contradict=0.1,
           unexplainedSquares=2, steadyBelow=0.2, steadyWeight=0.95, steadyPieceSure=0.9)
NAMES = '.WB'


def candidates(fen, person):
    b = chess.Board(fen)
    b.clean_castling_rights()
    out = [('none', 'nothing', b.copy(), 0.0, 'none')]
    for m in b.legal_moves:
        b1 = b.copy(); s1 = b1.san(m); b1.push(m)
        out.append((m.uci(), s1, b1, 0.0, 'own'))
        if person:
            for r in b1.legal_moves:
                b2 = b1.copy(); s2 = b2.san(r); b2.push(r)
                out.append((m.uci() + ' ' + r.uci(), f'{s1} {s2}', b2, CFG['twoPlyPenalty'], 'own+reply'))
    f = b.copy(); f.turn = not f.turn; f.ep_square = None
    if f.is_valid():
        for m in f.legal_moves:
            b1 = f.copy(); s1 = b1.san(m); b1.push(m)
            out.append((m.uci(), s1, b1, 0.0, 'other side'))
    return out


def steadied(p, before, change):
    if not change:
        return p
    q = p.copy()
    w = CFG['steadyWeight']
    for i in range(64):
        # Unchanged for the change detector, and the classifier agrees with the game
        # (and is fairly sure, for a piece: one hidden behind a tall piece shows no change).
        if (change.get(chess.square_name(i), 1) < CFG['steadyBelow'] and p[i].argmax() == before[i]
                and (before[i] == 0 or p[i, before[i]] >= CFG['steadyPieceSure'])):
            q[i] = (1 - w) * p[i]
            q[i, before[i]] += w
    return q


def read(fen, person, p, change):
    """(status, scored, margin) like readBoard: scored = [(fit, key, san, kind, board_fen)], best first."""
    before = labels(chess.Board(fen))
    logp = np.log(np.clip(steadied(p, before, change), 1e-4, 1))
    scored = sorted(((logp[np.arange(64), labels(b)].sum() - pen, key, san, kind, b.board_fen())
                     for key, san, b, pen, kind in candidates(fen, person)), key=lambda s: -s[0])
    top = scored[0]
    margin = top[0] - scored[1][0]
    occ = labels(chess.Board(top[4] + ' w - - 0 1'))
    changed = (lambda i: change.get(chess.square_name(i), 0) >= CFG['changedMin']) if change else (lambda i: True)
    contra = sum(1 for i in range(64) if changed(i) and p[i].max() >= CFG['sure'] and p[i, occ[i]] <= CFG['contradict'])
    if contra >= CFG['unexplainedSquares']:
        return 'unexplained', scored, margin
    if top[3] == 'none':
        if margin >= CFG['noneMargin']:
            return ('unexplained' if contra else 'none'), scored, margin
    elif margin >= CFG['acceptMargin']:
        return ('out-of-turn' if top[3] == 'other side' else 'confident'), scored, margin
    return 'uncertain', scored, margin


def diff(c, p):
    before = labels(chess.Board(c['real_before'] + ' w - - 0 1'))
    got = p.argmax(1)
    return ', '.join(f'{chess.square_name(i)} {NAMES[before[i]]}->{NAMES[got[i]]} ({p[i].max():.2f})'
                     for i in range(64) if got[i] != before[i]) or 'no change'


if __name__ == '__main__':
    here = os.path.dirname(os.path.abspath(__file__))
    preds = pickle.load(open(sys.argv[1] if len(sys.argv) > 1 else os.path.join(here, 'heldout.pkl'), 'rb'))
    sq, tally = {}, {}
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
        real_fen = c['real_before'] + ' ' + ' '.join(c['fen'].split()[1:])
        status, scored, margin = read(real_fen, c['person'], pa, c['change'])
        top = scored[0]
        if c['move']:
            want = 'the real move'
            ok = status in ('confident', 'out-of-turn') and top[1] == c['move']
            bad = status in ('confident', 'out-of-turn', 'none') and not ok
        elif c['post'] == []:
            want, ok = 'nothing moved', status == 'none'
            bad = status in ('confident', 'out-of-turn')
        else:
            # An illegal board, or the other side's move (out of turn).
            want = 'no legal move'
            ok = status == 'unexplained' or (status == 'out-of-turn' and top[4] == c['real_after'])
            bad = status in ('confident', 'out-of-turn', 'none') and not ok
        verdict = 'RIGHT' if ok else 'WRONG' if bad else 'ASKS'
        tally[verdict] = tally.get(verdict, 0) + 1
        print(f'{c["id"][5:19]} {want:14s} {verdict:5s} {status:11s} margin {margin:4.1f}  '
              + ' | '.join(f'{san} ({kind}) {s:.1f}' for s, _, san, kind, _ in scored[:3])
              + ('' if ok else f'   sees: {diff(c, pa)}'))
    print()
    for s, (r, n) in sorted(sq.items()):
        print(f'{s}: {r}/{n} squares right ({r / n:.4f})')
    print('cases:', ', '.join(f'{v} {k.lower()}' for k, v in sorted(tally.items())))
