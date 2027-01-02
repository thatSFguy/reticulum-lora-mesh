#!/usr/bin/env python3
"""Writes test/test_fwpatch/vectors.h: small old and new "images" and the difference files
between them, made by the detools program (pip install detools), which lib/mesh/fwpatch.h
must be able to apply.

    python3 scripts/gen_fwpatch_vectors.py
"""
import io, pathlib
import detools


def noise(n, seed):
    out, x = bytearray(), seed
    for _ in range(n):
        x = (x * 1103515245 + 12345) & 0x7FFFFFFF
        out.append((x >> 16) & 0xFF)
    return bytes(out)


def image(seed):
    # Like code: blocks that repeat with small changes, and stretches that do not pack.
    blocks = [noise(48, seed + i) for i in range(12)]
    out = bytearray()
    for i in range(70):
        b = bytearray(blocks[(i * 7) % 12]); b[i % 48] = i
        out += b
    return bytes(out) + noise(400, seed + 99)


def patch(old, new, w, l):
    o = io.BytesIO()
    detools.create_patch(io.BytesIO(old), io.BytesIO(new), o, use_mmap=False, compression="heatshrink",
                         heatshrink_window_sz2=w, heatshrink_lookahead_sz2=l)
    back = io.BytesIO(); detools.apply_patch(io.BytesIO(old), io.BytesIO(o.getvalue()), back)
    assert back.getvalue() == new
    return o.getvalue()


old = image(1)
new = bytearray(old)
new[100:100] = noise(37, 7)                 # something put in: all that follows moves
del new[900:960]                            # something taken out
for at in range(1500, 3000, 97): new[at] ^= 0x5A
new += noise(150, 8)                        # and it grew
new = bytes(new)

out = ["// Made by scripts/gen_fwpatch_vectors.py with detools %s. Do not edit." % detools.__version__, "#pragma once",
       "#include <stdint.h>", ""]


def arr(name, data):
    out.append("static const uint8_t %s[%d] = {" % (name, len(data)))
    for i in range(0, len(data), 24):
        out.append("  " + ",".join("0x%02X" % c for c in data[i:i + 24]) + ",")
    out.append("};\n")


arr("FWP_OLD", old); arr("FWP_NEW", new)
arr("FWP_PATCH_W10", patch(old, new, 10, 8))     # what the release job makes
arr("FWP_PATCH_W8", patch(old, new, 8, 7))       # a smaller window is taken too
arr("FWP_PATCH_W11", patch(old, new, 11, 8))     # a larger one is refused
arr("FWP_PATCH_BACK", patch(new, old, 10, 8))    # and back to the older image
pathlib.Path(__file__).resolve().parent.parent.joinpath("test/test_fwpatch/vectors.h").write_text("\n".join(out))
