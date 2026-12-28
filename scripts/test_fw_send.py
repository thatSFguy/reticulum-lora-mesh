"""fw_send.py against a simulated gateway node and targets: no radio, no real time.

    cd scripts && python -m unittest test_fw_send -v
"""
import hashlib, io, random, sys, unittest
from contextlib import redirect_stdout
from unittest import mock
import fw_send

CHUNK = 192


class Clock:
    """Stands in for the time module: it only moves when the script waits."""
    def __init__(self): self.t = 1000.0
    def time(self): return self.t
    def sleep(self, s): self.t += s


class Node:
    def __init__(self, nid, loss, hears_gateway=True):
        self.id, self.loss, self.hears = nid, loss, hears_gateway
        self.state, self.size, self.hash, self.chunks, self.installed = 0, 0, b"", {}, False
        self.cast_kept = self.direct = 0

    def total(self): return (self.size + CHUNK - 1) // CHUNK

    def manifest(self, val):
        self.size, self.hash = int.from_bytes(val[:4], "little"), val[4:32]
        self.state, self.chunks = 2, {}

    def put(self, idx, data):
        if self.state != 2 or idx >= self.total() or idx in self.chunks: return False
        self.chunks[idx] = data
        if len(self.chunks) == self.total():
            img = b"".join(self.chunks[i] for i in range(self.total()))
            self.state = 3 if hashlib.blake2b(img, digest_size=28).digest() == self.hash else 4
        return True

    def status(self):
        miss, i, tot = [], 0, self.total()
        while i < tot and len(miss) < 24:
            if i in self.chunks: i += 1; continue
            s = i
            while i < tot and i not in self.chunks: i += 1
            miss.append("%d+%d" % (s, i - s))
        return "[fwx] %s state=%d have=%d/%d missing=%s" % (self.id, self.state, len(self.chunks), tot, ",".join(miss))


class Gateway:
    """The serial port of the sending node, as the firmware's console answers."""
    def __init__(self, nodes, clock, rng):
        self.nodes, self.clock, self.rng = {n.id: n for n in nodes}, clock, rng
        self.out, self.casts, self.sends = [], 0, 0
        self.dtr = False

    def reset_input_buffer(self): self.out.clear()

    def readline(self):
        if self.out: return (self.out.pop(0) + "\n").encode()
        self.clock.t += 0.2                      # the port's read timeout
        return b""

    def write(self, raw):
        self.clock.t += 0.05                     # sending a line takes time
        for line in raw.decode(errors="replace").split("\n"):
            w = line.split()
            if not w: continue
            if w[0] == "ctrlsend":
                m = bytes.fromhex(w[1]); n = self.nodes.get(m[2:18].hex().upper())
                if n and m[18] == 8: n.manifest(m[19:51])
                if n and m[18] == 9 and n.state == 3 and m[19:47] == n.hash: n.installed = True
                self.out.append("[ctrl] sent")
            elif w[0] == "fwquery":
                self.out.append("query sent")
                if w[1] in self.nodes: self.out.append(self.nodes[w[1]].status())
            elif w[0] == "fwsend":
                self.sends += 1
                n = self.nodes.get(w[1])
                if n and n.put(int(w[2]), bytes.fromhex(w[3])): n.direct += 1
                self.out.append("ok " + w[2])
            elif w[0] == "fwcast":
                self.casts += 1
                for n in self.nodes.values():
                    if n.hears and n.hash[:4].hex() == w[1] and self.rng.random() >= n.loss:
                        if n.put(int(w[2]), bytes.fromhex(w[3])): n.cast_kept += 1
                self.out.append("ok " + w[2])


def run(nodes, img, extra=()):
    clock, rng = Clock(), random.Random(7)
    gw = Gateway(nodes, clock, rng)
    seed = bytes(range(32)).hex()
    argv = ["fw_send.py", "COMX", ",".join(n.id for n in nodes), "img", "--key", "key", "--counter", "5", *extra]
    files = {"img": img, "key": seed}
    def fake_open(name, mode="r"):
        return io.BytesIO(files[name]) if "b" in mode else io.StringIO(files[name])
    with mock.patch.object(fw_send, "time", clock), mock.patch.object(fw_send.serial, "Serial", lambda *a, **k: gw), \
         mock.patch("builtins.open", fake_open), mock.patch.object(sys, "argv", argv), redirect_stdout(io.StringIO()):
        fw_send.main()
    return gw


def image(n): return bytes(random.Random(n).randrange(256) for _ in range(n))
def ids(k): return [("%02X" % (i + 1)) * 16 for i in range(k)]


class FwSend(unittest.TestCase):
    def check(self, nodes, img):
        for n in nodes:
            self.assertEqual(3, n.state, n.id)
            self.assertTrue(n.installed, n.id)
            self.assertEqual(img, b"".join(n.chunks[i] for i in range(n.total())))

    def test_one_node_as_before(self):
        img = image(5000); nodes = [Node(ids(1)[0], 0)]
        gw = run(nodes, img)
        self.check(nodes, img)
        self.assertEqual(0, gw.casts)
        self.assertEqual(27, gw.sends)           # 5000 bytes = 27 chunks, none twice

    def test_three_nodes_share_one_pass(self):
        img = image(20000); total = 105
        nodes = [Node(i, loss) for i, loss in zip(ids(3), (0.0, 0.1, 0.3))]
        gw = run(nodes, img, ["--cast"])
        self.check(nodes, img)
        self.assertEqual(total, gw.casts)        # every chunk to everyone exactly once
        self.assertEqual(0, nodes[0].direct)     # it heard all of it
        for n in nodes: self.assertEqual(total, n.cast_kept + n.direct)
        self.assertEqual(gw.sends, sum(n.direct for n in nodes))   # repairs: only what each one missed
        self.assertLess(gw.casts + gw.sends, 2 * total)            # against 3 x 105 one at a time

    def test_a_node_out_of_the_gateways_reach_gets_it_all_in_the_repair(self):
        img = image(4000)
        nodes = [Node(ids(2)[0], 0), Node(ids(2)[1], 0, hears_gateway=False)]
        gw = run(nodes, img, ["--cast"])
        self.check(nodes, img)
        self.assertEqual(21, nodes[1].direct)
        self.assertEqual(0, nodes[1].cast_kept)

    def test_no_install(self):
        img = image(1000); nodes = [Node(i, 0) for i in ids(2)]
        run(nodes, img, ["--cast", "--no-install"])
        for n in nodes:
            self.assertEqual(3, n.state); self.assertFalse(n.installed)


if __name__ == "__main__":
    unittest.main()
