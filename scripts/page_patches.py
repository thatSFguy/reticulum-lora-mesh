#!/usr/bin/env python3
"""Keeps the last builds of the web page's firmware and makes difference files from them.

    python3 scripts/page_patches.py <web/fw> <url of the live fw/ folder> [--keep 12]

Nodes get their firmware from the web page (the flasher, the desktop app, an update over
LoRa), and the page changes with every merge. A node can take a difference file only from
the very image it runs (lib/mesh/fwpatch.h), so the page keeps the application images of its
last `keep` builds:

    fw/history.json                       ["0.28.0-2-gabc1234", "0.28.0", ...] newest first
    fw/old/<version>/<board>.app.bin      those builds' images
    fw/patch/<board>-from-<version>.patch from each of them to the build in fw/

Run before the page is published, on the new fw/ folder: the builds come from the page as it
is live now (its own fw/ is the newest of them). A sender asks for the patch by the version
the node reports and sends the whole image if there is none.
"""
import argparse, json, pathlib, re, sys, urllib.error, urllib.request

sys.path.insert(0, str(pathlib.Path(__file__).parent))
import mk_fwpatch

VERSION = re.compile(r"[0-9A-Za-z][0-9A-Za-z.\-]{0,47}")
FIRST = (0, 28, 0)          # older firmware cannot take a difference file


def can_patch(v):
    m = re.match(r"(\d+)\.(\d+)\.(\d+)", v)
    return bool(m) and tuple(int(x) for x in m.groups()) >= FIRST


def get(url, missing_ok=False):
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers={"Cache-Control": "no-cache"}), timeout=60) as r:
            return r.read()
    except urllib.error.HTTPError as e:
        if e.code == 404 and missing_ok:
            return None
        raise


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("fw")
    ap.add_argument("live")
    ap.add_argument("--keep", type=int, default=12)
    a = ap.parse_args()
    fw, live = pathlib.Path(a.fw), a.live.rstrip("/") + "/"
    new = (fw / "version.txt").read_text().strip()
    boards = sorted(p.name[:-len(".app.bin")] for p in fw.glob("*.app.bin") if not p.name.startswith("agn-"))

    # what the live page holds: its own build, then the ones it kept
    was = get(live + "version.txt", missing_ok=True)
    was = was.decode().strip() if was else ""
    kept = get(live + "history.json", missing_ok=True)
    kept = json.loads(kept) if kept else []
    olds = []
    for v in ([was] if was else []) + kept:
        if v != new and v not in olds and VERSION.fullmatch(v) and not v.endswith("-dirty") and can_patch(v):
            olds.append(v)
    olds = olds[:a.keep]

    n = 0
    for v in olds:
        for b in boards:
            img = get(live + (b + ".app.bin" if v == was else "old/%s/%s.app.bin" % (v, b)), missing_ok=True)
            if img is None:
                continue                                   # a board that build did not have
            d = fw / "old" / v
            d.mkdir(parents=True, exist_ok=True)
            (d / (b + ".app.bin")).write_bytes(img)
            p = mk_fwpatch.make(img, (fw / (b + ".app.bin")).read_bytes())
            if len(p) * 2 > len(img):
                print("page_patches: %s from %s: %d bytes, more than half the image; no patch" % (b, v, len(p)))
                continue
            (fw / "patch").mkdir(exist_ok=True)
            (fw / "patch" / ("%s-from-%s.patch" % (b, v))).write_bytes(p)
            n += 1
    (fw / "history.json").write_text(json.dumps(olds) + "\n")
    print("page_patches: %s, %d difference files from %d builds: %s" % (new, n, len(olds), ", ".join(olds) or "none"))


if __name__ == "__main__":
    main()
