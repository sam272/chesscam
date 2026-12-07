"""Train the square classifier (empty / white / black) and export it for the app.

  python train.py            # test each session on a model trained on the others,
                             # then train on everything and write models/squares.onnx
  python train.py --check    # held-out test only
"""
import argparse
import os
import pickle
import time

import numpy as np
import torch
import torch.nn as nn
import torchvision
from torchvision.transforms import v2 as T

from data import REPO, load_cases

MEAN, STD = [0.485, 0.456, 0.406], [0.229, 0.224, 0.225]
dev = 'mps' if torch.backends.mps.is_available() else ('cuda' if torch.cuda.is_available() else 'cpu')

train_tf = T.Compose([
    T.ToImage(), T.ToDtype(torch.float32, scale=True),
    T.RandomAffine(degrees=4, translate=(0.06, 0.04), scale=(0.9, 1.1)),
    T.ColorJitter(0.35, 0.35, 0.3, 0.03),
    T.RandomHorizontalFlip(),
])
test_tf = T.Compose([T.ToImage(), T.ToDtype(torch.float32, scale=True)])


class Net(nn.Module):
    """MobileNetV3-small with the normalisation and softmax built in: takes RGB
    in 0..1 (N x 3 x 128 x 72), gives P(empty, white, black) per crop."""

    def __init__(self, pretrained=True):
        super().__init__()
        self.body = torchvision.models.mobilenet_v3_small(weights='IMAGENET1K_V1' if pretrained else None)
        self.body.classifier[3] = nn.Linear(self.body.classifier[3].in_features, 3)
        self.register_buffer('mean', torch.tensor(MEAN).view(1, 3, 1, 1))
        self.register_buffer('std', torch.tensor(STD).view(1, 3, 1, 1))
        self.probs = False

    def forward(self, x):
        y = self.body((x - self.mean) / self.std)
        return torch.softmax(y, 1) if self.probs else y


class DS(torch.utils.data.Dataset):
    def __init__(self, X, y, tf): self.X, self.y, self.tf = X, y, tf
    def __len__(self): return len(self.X)
    def __getitem__(self, i): return self.tf(self.X[i]), self.y[i]


def fit(X, y, epochs, seed=0):
    torch.manual_seed(seed)
    m = Net().to(dev)
    dl = torch.utils.data.DataLoader(DS(X, y, train_tf), batch_size=128, shuffle=True)
    opt = torch.optim.AdamW(m.parameters(), lr=1.5e-3, weight_decay=1e-4)
    sched = torch.optim.lr_scheduler.OneCycleLR(opt, max_lr=1.5e-3, total_steps=epochs * len(dl))
    lossf = nn.CrossEntropyLoss(label_smoothing=0.05)
    for ep in range(epochs):
        m.train()
        tot = n = 0
        for xb, yb in dl:
            xb, yb = xb.to(dev), yb.to(dev)
            loss = lossf(m(xb), yb)
            opt.zero_grad(); loss.backward(); opt.step(); sched.step()
            tot += loss.item() * len(xb); n += len(xb)
        print(f'  epoch {ep + 1}/{epochs}: loss {tot / n:.3f}', flush=True)
    return m


@torch.no_grad()
def predict(m, crops):
    m.eval(); m.probs = True
    xb = torch.stack([test_tf(c) for c in crops]).to(dev)
    p = m(xb).cpu().numpy()
    m.probs = False
    return p


def stack(cases):
    X = [c for cs in cases for (_, cr, _) in cs['photos'] for c in cr]
    y = torch.tensor([int(l) for cs in cases for (_, _, lab) in cs['photos'] for l in lab])
    return X, y


def export(m, path):
    m = m.cpu().eval()
    m.probs = True
    x = torch.rand(64, 3, 128, 72)
    torch.onnx.export(m, x, path, input_names=['crops'], output_names=['probs'],
                      dynamic_axes={'crops': {0: 'n'}, 'probs': {0: 'n'}}, opset_version=17, dynamo=False)
    print(f'wrote {path} ({os.path.getsize(path) / 1e6:.1f} MB)')


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--epochs', type=int, default=14)
    ap.add_argument('--check', action='store_true', help='held-out test only, no export')
    ap.add_argument('--final', action='store_true', help='final model only, no held-out test')
    ap.add_argument('--out', default=os.path.join(REPO, 'models', 'squares.onnx'))
    args = ap.parse_args()

    cases = load_cases()
    sessions = sorted({c['session'] for c in cases})
    preds = {}
    for held in [] if args.final else sessions:
        tr = [c for c in cases if c['session'] != held]
        te = [c for c in cases if c['session'] == held]
        X, y = stack(tr)
        print(f'held out {held}: training on {len(X)} squares', flush=True)
        t = time.time()
        m = fit(X, y, args.epochs)
        right = n = 0
        for c in te:
            for which, cr, lab in c['photos']:
                p = predict(m, cr)
                preds[(c['id'], which)] = p
                right += int((p.argmax(1) == lab).sum()); n += 64
        print(f'  {held}: {right}/{n} squares right ({right / max(n, 1):.4f}), {time.time() - t:.0f}s', flush=True)
    if preds:
        pickle.dump(preds, open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'heldout.pkl'), 'wb'))
    if not args.check:
        X, y = stack(cases)
        print(f'final model: training on {len(X)} squares', flush=True)
        export(fit(X, y, args.epochs), args.out)
