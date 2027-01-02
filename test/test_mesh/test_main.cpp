// Host unit tests for the portable routing core (lib/mesh). No hardware, no
// Arduino — the same logic that runs on the nRF52, driven by synthetic topologies.
//
//   pio test -e native
//
// What's proven here is the project's core novelty: link-quality
// routing, and independent forward/return paths over asymmetric links (Req 3).

#include <unity.h>
#include <stdio.h>
#include <vector>
#include <functional>
#include "router.h"
#include "link_metric.h"
#include "capabilities.h"

using namespace mesh;

// Node IDs used across the tests.
static const node_id_t NA = nid_from_u32(0xA), NB = nid_from_u32(0xB), NC = nid_from_u32(0xC), ND = nid_from_u32(0xD);

// A tiny synchronous distance-vector simulator. `q(from,to)` is the DIRECTIONAL
// receive quality of a frame sent by `from` and heard at `to` (0 == no link).
struct Sim {
    std::vector<Router*> nodes;
    std::function<float(node_id_t, node_id_t)> q;
    uint32_t now = 1000;

    Router* get(node_id_t id) {
        for (Router* n : nodes) if (n->id() == id) return n;
        return nullptr;
    }

    // One DV round: every active node builds its announce from current state,
    // then all announces are delivered (broadcast) to in-range neighbours.
    void round(const std::vector<node_id_t>& active) {
        std::vector<Announce> ann(active.size());
        for (size_t i = 0; i < active.size(); i++) get(active[i])->build_announce(ann[i]);

        for (size_t i = 0; i < active.size(); i++) {
            node_id_t s = active[i];
            for (node_id_t r : active) {
                if (r == s) continue;
                float qsr = q(s, r);              // quality heard at r from s
                if (qsr <= 0.0f) continue;        // out of range
                get(r)->on_beacon(s, qsr, ann[i], now);
            }
        }
        now += 10000;                            // one beacon period
    }

    void converge(const std::vector<node_id_t>& active, int rounds) {
        for (int i = 0; i < rounds; i++) round(active);
    }
};

// --- link metric -----------------------------------------------------------
static void test_link_metric_monotonic_and_clamped() {
    float q_low  = quality_from_rf(-30.0f, -100.0f);  // below demod floor
    float q_mid  = quality_from_rf(-5.0f,  -100.0f);
    float q_high = quality_from_rf(15.0f,  -100.0f);   // above "good"

    TEST_ASSERT_TRUE(q_low <= q_mid);
    TEST_ASSERT_TRUE(q_mid <= q_high);
    TEST_ASSERT_FLOAT_WITHIN(0.001f, Q_MIN, q_low);    // clamped to floor
    TEST_ASSERT_FLOAT_WITHIN(0.001f, Q_MAX, q_high);   // clamped to ceiling
}

static void test_link_metric_ewma() {
    TEST_ASSERT_FLOAT_WITHIN(0.001f, 0.5f, ewma_quality(-1.0f, 0.5f));   // first sample taken as-is
    TEST_ASSERT_FLOAT_WITHIN(0.001f, 0.5f, ewma_quality(0.5f, 0.5f));    // steady state
    float up = ewma_quality(0.2f, 1.0f);                                  // moves toward sample
    TEST_ASSERT_TRUE(up > 0.2f && up < 1.0f);
}

// --- routing: line topology A-B-C ------------------------------------------
static void test_line_topology() {
    Router A(NA), B(NB), C(NC);
    Sim sim; sim.nodes = {&A, &B, &C};
    sim.q = [](node_id_t f, node_id_t t) -> float {
        auto link = [&](node_id_t x, node_id_t y) {
            return (f == x && t == y) || (f == y && t == x);
        };
        if (link(NA, NB)) return 0.9f;
        if (link(NB, NC)) return 0.9f;
        return 0.0f;                              // A and C cannot hear each other
    };

    sim.converge({NA, NB, NC}, 8);

    // A reaches C only through B; the return is symmetric here.
    TEST_ASSERT_TRUE(NB == A.next_hop(NC));
    TEST_ASSERT_TRUE(NB == C.next_hop(NA));
    TEST_ASSERT_TRUE(NB == A.next_hop(NB));   // direct neighbour
}

// A node told not to relay: its neighbours drop their routes through it at once and take
// another way where there is one. It keeps its own routes, and relays again when told to.
static void test_node_that_does_not_relay() {
    Router A(NA), B(NB), C(NC), D(ND);
    Sim sim; sim.nodes = {&A, &B, &C, &D};
    bool d_on = false;
    sim.q = [&d_on](node_id_t f, node_id_t t) -> float {
        auto link = [&](node_id_t x, node_id_t y) { return (f == x && t == y) || (f == y && t == x); };
        if (link(NA, NB) || link(NB, NC)) return 0.9f;
        if (d_on && (link(NA, ND) || link(ND, NC))) return 0.5f;     // a second, poorer way
        return 0.0f;
    };
    sim.converge({NA, NB, NC}, 8);
    TEST_ASSERT_TRUE(NB == A.next_hop(NC));

    B.set_relay(false);
    sim.round({NA, NB, NC});
    TEST_ASSERT_TRUE(A.next_hop(NC).is_zero());        // one beacon is enough
    TEST_ASSERT_TRUE(C.next_hop(NA).is_zero());
    sim.converge({NA, NB, NC}, 8);
    TEST_ASSERT_TRUE(A.next_hop(NC).is_zero());        // and it is not learned again
    TEST_ASSERT_TRUE(NB == A.next_hop(NB));            // B itself is still reached
    TEST_ASSERT_TRUE(NA == B.next_hop(NA));            // and B reaches its neighbours
    TEST_ASSERT_TRUE(NC == B.next_hop(NC));

    d_on = true;                                       // another relay appears: used, though poorer
    sim.converge({NA, NB, NC, ND}, 12);
    TEST_ASSERT_TRUE(ND == A.next_hop(NC));
    TEST_ASSERT_TRUE(ND == C.next_hop(NA));
    TEST_ASSERT_TRUE(ND == B.next_hop(ND) || NA == B.next_hop(ND) || NC == B.next_hop(ND));   // B learns of D for itself

    B.set_relay(true);                                 // back on: the better way returns
    sim.converge({NA, NB, NC, ND}, 12);
    TEST_ASSERT_TRUE(NB == A.next_hop(NC));
    TEST_ASSERT_TRUE(NB == C.next_hop(NA));
}

// --- routing: asymmetric ring, independent per-direction paths (Req 3) -----
// Strong "clockwise" ring A->B->C->D->A; weak counter-clockwise. The best path
// A->C must differ from the best path C->A.
static void test_asymmetric_per_direction() {
    Router A(NA), B(NB), C(NC), D(ND);
    Sim sim; sim.nodes = {&A, &B, &C, &D};
    sim.q = [](node_id_t f, node_id_t t) -> float {
        // Strong direction = 0.9, weak reverse = 0.1, around the ring.
        if (f == NA && t == NB) return 0.9f;
        if (f == NB && t == NA) return 0.1f;
        if (f == NB && t == NC) return 0.9f;
        if (f == NC && t == NB) return 0.1f;
        if (f == NC && t == ND) return 0.9f;
        if (f == ND && t == NC) return 0.1f;
        if (f == ND && t == NA) return 0.9f;
        if (f == NA && t == ND) return 0.1f;
        return 0.0f;
    };

    sim.converge({NA, NB, NC, ND}, 16);

    // Forward A->C goes the strong clockwise way (via B); return C->A goes the
    // strong clockwise way from C's perspective (via D). Different paths — exactly
    // the asymmetric-routing premise.
    TEST_ASSERT_TRUE(NB == A.next_hop(NC));
    TEST_ASSERT_TRUE(ND == C.next_hop(NA));
}

// --- routing: reroute when the preferred relay goes silent ------------------
static void test_reroute_on_relay_loss() {
    Router A(NA), B(NB), C(NC), D(ND);
    Sim sim; sim.nodes = {&A, &B, &C, &D};
    sim.q = [](node_id_t f, node_id_t t) -> float {
        auto link = [&](node_id_t x, node_id_t y) {
            return (f == x && t == y) || (f == y && t == x);
        };
        if (link(NA, NB)) return 0.9f;   // cheap relay
        if (link(NB, NC)) return 0.9f;
        if (link(NA, ND)) return 0.6f;   // pricier backup relay
        if (link(ND, NC)) return 0.6f;
        return 0.0f;
    };

    sim.converge({NA, NB, NC, ND}, 12);
    TEST_ASSERT_TRUE(NB == A.next_hop(NC));   // prefers the cheap path via B

    // B goes silent. Age everyone past the neighbour timeout and let routes that
    // depended on B fall away.
    sim.now += NEIGHBOR_TIMEOUT_MS + 10000;
    for (Router* n : sim.nodes) n->tick(sim.now);

    sim.converge({NA, NC, ND}, 12);                // B no longer transmits
    TEST_ASSERT_TRUE(ND == A.next_hop(NC));   // rerouted onto the backup
    TEST_ASSERT_TRUE(ND == C.next_hop(NA));
}

// --- administrative link block forces a multi-hop path (Tier-1 "block a link") ---
// All three nodes are in direct range of each other (full triangle). Blocking the
// A<->C link makes A and C route to each other *through B*, even though they could
// hear each other directly.
static void test_blocked_link_forces_relay() {
    Router A(NA), B(NB), C(NC);
    Sim sim; sim.nodes = {&A, &B, &C};
    sim.q = [](node_id_t f, node_id_t t) -> float {
        auto link = [&](node_id_t x, node_id_t y) {
            return (f == x && t == y) || (f == y && t == x);
        };
        if (link(NA, NB) || link(NB, NC) || link(NA, NC)) return 0.9f;  // full mesh
        return 0.0f;
    };

    // Block the direct A<->C link at both ends (what the controller would push to
    // each endpoint to block that link).
    TEST_ASSERT_TRUE(A.block(NC));
    TEST_ASSERT_TRUE(C.block(NA));

    sim.converge({NA, NB, NC}, 8);

    // A and C now reach each other only via B; B still reaches both directly.
    TEST_ASSERT_TRUE(NB == A.next_hop(NC));
    TEST_ASSERT_TRUE(NB == C.next_hop(NA));
    TEST_ASSERT_TRUE(NC == B.next_hop(NC));
    TEST_ASSERT_TRUE(A.is_blocked(NC));
}

// --- a neighbour that stops hearing us ---
// C can hear A but no longer the other way round (here: C blocks A). C's beacons still
// arrive at A, only without a report about A. A must notice and go round through B.
static void test_neighbour_that_stops_hearing_us() {
    Router A(NA), B(NB), C(NC);
    Sim sim; sim.nodes = {&A, &B, &C};
    sim.q = [](node_id_t, node_id_t) -> float { return 0.9f; };       // full mesh
    sim.converge({NA, NB, NC}, 8);
    TEST_ASSERT_TRUE(NC == A.next_hop(NC));                            // direct

    TEST_ASSERT_TRUE(C.block(NA));
    sim.now += NEIGHBOR_TIMEOUT_MS + 10000;
    C.tick(sim.now);                                                   // C forgets A
    sim.converge({NA, NB, NC}, 2);
    TEST_ASSERT_TRUE(NC == A.next_hop(NC));                            // two beacons without us: normal
    sim.converge({NA, NB, NC}, 12);
    TEST_ASSERT_TRUE(NB == A.next_hop(NC));                            // silent: through B
    TEST_ASSERT_TRUE(A.neighbors().find(NC)->q_tx < 0.0f);
    TEST_ASSERT_TRUE(NC == B.next_hop(NC));                            // B is not affected

    C.unblock(NA);                                                     // C hears A again
    sim.converge({NA, NB, NC}, 3);
    TEST_ASSERT_TRUE(NC == A.next_hop(NC));                            // direct again at once
    TEST_ASSERT_FLOAT_WITHIN(0.01f, 0.9f, A.neighbors().find(NC)->q_tx);
}

// Reports rotate: a neighbour with many neighbours names us only every few beacons. That
// alone must never make the link look silent, also when one such beacon is lost.
static void test_rotating_reports_are_not_silence() {
    NeighborTable t; const node_id_t n = nid_from_u32(0x77);
    t.heard(n, 0.9f, 0);
    auto beacon = [&](bool named) { if (named) t.set_tx_report(n, 0.9f); return t.note_report(n, named); };
    beacon(true); beacon(true);                                        // newly met: reported twice
    for (int rot = 0; rot < 6; rot++) {                                // then every 8th beacon
        for (int i = 0; i < 7; i++) TEST_ASSERT_FALSE(beacon(false));
        if (rot != 3) beacon(true);                                    // one report lost on the air
        else TEST_ASSERT_FALSE(beacon(false));
    }
    TEST_ASSERT_TRUE(t.find(n)->q_tx > 0.0f);
    bool silent = false;
    for (int i = 0; i < 34 && !silent; i++) silent = beacon(false);    // now it really stops (the lost report doubled the wait)
    TEST_ASSERT_TRUE(silent);
    TEST_ASSERT_TRUE(t.find(n)->q_tx < 0.0f);
    TEST_ASSERT_FALSE(beacon(false));                                  // said once
}

// --- capability negotiation end to end (Task 2) ---
// Capabilities advertised in a node's announce must reach its neighbours'
// tables so a feature can gate on neighbor_supports(). Simulate two peers whose
// firmware advertises different capability sets and confirm each learns the
// other's, while an unadvertised bit and an unknown neighbour both read false.
static void test_capability_propagation() {
    Router A(NA), B(NB);
    Sim sim; sim.nodes = {&A, &B};
    sim.q = [](node_id_t, node_id_t) { return 0.9f; };   // A<->B in range

    // build_announce() stamps NODE_CAPS; to model heterogeneous peers we deliver
    // announces with explicit cap sets (as if each ran different firmware).
    Announce annA, annB;
    A.build_announce(annA); annA.caps = CAP_SELECTIVE_ACK | CAP_SESSION_ADDR;
    B.build_announce(annB); annB.caps = CAP_SELECTIVE_ACK;   // supports fewer

    A.on_beacon(NB, 0.9f, annB, 1000);
    B.on_beacon(NA, 0.9f, annA, 1000);

    // A learned B's set; B learned A's set.
    TEST_ASSERT_TRUE(A.neighbor_supports(NB, CAP_SELECTIVE_ACK));
    TEST_ASSERT_FALSE(A.neighbor_supports(NB, CAP_SESSION_ADDR));   // B didn't advertise it
    TEST_ASSERT_TRUE(B.neighbor_supports(NA, CAP_SELECTIVE_ACK));
    TEST_ASSERT_TRUE(B.neighbor_supports(NA, CAP_SESSION_ADDR));

    // An unknown neighbour supports nothing (safe default for a mixed mesh).
    TEST_ASSERT_FALSE(A.neighbor_supports(NC, CAP_SELECTIVE_ACK));
}

// A legacy neighbour (announce with no caps -> caps == 0 after decode) is
// learned as supporting nothing, so any capability-gated feature stays off.
static void test_legacy_neighbor_supports_nothing() {
    Router A(NA), B(NB);
    Announce annB; B.build_announce(annB); annB.caps = 0;   // legacy: no capabilities
    A.on_beacon(NB, 0.9f, annB, 1000);
    TEST_ASSERT_FALSE(A.neighbor_supports(NB, CAP_SELECTIVE_ACK));
    TEST_ASSERT_FALSE(A.neighbor_supports(NB, CAP_SESSION_ADDR));
}

void setUp() {}
void tearDown() {}

// A beacon has room for only a few routes and reports. Both rotate, so over successive
// beacons everything is advertised, and nothing is listed twice in one beacon.
// A node that is switched off must be forgotten soon. Four nodes that all hear each other, and a
// fifth, X, that stops. One of the four lost X a little earlier than the rest. Seen on a bench:
// the route to X then went round between the others, one hop longer each time, for 40 minutes.
static int rounds_until_forgotten(bool lossy) {
    static const node_id_t NX = nid_from_u32(0xE);
    Router A(NA), B(NB), C(NC), D(ND), X(NX);
    Sim sim; sim.nodes = {&A, &B, &C, &D, &X};
    bool a_hears_x = true;
    int n = 0;
    sim.q = [&](node_id_t f, node_id_t t) -> float {
        if (f == NX && t == NA && !a_hears_x) return 0.0f;
        if (lossy && ((n + f.b[15] * 3 + t.b[15]) % 4) == 0) return 0.0f;   // a quarter of all beacons lost
        return 0.9f;
    };
    auto step = [&](const std::vector<node_id_t>& on) {
        sim.round(on);
        for (Router* r : sim.nodes) r->tick(sim.now);
        n++;
    };
    for (int i = 0; i < 12; i++) step({NA, NB, NC, ND, NX});
    a_hears_x = false;                                   // A misses X's last beacons
    for (int i = 0; i < 3; i++) step({NA, NB, NC, ND, NX});
    n = 0;
    for (int i = 0; i < 400; i++) {                      // X is off
        step({NA, NB, NC, ND});
        bool any = false;
        for (Router* r : {&A, &B, &C, &D}) if (!r->next_hop(NX).is_zero()) any = true;
        if (!any) {
            // ... and it must stay forgotten
            for (int k = 0; k < 40; k++) {
                step({NA, NB, NC, ND});
                for (Router* r : {&A, &B, &C, &D}) if (!r->next_hop(NX).is_zero()) return 1000 + i;
            }
            return i + 1;
        }
    }
    return 400;
}

// The other side of that: a node that moves away, from next to us to two relays off, must be found
// again. A - B - C in a line; X starts beside A and ends beside C only.
void test_node_that_moves_away_is_found_again() {
    static const node_id_t NX = nid_from_u32(0xE);
    Router A(NA), B(NB), C(NC), X(NX);
    Sim sim; sim.nodes = {&A, &B, &C, &X};
    bool moved = false;
    sim.q = [&](node_id_t f, node_id_t t) -> float {
        auto link = [&](node_id_t x, node_id_t y) { return (f == x && t == y) || (f == y && t == x); };
        if (link(NA, NB) || link(NB, NC)) return 0.9f;
        if (link(NX, NA)) return moved ? 0.0f : 0.9f;
        if (link(NX, NC)) return moved ? 0.9f : 0.0f;
        return 0.0f;
    };
    auto step = [&]() { sim.round({NA, NB, NC, NX}); for (Router* r : sim.nodes) r->tick(sim.now); };
    for (int i = 0; i < 12; i++) step();
    TEST_ASSERT_TRUE(NX == A.next_hop(NX));
    moved = true;
    int n = 0;
    while (n < 60 && !(NB == A.next_hop(NX))) { step(); n++; }
    char m[48]; snprintf(m, sizeof(m), "found again after %d rounds", n);
    TEST_MESSAGE(m);
    // the neighbour timeout, then the time a lost node is not re-learned second-hand, then the news
    TEST_ASSERT_LESS_OR_EQUAL((int)(NEIGHBOR_TIMEOUT_MS / 10000) + GONE_PERIODS + 4, n);
    TEST_ASSERT_TRUE(NC == B.next_hop(NX));
}

void test_switched_off_node_is_forgotten() {
    const int timeout_rounds = (int)(NEIGHBOR_TIMEOUT_MS / 10000);
    const int clean = rounds_until_forgotten(false), lossy = rounds_until_forgotten(true);
    char m[64]; snprintf(m, sizeof(m), "clean=%d lossy=%d", clean, lossy);
    TEST_MESSAGE(m);
    TEST_ASSERT_LESS_OR_EQUAL(timeout_rounds + 4, clean);
    TEST_ASSERT_LESS_OR_EQUAL(timeout_rounds + 8, lossy);
}

void test_announce_rotates_routes() {
    Router R(NA);
    Announce in; in.origin = NB; in.n_reports = 0; in.caps = 0; in.n_routes = 5;
    for (uint8_t i = 0; i < 5; i++) {
        in.routes[i].dst = nid_from_u32(0x100 + i);
        in.routes[i].cost = 16; in.routes[i].hops = 1;
    }
    R.on_beacon(NB, 1.0f, in, 1000);          // R now has self + NB + 5 routes via NB = 7

    bool seen[7] = {};
    for (uint16_t rot = 0; rot < 4; rot++) {             // 2 routes fit: 4 beacons cover 7
        Announce a; R.build_announce(a, rot, MAX_NEIGHBORS, 2);
        TEST_ASSERT_EQUAL_UINT8(7, a.n_routes);
        for (uint8_t s = 0; s < 2; s++) {                // the two that would be serialised
            const node_id_t d = a.routes[s].dst;
            if (d == NA) seen[5] = true;
            if (d == NB) seen[6] = true;
            for (uint8_t i = 0; i < 5; i++) if (d == nid_from_u32(0x100 + i)) seen[i] = true;
        }
        for (uint8_t i = 0; i < a.n_routes; i++)
            for (uint8_t j = (uint8_t)(i + 1); j < a.n_routes; j++)
                TEST_ASSERT_FALSE(a.routes[i].dst == a.routes[j].dst);
    }
    for (uint8_t i = 0; i < 7; i++) TEST_ASSERT_TRUE(seen[i]);
}

// With more neighbours than report slots, every neighbour is still reported in turn.
void test_announce_rotates_reports() {
    Router R(NA);
    Announce empty; empty.n_reports = 0; empty.n_routes = 0; empty.caps = 0;
    for (uint8_t i = 0; i < 6; i++) R.on_beacon(nid_from_u32(0x200 + i), 1.0f, empty, 1000);

    Announce told; R.build_announce(told);
    for (uint8_t i = 0; i < TOLD_ENOUGH; i++) R.announced(told, told.n_reports);
    bool seen[6] = {};
    for (uint16_t rot = 0; rot < 3; rot++) {
        Announce a; R.build_announce(a, rot, 2, 2);
        TEST_ASSERT_EQUAL_UINT8(2, a.n_reports);
        TEST_ASSERT_FALSE(a.reports[0].id == a.reports[1].id);
        for (uint8_t s = 0; s < 2; s++)
            for (uint8_t i = 0; i < 6; i++) if (a.reports[s].id == nid_from_u32(0x200 + i)) seen[i] = true;
    }
    for (uint8_t i = 0; i < 6; i++) TEST_ASSERT_TRUE(seen[i]);
    Announce all; R.build_announce(all);                 // no limit: everything, as before
    TEST_ASSERT_EQUAL_UINT8(6, all.n_reports);

    // A neighbour just met goes first whatever the rotation, and is not listed twice.
    const node_id_t met = nid_from_u32(0x300);
    TEST_ASSERT_TRUE(R.on_beacon(met, 1.0f, empty, 2000));
    for (uint16_t rot = 0; rot < 3; rot++) {
        Announce a; R.build_announce(a, rot, 2, 2);
        TEST_ASSERT_EQUAL_UINT8(2, a.n_reports);
        TEST_ASSERT_TRUE(a.reports[0].id == met);
        TEST_ASSERT_FALSE(a.reports[1].id == met);
    }
}

// After our own restart every neighbour waits for its first report: the first beacon gives
// them all the room there is, and the routes get theirs back once everybody has been told.
void test_first_beacon_reports_everybody() {
    const uint16_t ROOM = 111;                           // a signed beacon: 6 reports, or 2 + 2 routes
    Router R(NA);
    Announce empty; empty.n_reports = 0; empty.n_routes = 0; empty.caps = 0;
    TEST_ASSERT_EQUAL_UINT8(2, R.reports_for(ROOM));
    for (uint8_t i = 0; i < 8; i++) R.on_beacon(nid_from_u32(0x200 + i), 1.0f, empty, 1000);
    TEST_ASSERT_EQUAL_UINT8(8, R.neighbors().untold());

    bool seen[8] = {};
    // 6 of 8; the other 2 and 4 for the second time; the last 4 for the second time; as usual
    const uint8_t want[4] = {6, 6, 4, 2}, left[4] = {2, 0, 0, 0};
    for (uint16_t rot = 0; rot < 4; rot++) {
        Announce a; R.build_announce(a, rot, R.reports_for(ROOM), 2);
        TEST_ASSERT_EQUAL_UINT8(want[rot], a.n_reports);
        if (rot < 2) for (uint8_t s = 0; s < a.n_reports; s++)
            for (uint8_t i = 0; i < 8; i++) if (a.reports[s].id == nid_from_u32(0x200 + i)) seen[i] = true;
        R.announced(a, a.n_reports);
        TEST_ASSERT_EQUAL_UINT8(left[rot], R.neighbors().untold());
    }
    for (uint8_t i = 0; i < 8; i++) TEST_ASSERT_TRUE(seen[i]);
}

// A neighbour's restart shows in the uptime its beacons carry, also when its first beacon
// was lost, and the 18-hour wrap of that counter is not a restart.
void test_neighbour_restart_seen_from_uptime() {
    Router R(NA);
    Announce a; a.origin = NB; a.n_routes = 0; a.caps = 0;
    a.n_reports = 1; a.reports[0].id = NA; a.reports[0].q = 1.0f; a.reports[0].alias = 7;
    Announce empty; empty.origin = NB; empty.n_reports = 0; empty.n_routes = 0; empty.caps = 0;
    Announce out;

    TEST_ASSERT_TRUE(R.on_beacon(NB, 1.0f, a, 1000, 65500));             // met
    R.build_announce(out); R.announced(out, out.n_reports);
    TEST_ASSERT_FALSE(R.on_beacon(NB, 1.0f, empty, 41000, 4));           // 40 s on: wrapped
    TEST_ASSERT_EQUAL_UINT8(7, R.link_addr_for(NB));
    TEST_ASSERT_FALSE(R.on_beacon(NB, 1.0f, empty, 81000, 40));          // sent 4 s late
    TEST_ASSERT_EQUAL_UINT8(0, R.neighbors().untold());

    TEST_ASSERT_TRUE(R.on_beacon(NB, 1.0f, empty, 141000, 30));          // up 30 s, not 100
    TEST_ASSERT_EQUAL_UINT8(ALIAS_NONE, R.link_addr_for(NB));            // its old alias is void
    TEST_ASSERT_EQUAL_UINT8(1, R.neighbors().untold());
    TEST_ASSERT_FALSE(R.on_beacon(NB, 1.0f, a, 151000, 40));             // noticed once only
    TEST_ASSERT_EQUAL_UINT8(7, R.link_addr_for(NB));
    TEST_ASSERT_TRUE(R.on_beacon(NB, 1.0f, a, 171000, 5));               // its report is kept
    TEST_ASSERT_EQUAL_UINT8(7, R.link_addr_for(NB));
}

// The beacon itself is the route to its sender: no self-route needs to be in the announce.
void test_beacon_gives_direct_route() {
    Router R(NA);
    Announce empty; empty.n_reports = 0; empty.n_routes = 0; empty.caps = 0;
    R.on_beacon(NB, 1.0f, empty, 1000);
    TEST_ASSERT_TRUE(R.next_hop(NB) == NB);
    const Route* r = R.routes().find(NB);
    TEST_ASSERT_NOT_NULL(r);
    TEST_ASSERT_EQUAL_UINT8(1, r->hops);
}

// --- failed deliveries move traffic to the spare at once ------------------------
static float full_mesh(node_id_t, node_id_t) { return 0.9f; }

static void test_failed_link_switches_at_once() {
    Router A(NA), B(NB), C(NC);
    Sim sim; sim.nodes = {&A, &B, &C}; sim.q = full_mesh;
    sim.converge({NA, NB, NC}, 6);
    TEST_ASSERT_TRUE(NC == A.next_hop(NC));          // direct
    TEST_ASSERT_TRUE(A.link_failed(NC, sim.now));    // no beacon and no time passes
    TEST_ASSERT_TRUE(NB == A.next_hop(NC));
    TEST_ASSERT_TRUE(NB == A.next_hop(NB));          // the other link is untouched
    TEST_ASSERT_FALSE(A.link_failed(NC, sim.now));   // a second frame lost with it counts once
}

// C is out of range for good: A stays on the relay, whatever B goes on saying.
static void test_failed_link_stays_off_while_silent() {
    Router A(NA), B(NB), C(NC);
    Sim sim; sim.nodes = {&A, &B, &C}; sim.q = full_mesh;
    sim.converge({NA, NB, NC}, 6);
    sim.q = [](node_id_t f, node_id_t t) -> float {
        return ((f == NA && t == NC) || (f == NC && t == NA)) ? 0.0f : 0.9f;
    };
    A.link_failed(NC, sim.now);
    for (int i = 0; i < 20; i++) { sim.round({NA, NB, NC}); TEST_ASSERT_TRUE(NB == A.next_hop(NC)); }
}

// A link that only had a bad moment is used again: after a wait and then its beacons reporting
// us, or at once when it acknowledges a frame. Each further failure keeps it off longer.
static void test_failed_link_comes_back() {
    Router A(NA), B(NB), C(NC);
    Sim sim; sim.nodes = {&A, &B, &C}; sim.q = full_mesh;
    sim.converge({NA, NB, NC}, 6);
    // Four periods in which its reports are not believed, then 1, 2, 4 reports.
    int want[4] = {5, 6, 8, 8};
    for (int k = 0; k < 4; k++) {
        TEST_ASSERT_TRUE(A.link_failed(NC, sim.now));
        int rounds = 0;
        while (!(NC == A.next_hop(NC)) && rounds < 20) { sim.round({NA, NB, NC}); rounds++; }
        TEST_ASSERT_EQUAL_INT(want[k], rounds);
    }
    A.link_failed(NC, sim.now);
    TEST_ASSERT_TRUE(A.link_answered(NC));
    TEST_ASSERT_TRUE(NC == A.next_hop(NC));
    TEST_ASSERT_FALSE(A.link_answered(NC));
}

// Without another way the failed link stays in use, so a node with one neighbour is not cut off.
static void test_failed_link_without_spare_is_kept() {
    Router A(NA), B(NB);
    Sim sim; sim.nodes = {&A, &B}; sim.q = full_mesh;
    sim.converge({NA, NB}, 4);
    TEST_ASSERT_TRUE(A.link_failed(NB, sim.now));
    TEST_ASSERT_TRUE(NB == A.next_hop(NB));
    sim.converge({NA, NB}, 3);
    TEST_ASSERT_TRUE(NB == A.next_hop(NB));
}

// A spare that would come back through us is no spare: C reaches D only by A.
static void test_no_spare_through_ourselves() {
    Router A(NA), C(NC), D(ND);
    Sim sim; sim.nodes = {&A, &C, &D};
    sim.q = [](node_id_t f, node_id_t t) -> float {
        return ((f == NC && t == ND) || (f == ND && t == NC)) ? 0.0f : 0.9f;
    };
    sim.converge({NA, NC, ND}, 6);
    TEST_ASSERT_TRUE(NA == C.next_hop(ND));
    A.link_failed(ND, sim.now);
    TEST_ASSERT_TRUE(ND == A.next_hop(ND));
}

// One-sided link with working traffic: A hears C well, C does not get A's frames. There goes by
// the relay, back stays direct.
static void test_one_sided_link_there_by_relay_back_direct() {
    Router A(NA), B(NB), C(NC);
    Sim sim; sim.nodes = {&A, &B, &C};
    sim.q = [](node_id_t f, node_id_t t) -> float { return (f == NA && t == NC) ? 0.1f : 0.9f; };
    sim.converge({NA, NB, NC}, 8);
    TEST_ASSERT_TRUE(NB == A.next_hop(NC));
    TEST_ASSERT_TRUE(NA == C.next_hop(NA));
}

// A lost neighbour's routes go to the spare when it times out, with no wait for a beacon.
static void test_timeout_uses_spare() {
    Router A(NA), B(NB), C(NC), D(ND);
    Sim sim; sim.nodes = {&A, &B, &C, &D};
    sim.q = [](node_id_t f, node_id_t t) -> float {
        if ((f == NA && t == NC) || (f == NC && t == NA)) return 0.0f;
        return (f == NB || t == NB) ? 0.9f : 0.6f;
    };
    sim.converge({NA, NB, NC, ND}, 8);
    TEST_ASSERT_TRUE(NB == A.next_hop(NC));
    for (int i = 0; i < 9; i++) sim.round({NA, NC, ND});     // B silent
    sim.now += 5000; A.tick(sim.now, 90000, 270000);
    TEST_ASSERT_TRUE(ND == A.next_hop(NC));
}

// --- a neighbour that stops hearing us, or that we stop hearing ------------------
// Beacons every 45 s with the timers running, as on a node. `q` may change under way.
struct Air {
    std::vector<Router*> nodes;
    std::function<float(node_id_t, node_id_t)> q;
    uint32_t now = 1000;
    static constexpr uint32_t P = 45000;
    int lost = 0;                                     // frames given up in deliver()

    Router* get(node_id_t id) { for (Router* n : nodes) if (n->id() == id) return n; return nullptr; }
    void tick() { for (Router* n : nodes) n->tick(now, P * 9, P * 27); }
    void beacons() {
        std::vector<Announce> ann(nodes.size());
        for (size_t i = 0; i < nodes.size(); i++) { nodes[i]->build_announce(ann[i]); nodes[i]->announced(ann[i], ann[i].n_reports); }
        for (size_t i = 0; i < nodes.size(); i++)
            for (Router* r : nodes) {
                float k = r == nodes[i] ? 0.0f : q(nodes[i]->id(), r->id());
                if (k > 0.0f) r->on_beacon(nodes[i]->id(), k, ann[i], now);
            }
    }
    void run(int periods) { for (int i = 0; i < periods; i++) { beacons(); for (int k = 0; k < 3; k++) { now += P / 3; tick(); } } }

    // One packet from `at` to `dst`, hop by hop as the firmware does it: a frame needs the hop
    // to work, its ACK the way back. Without the ACK the sender gives the link up and sends the
    // frame once more by its new route; a frame that did arrive travels on regardless.
    bool deliver(node_id_t at, node_id_t dst, int ttl = 6) {
        if (at == dst) return true;
        if (ttl == 0) return false;
        Router* x = get(at);
        node_id_t nh = x->next_hop(dst);
        if (nh.is_zero()) return false;
        const bool there = q(at, nh) > 0.0f, back = q(nh, at) > 0.0f;
        bool ok = there && deliver(nh, dst, ttl - 1);
        if (there && back) { x->link_answered(nh); x->frame_heard(nh, now); return ok; }
        lost++;
        x->link_failed(nh, now);
        node_id_t again = x->next_hop(dst);
        if (!again.is_zero() && again != nh && q(at, again) > 0.0f) {
            if (q(again, at) > 0.0f) x->link_answered(again);
            if (deliver(again, dst, ttl - 1)) ok = true;
        }
        return ok;
    }
    bool message(node_id_t from, node_id_t to) { return deliver(from, to) && deliver(to, from); }   // and its receipt
};

// What we report about a neighbour falls when its beacons stop, and one or two lost beacons
// are not enough to leave a good link for a relay.
static void test_report_falls_when_beacons_stop() {
    Router A(NA), B(NB), C(NC);
    Air air; air.nodes = {&A, &B, &C};
    bool c_heard = true;
    air.q = [&](node_id_t f, node_id_t t) -> float { return (f == NC && t == NA && !c_heard) ? 0.0f : 0.9f; };
    air.run(8);
    auto reported = [&]() { Announce a; A.build_announce(a); for (uint8_t i = 0; i < a.n_reports; i++) if (a.reports[i].id == NC) return a.reports[i].q; return -1.0f; };
    TEST_ASSERT_FLOAT_WITHIN(0.01f, 0.9f, reported());

    for (int lost = 1; lost <= 2; lost++) {             // one or two beacons lost: nothing moves
        c_heard = false; air.run(lost); c_heard = true; air.run(2);
        TEST_ASSERT_FLOAT_WITHIN(0.01f, 0.9f, reported());
        TEST_ASSERT_TRUE(NC == A.next_hop(NC));
        TEST_ASSERT_TRUE(NA == C.next_hop(NA));
    }

    c_heard = false; air.run(3); c_heard = true;        // three in a row: it shows, and comes back
    TEST_ASSERT_TRUE(reported() < 0.9f * 0.5f);
    air.run(8);
    TEST_ASSERT_FLOAT_WITHIN(0.02f, 0.9f, reported());
    TEST_ASSERT_TRUE(NC == A.next_hop(NC));
    TEST_ASSERT_TRUE(NA == C.next_hop(NA));

    c_heard = false; air.run(4);                         // gone
    TEST_ASSERT_TRUE(reported() < 0.9f * 0.4f);
    TEST_ASSERT_TRUE(NB == A.next_hop(NC));              // no traffic was needed to notice
    TEST_ASSERT_TRUE(NB == C.next_hop(NA));
    air.run(3);
    TEST_ASSERT_TRUE(reported() < 0.9f * 0.15f);
}

// The drive of 2026-12-27. A sends strongly and hears poorly: parked a mile out, C (and D)
// still hear A, but A hears only the repeater on the pole, R. A message and its receipt must
// get through from the first try, and go on doing so for as long as A stays there.
static void test_parked_node_that_hears_only_the_repeater() {
    const node_id_t NR = NB;
    Router A(NA), R(NR), C(NC), D(ND);
    Air air; air.nodes = {&A, &R, &C, &D};
    bool away = false;
    air.q = [&](node_id_t f, node_id_t t) -> float {
        if (away && t == NA && f != NR) return 0.0f;     // A hears nobody but R
        return 0.9f;
    };
    air.run(8);
    TEST_ASSERT_TRUE(air.message(NA, NC));
    TEST_ASSERT_EQUAL_INT(0, air.lost);

    away = true;
    for (int step = 1; step <= 48; step++) {             // 12 minutes in steps of 15 s
        air.now += 15000; air.tick();
        if (step % 3 == 0) air.beacons();                // every 45 s
        if (step % 2 == 0)                               // a message every 30 s, each way in turn
            TEST_ASSERT_TRUE_MESSAGE(step % 4 ? air.message(NA, NC) : air.message(NC, NA), "message or receipt lost");
    }
    // Only the first message and its receipt ran into the dead link, once each.
    TEST_ASSERT_EQUAL_INT(2, air.lost);
    TEST_ASSERT_TRUE(NR == A.next_hop(NC));
    TEST_ASSERT_TRUE(NR == C.next_hop(NA));
    TEST_ASSERT_TRUE(NR == D.next_hop(NA));              // D sent nothing and knows it too

    away = false; air.run(6);                            // back home: direct again
    TEST_ASSERT_TRUE(NC == A.next_hop(NC));
    TEST_ASSERT_TRUE(NA == C.next_hop(NA));
    TEST_ASSERT_TRUE(air.message(NA, NC));
}

// Seen on the bench, 2027-01-01: a node moved out of reach of the house, and only a far repeater
// hears and is heard by it. The house still hears its beacons (one way), two hops from that
// repeater. Its own beacons always carry its newest count, and what comes round through two
// relays is always a count behind, so the house kept the dead direct link and refused the
// working route for good.
static void test_moved_node_reached_through_two_relays() {
    const node_id_t NM = NA, NFAR = NB, NHOME = NC, NDESK = ND;
    Router M(NM), Far(NFAR), Home(NHOME), Desk(NDESK);
    Air air; air.nodes = {&M, &Far, &Home, &Desk};
    bool away = false;
    air.q = [&](node_id_t f, node_id_t t) -> float {
        if ((f == NDESK && t == NFAR) || (f == NFAR && t == NDESK)) return 0.0f;   // the desk never reaches the far repeater
        if (away && t == NM && f != NFAR) return 0.0f;                             // the moved node hears the far repeater only
        return 0.9f;
    };
    air.run(8);
    TEST_ASSERT_TRUE(air.message(NDESK, NM));
    away = true;
    air.run(8);                                           // six minutes
    TEST_ASSERT_TRUE_MESSAGE(NHOME == Desk.next_hop(NM), "the desk must go through the house repeater");
    TEST_ASSERT_TRUE_MESSAGE(NFAR == Home.next_hop(NM), "the house repeater must go through the far one");
    TEST_ASSERT_TRUE(NFAR == M.next_hop(NDESK));
    air.lost = 0;
    for (int i = 0; i < 6; i++) {
        TEST_ASSERT_TRUE_MESSAGE(i % 2 ? air.message(NM, NDESK) : air.message(NDESK, NM), "message or receipt lost");
        air.run(1);
    }
    TEST_ASSERT_EQUAL_INT(0, air.lost);
    TEST_ASSERT_TRUE(NHOME == Desk.next_hop(NM));         // and it stays there
    away = false; air.run(8);                             // back at the house: direct again
    TEST_ASSERT_TRUE(NM == Desk.next_hop(NM));
    TEST_ASSERT_TRUE(air.message(NDESK, NM));
}

// The same with no traffic at all while parked: after four minutes the first message goes
// through the repeater without a single lost frame.
static void test_parked_node_idle_then_message() {
    const node_id_t NR = NB;
    Router A(NA), R(NR), C(NC);
    Air air; air.nodes = {&A, &R, &C};
    bool away = false;
    air.q = [&](node_id_t f, node_id_t t) -> float { return (away && t == NA && f != NR) ? 0.0f : 0.9f; };
    air.run(8);
    away = true; air.run(5);
    TEST_ASSERT_TRUE(air.message(NA, NC));
    TEST_ASSERT_TRUE(air.message(NC, NA));
    TEST_ASSERT_EQUAL_INT(0, air.lost);
}


// --- sequence numbers --------------------------------------------------------------
static const node_id_t NX = nid_from_u32(0xE0);
static Announce says(node_id_t dst, uint16_t seq, float cost, uint8_t hops, uint16_t own = 1) {
    Announce a; a.caps = 0; a.has_seq = true; a.seq = own;
    a.n_reports = 1; a.reports[0].id = NA; a.reports[0].q = 1.0f; a.reports[0].alias = 3;   // it hears A well
    a.n_routes = 1; a.routes[0].dst = dst; a.routes[0].seq = seq; a.routes[0].cost = cost; a.routes[0].hops = hops;
    return a;
}

// News of a destination is taken from another neighbour only if it is newer than the best we
// held, or as new and nearer. Anything else may be our own route on its way back to us.
static void test_old_news_is_refused() {
    Router A(NA);
    A.on_beacon(NB, 1.0f, says(NX, 10, 2.0f, 2), 1000);
    TEST_ASSERT_TRUE(NB == A.next_hop(NX));

    A.on_beacon(NC, 1.0f, says(NX, 10, 4.0f, 3), 2000);          // as new, and farther: no spare
    TEST_ASSERT_FALSE(A.routes().find(NX)->has_alt());
    A.on_beacon(NC, 1.0f, says(NX, 9, 0.5f, 3), 3000);           // nearer, but older
    TEST_ASSERT_FALSE(A.routes().find(NX)->has_alt());
    A.on_beacon(NC, 1.0f, says(NX, 10, 2.5f, 3), 4000);          // as new and nearer than we ever were: a spare
    TEST_ASSERT_TRUE(A.routes().find(NX)->has_alt());
    A.on_beacon(NC, 1.0f, says(NX, 10, 4.0f, 3), 5000);          // and it is one no longer
    TEST_ASSERT_FALSE(A.routes().find(NX)->has_alt());

    A.on_beacon(NB, 1.0f, says(NX, 10, COST_INF, MAX_HOPS + 1), 6000);   // B lost it
    TEST_ASSERT_TRUE(A.next_hop(NX).is_zero());
    A.on_beacon(NC, 1.0f, says(NX, 10, 4.0f, 3), 7000);          // C still has our old route
    TEST_ASSERT_TRUE(A.next_hop(NX).is_zero());
    for (uint32_t t = 10000; t <= 300000; t += 10000) {          // and goes on saying so
        A.on_beacon(NB, 1.0f, says(NX, 10, COST_INF, MAX_HOPS + 1), t);
        A.on_beacon(NC, 1.0f, says(NX, 10, 4.0f, 3), t + 1);
        A.tick(t + 2);
        TEST_ASSERT_TRUE(A.next_hop(NX).is_zero());
    }
    A.on_beacon(NC, 1.0f, says(NX, 11, 4.0f, 3), 301000);        // X spoke again: taken at once
    TEST_ASSERT_TRUE(NC == A.next_hop(NX));
}

// The count is a circle of 65536: just past the wrap is newer, half the circle away is not.
static void test_count_wraps() {
    RoutingTable t; t.set_self(NA, 0);
    TEST_ASSERT_TRUE(t.offer(NX, NB, 3.0f, 3, 1000, 65534, 2.0f));
    t.offer(NX, NC, 9.0f, 3, 2000, 3, 8.0f);                     // 5 on, across the wrap
    TEST_ASSERT_TRUE(t.find(NX)->has_alt());
    t.withdraw(NX, NB);
    TEST_ASSERT_TRUE(NC == t.next_hop(NX));
    t.offer(NX, NB, 4.5f, 3, 3000, 65534, 3.5f);                 // the old count is old now, and no nearer than we were
    TEST_ASSERT_FALSE(t.find(NX)->has_alt());
    t.offer(NX, NB, 12.0f, 3, 4000, 65534, 2.0f);                // nearer than we were at that count: not our own word
    TEST_ASSERT_TRUE(t.find(NX)->has_alt());
    t.offer(NX, NB, 12.0f, 3, 5000, 65527, 0.5f);                // from before what we remember
    TEST_ASSERT_FALSE(t.find(NX)->has_alt());
}

// X is switched off. A and B both heard it themselves, and each still says so. As A's link
// fades, B's word is cheaper, but it is exactly as old as A's own: A must not take it, or the
// two keep the dead node alive between them. When B really still hears X, its count is newer.
static void test_fading_link_and_equally_old_word() {
    for (int alive = 0; alive < 2; alive++) {
        Router A(NA);
        Announce x; x.n_reports = 1; x.reports[0].id = NA; x.reports[0].q = 1.0f; x.reports[0].alias = 3;
        x.n_routes = 0; x.caps = 0; x.has_seq = true;
        uint32_t t = 1000; uint16_t xs = 1;
        for (int i = 0; i < 6; i++, t += 10000) {
            x.seq = xs; A.on_beacon(NX, 1.0f, x, t);
            A.on_beacon(NB, 1.0f, says(NX, xs, 1.0f, 1), t + 100);
            A.tick(t + 200); xs++;
        }
        TEST_ASSERT_TRUE(NX == A.next_hop(NX));
        const uint16_t last = (uint16_t)(xs - 1);
        bool via_b = false, any = false;
        for (int i = 0; i < 12; i++, t += 10000) {               // A hears X no more
            A.on_beacon(NB, 1.0f, says(NX, alive ? xs++ : last, 1.0f, 1), t + 100);
            A.tick(t + 200);
            if (NB == A.next_hop(NX)) via_b = true;
            if (!A.next_hop(NX).is_zero()) any = true;
        }
        if (alive) {
            TEST_ASSERT_TRUE(NB == A.next_hop(NX));              // X moved out of A's range only
        } else {
            TEST_ASSERT_FALSE(via_b);
            TEST_ASSERT_TRUE(A.next_hop(NX).is_zero());          // gone with the neighbour timeout
            TEST_ASSERT_TRUE(any);
        }
    }
}

// A node that restarts begins its count at 1. Its neighbour keeps the count it remembers and
// says it in its very next beacon; the node carries on above it. Nothing is written to flash.
static void test_restarted_node_learns_its_count() {
    for (int off = 0; off < 2; off++) {                          // back at once; back after it was given up
        Router A(NA); Router* B = new Router(NB);
        uint32_t t = 1000;
        auto swap = [&]() {
            Announce a, b; A.build_announce(a, 0, 2, 2); B->build_announce(b, 0, 2, 2);
            A.announced(a, a.n_reports); B->announced(b, b.n_reports);
            A.on_beacon(NB, 1.0f, b, t); B->on_beacon(NA, 1.0f, a, t); t += 10000; A.tick(t); B->tick(t);
        };
        for (int i = 0; i < 40; i++) swap();
        const uint16_t old = A.routes().find(NB)->seq;
        TEST_ASSERT_EQUAL_UINT16(40, old);
        delete B; B = new Router(NB);
        if (off) {
            for (int i = 0; i < 12; i++) { t += 10000; A.tick(t); }
            TEST_ASSERT_TRUE(A.next_hop(NB).is_zero());
        }
        TEST_ASSERT_EQUAL_UINT16(1, B->seq());

        Announce b; B->build_announce(b, 0, 2, 2); B->announced(b, b.n_reports);
        A.on_beacon(NB, 1.0f, b, t);
        TEST_ASSERT_TRUE(NB == A.next_hop(NB));                  // heard itself: believed whatever its count
        TEST_ASSERT_EQUAL_UINT16(old, A.routes().find(NB)->seq); // and ours is kept
        Announce a; A.build_announce(a, 7, 2, 2);                // whatever the rotation
        TEST_ASSERT_TRUE(a.routes[0].dst == NB);
        TEST_ASSERT_EQUAL_UINT16(old, a.routes[0].seq);
        A.announced(a, a.n_reports);
        B->on_beacon(NA, 1.0f, a, t);
        TEST_ASSERT_EQUAL_UINT16(old + 1, B->seq());

        B->build_announce(b, 0, 2, 2);
        TEST_ASSERT_EQUAL_UINT16(old + 1, b.seq);
        A.on_beacon(NB, 1.0f, b, t + 10000);
        TEST_ASSERT_EQUAL_UINT16(old + 1, A.routes().find(NB)->seq);
        delete B;
    }
}

// A node that does not relay still tells a restarted neighbour its count, without offering it
// as a route to anyone.
static void test_count_is_told_without_relaying() {
    Router A(NA); A.set_relay(false);
    Announce b; b.n_reports = 0; b.n_routes = 0; b.caps = 0; b.has_seq = true;
    b.seq = 500; A.on_beacon(NB, 1.0f, b, 1000);
    b.seq = 1;   A.on_beacon(NB, 1.0f, b, 11000);
    Announce a; A.build_announce(a, 0, 2, 2);
    TEST_ASSERT_TRUE(a.routes[0].dst == NB);
    TEST_ASSERT_EQUAL_UINT16(500, a.routes[0].seq);
    TEST_ASSERT_GREATER_THAN_UINT8(MAX_HOPS, a.routes[0].hops);
}

int main(int, char**) {
    UNITY_BEGIN();
    RUN_TEST(test_link_metric_monotonic_and_clamped);
    RUN_TEST(test_link_metric_ewma);
    RUN_TEST(test_line_topology);
    RUN_TEST(test_node_that_does_not_relay);
    RUN_TEST(test_asymmetric_per_direction);
    RUN_TEST(test_reroute_on_relay_loss);
    RUN_TEST(test_blocked_link_forces_relay);
    RUN_TEST(test_capability_propagation);
    RUN_TEST(test_legacy_neighbor_supports_nothing);
    RUN_TEST(test_announce_rotates_routes);
    RUN_TEST(test_neighbour_that_stops_hearing_us);
    RUN_TEST(test_rotating_reports_are_not_silence);
    RUN_TEST(test_announce_rotates_reports);
    RUN_TEST(test_first_beacon_reports_everybody);
    RUN_TEST(test_neighbour_restart_seen_from_uptime);
    RUN_TEST(test_beacon_gives_direct_route);
    RUN_TEST(test_failed_link_switches_at_once);
    RUN_TEST(test_failed_link_stays_off_while_silent);
    RUN_TEST(test_failed_link_comes_back);
    RUN_TEST(test_failed_link_without_spare_is_kept);
    RUN_TEST(test_no_spare_through_ourselves);
    RUN_TEST(test_one_sided_link_there_by_relay_back_direct);
    RUN_TEST(test_timeout_uses_spare);
    RUN_TEST(test_report_falls_when_beacons_stop);
    RUN_TEST(test_parked_node_that_hears_only_the_repeater);
    RUN_TEST(test_parked_node_idle_then_message);
    RUN_TEST(test_moved_node_reached_through_two_relays);
    RUN_TEST(test_switched_off_node_is_forgotten);
    RUN_TEST(test_node_that_moves_away_is_found_again);
    RUN_TEST(test_old_news_is_refused);
    RUN_TEST(test_count_wraps);
    RUN_TEST(test_fading_link_and_equally_old_word);
    RUN_TEST(test_restarted_node_learns_its_count);
    RUN_TEST(test_count_is_told_without_relaying);
    return UNITY_END();
}
