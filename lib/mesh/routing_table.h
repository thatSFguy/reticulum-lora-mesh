// routing_table.h — distance-vector routes with per-direction cost.
//
// Babel-inspired DV (Babel is proven on exactly this kind of lossy/asymmetric
// link). The key to independent forward/return paths is that the link
// cost used to reach a neighbour is DIRECTIONAL — it's the cost of frames
// travelling *toward* that neighbour (1/q_tx). Because each node computes its own
// routes using its own directional costs, the path A->C and the path C->A fall
// out independently; they are never required to match.
//
// Loop avoidance: sequence numbers and a feasibility rule, as in Babel. Every node counts
// its own beacons, and a route carries its destination's count from when the news left it.
// For each destination a node keeps the best it ever held: the newest count, and the least
// cost at that count. The neighbour a route goes by may always refresh it. Another neighbour
// is believed only if its count is newer, or the same and its own cost below that least cost:
// then it cannot be routing through us, so no circle can form. Counts are 16 bits and compared
// as a circle: "newer" is ahead by less than half of it.
// A hop-count ceiling stays as a backstop.
#pragma once

#include <stdint.h>
#include "mesh_types.h"

namespace mesh {

constexpr uint8_t MAX_ROUTES = 64;
constexpr uint8_t  FD_OLD   = 6;        // counts before the newest whose best cost is remembered
constexpr uint16_t FD_NEVER = 0xFFFF;
constexpr float    FD_SCALE = 32.0f;
constexpr uint8_t MAX_HOPS   = 16;     // hop ceiling == "infinity" for this DV
constexpr float   COST_INF   = 1.0e6f; // unreachable
constexpr uint8_t MAX_GONE   = 8;      // destinations remembered as lost at one time

struct Route {
    node_id_t dst        = {};
    node_id_t next_hop   = {};
    float     cost       = COST_INF;
    uint8_t   hops       = 0;
    uint32_t  updated_ms = 0;
    bool      used       = false;
    // The best route to `dst` by another neighbour, taken when the first one fails.
    // alt_hop all zero = none.
    node_id_t alt_hop    = {};
    float     alt_cost   = COST_INF;
    uint32_t  alt_ms     = 0;
    uint8_t   alt_hops   = 0;
    // Sequence numbers. `seq` is the destination's own counter as this route carries it, `adv`
    // what the next hop said the destination costs it. `fd_*` is the best we ever held:
    // another neighbour's offer is taken only if it is newer, or as new and nearer than that.
    uint16_t  seq        = 0;
    float     adv        = 0.0f;
    uint16_t  alt_seq    = 0;
    float     alt_adv    = 0.0f;
    uint16_t  fd_seq     = 0;
    float     fd_cost    = COST_INF;
    // The same for the counts just before `fd_seq`: fd_old[0] is for fd_seq - 1, and so on, as
    // cost * FD_SCALE rounded down. FD_NEVER = we held the route and that count passed us by;
    // 0 = not known (before the route, or before it was lost): refused. The destination's
    // own beacons bring a new count every period, and a route that comes round through relays is
    // a few counts behind by then. Judged against `fd_seq` alone it is always "old", and a
    // node that still hears the destination (however badly, or one way only) never takes the
    // working route. Judged against what we held at ITS count, it is taken when it is nearer
    // than that: it cannot be our own word coming back, which would cost more.
    uint16_t  fd_old[FD_OLD] = {0, 0, 0, 0, 0, 0};
    // Outside that rule, one thing is kept: a spare by a neighbour that hears the destination
    // itself (two hops). It takes over when the route in use fails or is withdrawn, or when it
    // is cheaper at a moment the destination itself was just heard. Never for its cost alone:
    // when the destination has gone, every neighbour's word of it is equally old.
    bool      fallback   = false;   // the route in use was taken that way and has not passed the rule since

    bool has_alt() const { return !alt_hop.is_zero(); }
};

// A destination we lost every route to. For a short while (`tell`) we say so in our beacons, so
// nodes that route to it through us drop it too. For much longer we remember the best count and
// cost we held: an offer that does not beat them is our own old route on its way back. Without
// this, a node that is switched off goes round between the others, one hop longer each time,
// until the hop ceiling. News that really is newer passes at once, however long this is kept.
struct Gone {
    node_id_t dst     = {};
    float     cost    = COST_INF;   // the least it cost us at `seq`
    uint32_t  at_ms   = 0;
    uint16_t  seq     = 0;          // the newest count we held for it
    bool      tell    = false;      // still announced as unreachable
    bool      used    = false;
};

class RoutingTable {
public:
    // Pin the self-route (dst == me, cost 0). Never overwritten by offers.
    void set_self(node_id_t me, uint32_t now_ms);

    // Offer a candidate route to `dst` via `next_hop`. Taken if it's strictly
    // better, OR if it comes from the current next hop (so worsening/withdrawal of
    // the in-use path is honoured); otherwise the best of the rest is kept as the spare.
    // Rejected if it exceeds the hop/cost ceiling.
    // `seq` = the destination's count that came with the offer, `adv` = what the destination
    // costs the neighbour that offers it (`cost` less our link to that neighbour).
    // An offer by another neighbour than the one in use must pass the feasibility rule above;
    // the spare is checked again at the moment it takes over.
    // Heard from the destination itself (next_hop == dst) it is always believed. With a count
    // behind the one remembered (it restarted) the remembered count is kept: see Router.
    // Returns true if the route in use changed or was refreshed.
    bool offer(node_id_t dst, node_id_t next_hop, float cost, uint8_t hops, uint32_t now_ms,
               uint16_t seq = 0, float adv = 0.0f);

    const Route* find(node_id_t dst) const;

    // Next hop to reach `dst`, or 0 if no route.
    node_id_t next_hop(node_id_t dst) const;

    // Drop routes older than `timeout_ms` (self-route exempt), spares after a third of it.
    // A lost destination is announced as unreachable for `hold_ms` and remembered for `fd_hold_ms`.
    void prune(uint32_t now_ms, uint32_t timeout_ms, uint32_t hold_ms = 0, uint32_t fd_hold_ms = 600000);

    // The least `dst` cost us before we lost it; COST_INF when it is not remembered as lost.
    float lost_cost(node_id_t dst) const;
    const Gone* gone_at(uint8_t i) const { return &gone_[i]; }   // iterate 0..MAX_GONE, check .used

    // `dst` itself was just heard, so it is there. If our own link to it is the dearer one (it
    // hears us badly), a spare by a neighbour that hears it too may take over.
    void heard(node_id_t dst);

    // `via` no longer offers a way to `dst` (it goes through us now).
    void withdraw(node_id_t dst, node_id_t via);

    // The link to `via` became dearer or cheaper by `delta`: every route over it does too,
    // and a spare that is now better takes over at once.
    // `failed` = frames to `via` went unanswered: a fallback spare may take over too.
    void shift_via(node_id_t via, float delta, bool failed = false);

    // Drop every route whose next hop is `via` (used when a neighbour dies, for
    // immediate reroute instead of waiting for the timeout). The spare takes over, except
    // for the route to `via` itself.
    void drop_via(node_id_t via);

    uint8_t count() const;
    const Route* at(uint8_t i) const { return &slots_[i]; }  // iterate 0..MAX_ROUTES, check .used

private:
    Route*   find_mut(node_id_t dst);
    Route*   alloc(node_id_t dst);
    static void drop_alt(Route& r);
    static void fd_note(Route& r);
    Gone* gone_for(node_id_t dst);
    void promote(Route& r);             // the spare replaces the route; without one it is gone
    bool settle(Route& r, bool fallback = false);   // swap the two if the spare is better
    void lose(Route& r);                // no way left to r.dst: forget it and remember that

    node_id_t self_ = {};
    Route     slots_[MAX_ROUTES];
    Gone      gone_[MAX_GONE];
    uint32_t  now_ms_ = 0;              // the latest time any caller gave
};

} // namespace mesh
