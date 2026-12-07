"""Square crops and labels from KnightVision tuning photos.

Each square's crop is the square plus the column of picture above it, where
a piece standing on it shows (pieces stand straight up the picture). The
geometry mirrors src/vision/geometry.js and src/vision/squareModel.js, so
the phone cuts exactly the same crops: change one, change the other (and
tests/squareModel.test.js checks a few boxes against this file).

Labels: 0 empty, 1 white piece, 2 black piece.
"""
import glob
import json
import os

import chess
import numpy as np
from PIL import Image

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
DATA = os.path.join(REPO, 'tuning-data')
LABELS = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'labels.json')))
CW, CH = 72, 128  # model input size (width, height)


# ------------------------------------------------------------ geometry

def homography(src, dst):
    A, b = [], []
    for (x, y), (u, v) in zip(src, dst):
        A.append([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.append(u)
        A.append([0, 0, 0, x, y, 1, -v * x, -v * y]); b.append(v)
    h = np.linalg.solve(np.array(A, float), np.array(b, float))
    return np.append(h, 1).reshape(3, 3)


def apply(H, u, v):
    x, y, w = H @ [u, v, 1]
    return np.array([x / w, y / w])


def square_to_grid(f, r, rot):
    return [(f, 7 - r), (r, f), (7 - f, r), (7 - r, 7 - f)][rot & 3]


def upright(H, u, v):
    """Same as uprightAt() in geometry.js: base point, px per square sideways and up."""
    e = 0.01
    base = apply(H, u, v)
    J = np.stack([(apply(H, u + e, v) - base) / e, (apply(H, u, v + e) - base) / e], 1)
    s = np.linalg.svd(J, compute_uv=False)
    sinE = min(1, max(0.15, s[1] / s[0]))
    return base, s[0], s[0] * np.sqrt(1 - sinE ** 2)


def crop_box(H, f, r, rot):
    """(x0, y0, x1, y1) of square (file, rank)'s crop in the photo."""
    gx, gy = square_to_grid(f, r, rot)
    base, side, up = upright(H, gx + 0.5, gy + 0.5)
    ys = [apply(H, gx + a, gy + b)[1] for a in (0, 1) for b in (0, 1)]
    half = 0.75 * side
    y1 = max(ys) + 0.15 * (max(ys) - min(ys))
    return base[0] - half, base[1] - 2.2 * up, base[0] + half, y1


def crops(img, corners, rot):
    """64 crops (a1, b1, ... h8), each CH x CW x 3 uint8. Outside the photo is black."""
    H = homography([[0, 0], [8, 0], [8, 8], [0, 8]], corners)
    out = []
    for i in range(64):
        x0, y0, x1, y1 = crop_box(H, i % 8, i // 8, rot)
        out.append(np.asarray(img.transform((CW, CH), Image.EXTENT, (x0, y0, x1, y1), Image.BILINEAR)))
    return np.stack(out)


# -------------------------------------------------------------- labels

def labels(board):
    out = np.zeros(64, np.int64)
    for sq, p in board.piece_map().items():
        out[sq] = 1 if p.color == chess.WHITE else 2
    return out


def raw(board, moves):
    """Move pieces without any chess rules (to describe what was really on the board).
    '-d4' takes the piece on d4 off the board."""
    b = board.copy()
    for m in moves:
        if m.startswith('-'):
            b.remove_piece_at(chess.parse_square(m[1:]))
            continue
        mv = chess.Move.from_uci(m)
        p = b.remove_piece_at(mv.from_square)
        b.set_piece_at(mv.to_square, p)
    return b


def after_move(board, uci):
    """Board after a real move, played even if it's the other side's turn."""
    b = board.copy()
    mv = chess.Move.from_uci(uci)
    if b.piece_at(mv.from_square).color != b.turn:
        b.turn = not b.turn
        b.ep_square = None
    b.push(mv)
    return b


def lookup(table, case_id):
    return next((v for k, v in table.items() if case_id.startswith(k)), None)


def outcome_move(meta):
    o = meta.get('outcome') or {}
    m = o.get('move') or ''
    if o.get('how') in ('picked', 'entered') and len(m) in (4, 5):
        return m
    return None


def session_of(case_id, contributor=None):
    """Cases are grouped by game for held-out testing: one session per hour of
    play, per player (shared cases carry a random contributor ID)."""
    return f'{contributor}:{case_id[:13]}' if contributor else case_id[:13]


def load_cases(root=DATA):
    """[{id, session, kind, fen, move, person, photos: [(which, crops, labels)], real_before, real_after}]

    The before photo shows the app's position (or the real board, after
    labels.json fixes); the after photo shows the real move when it's known.
    """
    cases = []
    for path in sorted(glob.glob(f'{root}/cases/*/*/case.json')):
        meta = json.load(open(path))
        d = os.path.dirname(path)
        cid = meta['id']
        board = chess.Board(meta['fen'])
        fix = lookup(LABELS['fixes'], cid) or {}
        if fix.get('skip'):
            continue
        before = raw(board, fix.get('pre', []))
        after, move = None, None
        if 'post' in fix:
            after = raw(before, fix['post'])
            move = lookup(LABELS['truth'], cid)
        else:
            move = lookup(LABELS['truth'], cid) or outcome_move(meta)
            if move and not fix.get('no_after'):
                try:
                    after = after_move(before, move)
                except Exception:
                    after, move = None, None
        photos = []
        for which, b in (('before', before), ('after', after)):
            info = (meta.get('photos') or {}).get(which)
            if b is None or not info or not os.path.exists(f'{d}/{which}.jpg'):
                continue
            if which == 'before' and fix.get('no_before'):
                continue
            img = Image.open(f'{d}/{which}.jpg').convert('RGB')
            photos.append((which, crops(img, info['corners'], meta['rotation']), labels(b)))
        cases.append(dict(id=cid, key=cid[:19], session=session_of(cid, meta.get('contributor')), kind=meta['kind'], fen=meta['fen'],
                          move=move, person=meta.get('opponent') == 'person', photos=photos,
                          change=(meta.get('detector') or {}).get('change'), post=fix.get('post'),
                          real_before=before.board_fen(), real_after=after.board_fen() if after else None))
    return cases


if __name__ == '__main__':
    from collections import Counter
    cs = load_cases()
    n = sum(len(c['photos']) for c in cs)
    print(f'{len(cs)} cases, {n} photos, {n * 64} labelled squares')
    print('by session:', dict(Counter(c['session'] for c in cs)))
