#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Hushblock contributors
"""Renders Hushblock's toolbar icons (src/icons/icon-<size>.png) with no dependencies.

A shield in indigo with a white "hush" bar across it. 4x4 supersampling for anti-aliasing.
"""
import os, struct, zlib

OUT = os.path.join(os.path.dirname(__file__), '..', 'src', 'icons')
TOP, BOTTOM, KNEE, HALF = 0.07, 0.94, 0.52, 0.40
C1, C2 = (99, 102, 241), (67, 56, 202)  # top / bottom gradient


def in_shield(x, y):
    if y < TOP or y > BOTTOM:
        return False
    if y <= KNEE:
        # rounded top corners
        r = 0.08
        cx = 0.5 + HALF - r if x > 0.5 else 0.5 - HALF + r
        if y < TOP + r and abs(x - 0.5) > HALF - r:
            return (x - cx) ** 2 + (y - (TOP + r)) ** 2 <= r * r
        return abs(x - 0.5) <= HALF
    t = (y - KNEE) / (BOTTOM - KNEE)
    return abs(x - 0.5) <= HALF * (1 - t ** 1.6) ** 0.9


def in_bar(x, y):
    x0, x1, y0, y1, r = 0.30, 0.70, 0.43, 0.555, 0.06
    if not (x0 <= x <= x1 and y0 <= y <= y1):
        return False
    cx = min(max(x, x0 + r), x1 - r)
    cy = min(max(y, y0 + r), y1 - r)
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r


def render(size, ss=4):
    rows = []
    for py in range(size):
        row = bytearray([0])
        for px in range(size):
            acc = [0.0, 0.0, 0.0, 0.0]
            for sy in range(ss):
                for sx in range(ss):
                    x = (px + (sx + 0.5) / ss) / size
                    y = (py + (sy + 0.5) / ss) / size
                    if not in_shield(x, y):
                        continue
                    if in_bar(x, y):
                        c = (255, 255, 255)
                    else:
                        c = tuple(int(C1[i] + (C2[i] - C1[i]) * y) for i in range(3))
                    for i in range(3):
                        acc[i] += c[i]
                    acc[3] += 1
            n = ss * ss
            a = acc[3] / n
            rgb = [int(acc[i] / acc[3]) if acc[3] else 0 for i in range(3)]
            row += bytes(rgb + [int(a * 255)])
        rows.append(bytes(row))
    raw = b''.join(rows)

    def chunk(tag, data):
        c = struct.pack('>I', len(data)) + tag + data
        return c + struct.pack('>I', zlib.crc32(tag + data) & 0xffffffff)

    ihdr = struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0)
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', ihdr) + chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b'')


if __name__ == '__main__':
    os.makedirs(OUT, exist_ok=True)
    for s in (16, 32, 48, 128):
        with open(os.path.join(OUT, f'icon-{s}.png'), 'wb') as f:
            f.write(render(s))
        print(f'icon-{s}.png')
