#include "routing_table.h"

namespace mesh {

Route* RoutingTable::find_mut(node_id_t dst) {
    for (uint8_t i = 0; i < MAX_ROUTES; i++) {
        if (slots_[i].used && slots_[i].dst == dst) return &slots_[i];
    }
    return nullptr;
}

const Route* RoutingTable::find(node_id_t dst) const {
    for (uint8_t i = 0; i < MAX_ROUTES; i++) {
        if (slots_[i].used && slots_[i].dst == dst) return &slots_[i];
    }
    return nullptr;
}

Route* RoutingTable::alloc(node_id_t dst) {
    for (uint8_t i = 0; i < MAX_ROUTES; i++) {
        if (!slots_[i].used) {
            slots_[i] = Route{};
            slots_[i].used = true;
            slots_[i].dst  = dst;
            return &slots_[i];
        }
    }
    return nullptr;  // table full
}

void RoutingTable::set_self(node_id_t me, uint32_t now_ms) {
    self_ = me;
    now_ms_ = now_ms;
    Route* r = find_mut(me);
    if (!r) r = alloc(me);
    if (!r) return;
    r->dst        = me;
    r->next_hop   = me;
    r->cost       = 0.0f;
    r->hops       = 0;
    r->updated_ms = now_ms;
}

static const float EPS = 1e-4f;

static bool newer(uint16_t a, uint16_t b) { return (int16_t)(a - b) > 0; }
// May a neighbour that says "seq, costs me adv" be believed, against the best we held?
static bool feasible(uint16_t fd_seq, float fd_cost, uint16_t seq, float adv) {
    return newer(seq, fd_seq) || (seq == fd_seq && adv < fd_cost - EPS);
}
static uint16_t fd_pack(float cost) {
    const float v = cost * FD_SCALE;
    return v >= 65534.0f ? (uint16_t)65534 : (uint16_t)v;      // rounded down: never more lenient
}
// The same against a route, which also remembers the counts just before its newest. A count
// that passed while we held the route cannot be our own word; one from before what we
// remember, or from before we had the route, is refused.
static bool feasible(const Route& r, uint16_t seq, float adv) {
    if (feasible(r.fd_seq, r.fd_cost, seq, adv)) return true;
    const uint16_t back = (uint16_t)(r.fd_seq - seq);
    if (back == 0 || back > FD_OLD || r.fd_cost >= COST_INF) return false;
    const uint16_t held = r.fd_old[back - 1];
    return held == FD_NEVER || adv * FD_SCALE < (float)held - EPS;
}

void RoutingTable::drop_alt(Route& r) { r.alt_hop = node_id_t{}; r.alt_cost = COST_INF; }

void RoutingTable::fd_note(Route& r) {
    if (r.fd_cost >= COST_INF) {                         // the first route to it
        for (uint8_t i = 0; i < FD_OLD; i++) r.fd_old[i] = 0;
        r.fd_seq = r.seq; r.fd_cost = r.cost;
    } else if (newer(r.seq, r.fd_seq)) {
        // Move what we remember along by the counts that passed; the ones in between we never held.
        const uint16_t step = (uint16_t)(r.seq - r.fd_seq);
        for (int i = FD_OLD - 1; i >= 0; i--) {
            const int from = i - (int)step;
            r.fd_old[i] = from >= 0 ? r.fd_old[from] : (from == -1 ? fd_pack(r.fd_cost) : FD_NEVER);
        }
        r.fd_seq = r.seq; r.fd_cost = r.cost;
    } else if (r.seq == r.fd_seq) {
        if (r.cost < r.fd_cost) r.fd_cost = r.cost;
    } else {
        // A route at an earlier count is in use now: what we hold at that count got nearer.
        const uint16_t back = (uint16_t)(r.fd_seq - r.seq);
        if (back <= FD_OLD && fd_pack(r.cost) < r.fd_old[back - 1]) r.fd_old[back - 1] = fd_pack(r.cost);
    }
}

Gone* RoutingTable::gone_for(node_id_t dst) {
    for (uint8_t i = 0; i < MAX_GONE; i++) if (gone_[i].used && gone_[i].dst == dst) return &gone_[i];
    return nullptr;
}

void RoutingTable::lose(Route& r) {
    r.used = false;
    Gone* g = gone_for(r.dst);
    if (!g) {
        g = &gone_[0];                                   // a free place, else the oldest
        for (uint8_t i = 0; i < MAX_GONE; i++) {
            if (!gone_[i].used) { g = &gone_[i]; break; }
            if ((int32_t)(gone_[i].at_ms - g->at_ms) < 0) g = &gone_[i];
        }
        *g = Gone{};
        g->used = true;
        g->dst  = r.dst;
    }
    g->seq = r.fd_seq; g->cost = r.fd_cost;
    g->at_ms = now_ms_;
    g->tell = true;
}

float RoutingTable::lost_cost(node_id_t dst) const {
    for (uint8_t i = 0; i < MAX_GONE; i++) if (gone_[i].used && gone_[i].dst == dst) return gone_[i].cost;
    return COST_INF;
}

// May the spare take over? Heard from the destination itself, or passing the rule: yes. A spare
// whose neighbour hears the destination itself (two hops): when `fallback` allows.
static bool alt_ok(const Route& r, bool fallback) {
    if (!r.has_alt()) return false;
    if (r.alt_hop == r.dst || feasible(r, r.alt_seq, r.alt_adv)) return true;
    return fallback && r.alt_hops == 2;
}

void RoutingTable::promote(Route& r) {
    if (!alt_ok(r, true)) { lose(r); return; }
    r.fallback = !alt_ok(r, false);
    r.next_hop = r.alt_hop; r.cost = r.alt_cost; r.hops = r.alt_hops; r.updated_ms = r.alt_ms;
    r.seq = r.alt_seq; r.adv = r.alt_adv;
    drop_alt(r);
    fd_note(r);
}

bool RoutingTable::settle(Route& r, bool fallback) {
    if (!r.has_alt() || r.alt_cost >= r.cost - EPS) return false;
    if (!alt_ok(r, fallback)) {
        if (r.alt_hops != 2) drop_alt(r);      // it passed the rule once and no longer does
        return false;
    }
    const Route old = r;
    promote(r);
    r.alt_hop = old.next_hop; r.alt_cost = old.cost; r.alt_hops = old.hops; r.alt_ms = old.updated_ms;
    r.alt_seq = old.seq; r.alt_adv = old.adv;
    return true;
}

bool RoutingTable::offer(node_id_t dst, node_id_t next_hop, float cost,
                         uint8_t hops, uint32_t now_ms, uint16_t seq, float adv) {
    if (dst == self_) return false;            // never override the self-route
    now_ms_ = now_ms;
    Route* r = find_mut(dst);
    if (hops > MAX_HOPS || cost >= COST_INF) {
        // Unreachable advertisement: a withdrawal, if we had the route from there.
        const bool in_use = r && r->next_hop == next_hop;
        withdraw(dst, next_hop);
        return in_use;
    }
    const bool direct = next_hop == dst;       // heard itself: always believed, whatever its counter

    if (!r) {
        Gone* g = gone_for(dst);
        if (g && !direct && !feasible(g->seq, g->cost, seq, adv)) return false;   // our own old route coming back
        // Heard itself, with a count behind the one we remember: it restarted. Keep ours, so
        // that it reads it in our beacon and carries on from there.
        if (g && direct && newer(g->seq, seq)) { seq = g->seq; }
        r = alloc(dst);
        if (!r) return false;                  // table full
        r->next_hop = next_hop;
        r->cost     = cost;
        r->hops     = hops;
        r->updated_ms = now_ms;
        r->seq = seq; r->adv = adv;
        r->fallback = false;
        if (g) { r->fd_seq = g->seq; r->fd_cost = g->cost; }
        if (g) g->used = false;
        fd_note(*r);
        return true;
    }

    // The neighbour hears the destination itself (it says one hop), so its route does not come
    // back through us as long as that holds.
    const bool near = hops == 2;
    const bool ok = direct || feasible(*r, seq, adv);

    if (r->next_hop == next_hop) {
        // A route taken as a fallback stands only while one of the two holds: after that it
        // may be our own route coming back, and refreshing it would count the two of us up.
        if (r->fallback && !ok && !near) { promote(*r); return true; }
        if (ok) r->fallback = false;
        // Refresh from the in-use next hop, even if cost got worse.
        r->cost = cost;
        r->hops = hops;
        r->updated_ms = now_ms;
        if (direct && newer(r->fd_seq, seq)) { seq = r->fd_seq; }   // it restarted: see above
        r->seq = seq; r->adv = adv;
        fd_note(*r);
        return true;
    }
    if (!ok && !near) {
        if (r->alt_hop == next_hop) drop_alt(*r);
        return false;
    }
    if (direct && newer(r->fd_seq, seq)) { seq = r->fd_seq; }
    const bool mine = r->alt_hop == next_hop, none = !r->has_alt();
    if (!ok) {
        // Not by the rule, but its neighbour hears the destination itself: kept as a fallback
        // (see Route::fallback).
        if (mine || none || (!alt_ok(*r, false) && cost < r->alt_cost - EPS)) {
            r->alt_hop = next_hop; r->alt_cost = cost; r->alt_hops = hops; r->alt_ms = now_ms;
            r->alt_seq = seq; r->alt_adv = adv;
        }
        return false;
    }
    if (mine || none || !alt_ok(*r, false) || cost < r->alt_cost - EPS || cost < r->cost - EPS) {
        r->alt_hop  = next_hop;
        r->alt_cost = cost;
        r->alt_hops = hops;
        r->alt_ms   = now_ms;
        r->alt_seq  = seq; r->alt_adv = adv;
        return settle(*r);
    }
    return false;
}

void RoutingTable::heard(node_id_t dst) {
    Route* r = find_mut(dst);
    if (r && dst != self_ && r->next_hop == dst) settle(*r, true);
}

void RoutingTable::withdraw(node_id_t dst, node_id_t via) {
    Route* r = find_mut(dst);
    if (!r || dst == self_) return;
    if (r->alt_hop == via) drop_alt(*r);
    if (r->next_hop == via) promote(*r);
}

void RoutingTable::shift_via(node_id_t via, float delta, bool failed) {
    for (uint8_t i = 0; i < MAX_ROUTES; i++) {
        Route& r = slots_[i];
        if (!r.used || r.dst == self_) continue;
        if (r.next_hop == via)     { r.cost += delta;     if (r.cost < 0.0f) r.cost = 0.0f; fd_note(r); }
        else if (r.alt_hop == via) { r.alt_cost += delta; if (r.alt_cost < 0.0f) r.alt_cost = 0.0f; }
        else continue;
        settle(r, failed);
    }
}

node_id_t RoutingTable::next_hop(node_id_t dst) const {
    const Route* r = find(dst);
    return r ? r->next_hop : node_id_t{};
}

void RoutingTable::prune(uint32_t now_ms, uint32_t timeout_ms, uint32_t hold_ms, uint32_t fd_hold_ms) {
    now_ms_ = now_ms;
    for (uint8_t i = 0; i < MAX_GONE; i++) {
        if (gone_[i].used && now_ms - gone_[i].at_ms > hold_ms) gone_[i].tell = false;
        if (gone_[i].used && now_ms - gone_[i].at_ms > fd_hold_ms) gone_[i].used = false;
    }
    for (uint8_t i = 0; i < MAX_ROUTES; i++) {
        if (!slots_[i].used) continue;
        if (slots_[i].dst == self_) continue;
        if (slots_[i].has_alt() && now_ms - slots_[i].alt_ms > timeout_ms / 3) drop_alt(slots_[i]);
        if (now_ms - slots_[i].updated_ms > timeout_ms) lose(slots_[i]);
    }
}

void RoutingTable::drop_via(node_id_t via) {
    for (uint8_t i = 0; i < MAX_ROUTES; i++) {
        if (!slots_[i].used || slots_[i].dst == self_) continue;
        if (slots_[i].alt_hop == via) drop_alt(slots_[i]);
        if (slots_[i].next_hop != via) continue;
        // The neighbour itself: whoever else claims to reach it has probably lost it as well.
        if (slots_[i].dst == via) lose(slots_[i]);
        else promote(slots_[i]);
    }
}

uint8_t RoutingTable::count() const {
    uint8_t c = 0;
    for (uint8_t i = 0; i < MAX_ROUTES; i++) if (slots_[i].used) c++;
    return c;
}

} // namespace mesh
