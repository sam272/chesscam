#!/usr/bin/env python3
"""Renders the PNG app icons from icons/icon.svg with headless Chrome.

  python3 tools/make_icons.py      (set CHROME=/path/to/chrome if it isn't in the usual place)

icon-192/512 keep the rounded tile; apple-touch-icon fills the square (iOS rounds
it itself); the maskable icon also fills the square, with the knight shrunk into
the middle 80% so Android's circle or squircle crop doesn't cut it.
"""
import os, shutil, subprocess, tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CHROME = os.environ.get("CHROME") or next(
    (p for p in ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
                 shutil.which("google-chrome") or "", shutil.which("chromium") or ""] if p and os.path.exists(p)), None)
if not CHROME:
    raise SystemExit("Chrome not found: set CHROME=/path/to/chrome")

svg = open(os.path.join(ROOT, "icons", "icon.svg")).read()
square = svg.replace('rx="112"', 'rx="0"')
maskable = square.replace('<g id="knight" transform="', '<g id="knight" transform="translate(256 280) scale(0.82) translate(-256 -280) ')
assert square != svg and maskable != square, "icon.svg no longer has the parts this script edits"

with tempfile.TemporaryDirectory() as tmp:
    for name, size, art in [("icon-192.png", 192, svg), ("icon-512.png", 512, svg),
                            ("icon-maskable-512.png", 512, maskable), ("apple-touch-icon.png", 180, square)]:
        page = os.path.join(tmp, "page.html")
        sized = art.replace("<svg ", f'<svg width="{size}" height="{size}" ', 1)
        with open(page, "w") as f:
            f.write(f'<!doctype html><html><body style="margin:0;background:transparent">{sized}</body></html>')
        out = os.path.join(ROOT, "icons", name)
        subprocess.run([CHROME, "--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run",
                        f"--user-data-dir={os.path.join(tmp, 'profile')}", "--force-device-scale-factor=1",
                        "--default-background-color=00000000", f"--window-size={size},{size}",
                        f"--screenshot={out}", "file://" + page], check=True, capture_output=True)
        print("wrote", name)
