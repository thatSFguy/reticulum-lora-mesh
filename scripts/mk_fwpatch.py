#!/usr/bin/env python3
"""Makes the difference file a node takes in place of a whole image (lib/mesh/fwxfer.h
FWX_PATCH_FLAG, lib/mesh/fwpatch.h).

    python3 scripts/mk_fwpatch.py <old>.app.bin <new>.app.bin <out>.patch

The file is what is sent, cut into chunks:
    [size of the old image u32, little-endian][first 8 bytes of its blake2b-224][patch]
The patch is a "sequential" patch of the detools program (pip install detools), packed with
heatshrink (window 2^10, lookahead 2^8: what the node's decoder has room for). The result is
applied again here and compared before it is written.
"""
import hashlib, io, struct, sys
import detools

WINDOW_SZ2, LOOKAHEAD_SZ2 = 10, 8


def make(old: bytes, new: bytes) -> bytes:
    o = io.BytesIO()
    detools.create_patch(io.BytesIO(old), io.BytesIO(new), o, use_mmap=False, patch_type="sequential",
                         compression="heatshrink", heatshrink_window_sz2=WINDOW_SZ2,
                         heatshrink_lookahead_sz2=LOOKAHEAD_SZ2)
    back = io.BytesIO()
    detools.apply_patch(io.BytesIO(old), io.BytesIO(o.getvalue()), back)
    if back.getvalue() != new:
        sys.exit("mk_fwpatch: the patch does not give the new image back")
    return struct.pack("<I", len(old)) + hashlib.blake2b(old, digest_size=28).digest()[:8] + o.getvalue()


if __name__ == "__main__":
    if len(sys.argv) != 4:
        sys.exit(__doc__)
    old, new = open(sys.argv[1], "rb").read(), open(sys.argv[2], "rb").read()
    out = make(old, new)
    open(sys.argv[3], "wb").write(out)
    print("%s: %d bytes (%.1f %% of the %d-byte image), new image blake2b-224 %s" % (
        sys.argv[3], len(out), 100.0 * len(out) / len(new), len(new),
        hashlib.blake2b(new, digest_size=28).hexdigest()))
