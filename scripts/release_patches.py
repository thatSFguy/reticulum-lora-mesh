#!/usr/bin/env python3
"""Makes the difference files for an update over LoRa from the last few releases to this build.

    python3 scripts/release_patches.py <dist> [--from 0.28.0] [--count 3] [--this <version>]

For every <dist>/<board>.app.bin it fetches <board>-v<old>.app.bin of the newest `count`
firmware releases (tags v*, at least `--from`: older firmware cannot take a difference file)
with the gh program and writes <dist>/patch/<board>-from-<old>.patch (scripts/mk_fwpatch.py).
A sender asks for the file by the version the node reports and sends the whole image if there
is none. Nothing is written for a release that is missing a board, and a patch that would
be more than half the image is left out.
"""
import argparse, pathlib, re, subprocess, sys, tempfile

sys.path.insert(0, str(pathlib.Path(__file__).parent))
import mk_fwpatch


def vkey(v):
    return tuple(int(x) for x in v.split("."))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("dist")
    ap.add_argument("--from", dest="first", default="0.28.0")
    ap.add_argument("--count", type=int, default=3)
    ap.add_argument("--this", default="", help="the version being built: no patch from itself")
    a = ap.parse_args()
    dist = pathlib.Path(a.dist)
    tags = subprocess.run(["git", "tag", "--list", "v[0-9]*"], capture_output=True, text=True, check=True).stdout.split()
    olds = sorted((t[1:] for t in tags if re.fullmatch(r"v\d+\.\d+\.\d+", t)), key=vkey, reverse=True)
    olds = [v for v in olds if vkey(v) >= vkey(a.first) and v != a.this.lstrip("v")][:a.count]
    out = dist / "patch"
    n = 0
    for old in olds:
        with tempfile.TemporaryDirectory() as tmp:
            r = subprocess.run(["gh", "release", "download", "v" + old, "-p", "*.app.bin", "-D", tmp], capture_output=True, text=True)
            if r.returncode:
                print("release_patches: v%s has no application images (%s)" % (old, r.stderr.strip()[:80]))
                continue
            for new_path in sorted(dist.glob("*.app.bin")):
                board = new_path.name[:-len(".app.bin")]
                old_path = pathlib.Path(tmp) / ("%s-v%s.app.bin" % (board, old))
                if not old_path.exists():
                    continue
                new = new_path.read_bytes()
                p = mk_fwpatch.make(old_path.read_bytes(), new)
                if len(p) * 2 > len(new):
                    print("release_patches: %s from %s: %d bytes, more than half the image; left out" % (board, old, len(p)))
                    continue
                out.mkdir(exist_ok=True)
                (out / ("%s-from-%s.patch" % (board, old))).write_bytes(p)
                print("release_patches: %s from %s: %d bytes (%.1f %%)" % (board, old, len(p), 100.0 * len(p) / len(new)))
                n += 1
    print("release_patches: %d files from %s" % (n, ", ".join(olds) or "no release that can take one"))


if __name__ == "__main__":
    main()
