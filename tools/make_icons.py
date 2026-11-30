#!/usr/bin/env python3
"""Draws the PNG app icons (same design as icons/icon.svg) with no dependencies."""
import os, struct, zlib

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BG = (0x1F, 0x2A, 0x24)
LIGHT = (0xEC, 0xD8, 0xB6)
DARK = (0xA9, 0x78, 0x4F)
RING = (0xF4, 0xF1, 0xEA)
LENS = (0x5F, 0xB3, 0x8A)


def color_at(x, y, rounded):
    # coordinates in the 512 design space
    if rounded:
        r = 112
        cx = min(max(x, r), 512 - r)
        cy = min(max(y, r), 512 - r)
        if (x - cx) ** 2 + (y - cy) ** 2 > r * r:
            return None
    d = ((x - 396) ** 2 + (y - 396) ** 2) ** 0.5
    if d <= 24:
        return LENS
    if 53 <= d <= 71:
        return RING
    if d <= 86:
        return BG
    if 96 <= x < 416 and 96 <= y < 416:
        cx, cy = int((x - 96) // 80), int((y - 96) // 80)
        return LIGHT if (cx + cy) % 2 == 0 else DARK
    return BG


def render(size, rounded):
    ss = 3  # supersampling for smooth edges
    rows = []
    for py in range(size):
        row = bytearray([0])
        for px in range(size):
            acc = [0, 0, 0, 0]
            for sy in range(ss):
                for sx in range(ss):
                    x = (px + (sx + 0.5) / ss) * 512 / size
                    y = (py + (sy + 0.5) / ss) * 512 / size
                    c = color_at(x, y, rounded)
                    if c:
                        acc[0] += c[0]; acc[1] += c[1]; acc[2] += c[2]; acc[3] += 255
            n = ss * ss
            a = acc[3] / n
            if a:
                row += bytes([int(acc[0] / (acc[3] / 255)), int(acc[1] / (acc[3] / 255)), int(acc[2] / (acc[3] / 255)), int(a)])
            else:
                row += bytes([0, 0, 0, 0])
        rows.append(bytes(row))
    raw = b"".join(rows)

    def chunk(t, d):
        c = struct.pack(">I", len(d)) + t + d
        return c + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)

    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b""))


for name, size, rounded in [("icon-192.png", 192, True), ("icon-512.png", 512, True),
                            ("icon-maskable-512.png", 512, False), ("apple-touch-icon.png", 180, False)]:
    with open(os.path.join(ROOT, "icons", name), "wb") as f:
        f.write(render(size, rounded))
    print("wrote", name)
