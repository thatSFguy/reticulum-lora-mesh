// noise_floor.h: the noise a node hears, from the radio's signal meter while it listens.
// MeshCore averages 64 readings below a limit that follows its last result. The quietest
// quarter of 64 needs no limit, which could stick, and holds with frames on the air for up to
// three quarters of the time (seen on hardware just after a start, when every neighbour answers). Unit-tested in test/test_noise_floor.
#pragma once
#include <stdint.h>

namespace mesh {

class NoiseFloor {
public:
    static const uint8_t  SAMPLES   = 64;
    static const uint32_t PERIOD_MS = 100;    // so a figure covers at least 6 seconds

    bool due(uint32_t now_ms) const { return (uint32_t)(now_ms - last_ms_) >= PERIOD_MS; }
    void add(float dbm, uint32_t now_ms) {
        last_ms_ = now_ms;
        if (!(dbm > -127.0f && dbm < 0.0f)) return;      // the meter has no reading yet
        const int8_t v = (int8_t)(dbm - 0.5f);
        uint8_t i = n_++;                                // kept sorted
        for (; i && s_[i - 1] > v; i--) s_[i] = s_[i - 1];
        s_[i] = v;
        if (n_ == SAMPLES) { dbm_ = s_[SAMPLES / 4]; n_ = 0; }
    }
    // The receiver was set up again: what was read before no longer counts.
    void restart() { n_ = 0; dbm_ = 0; }
    int8_t dbm() const { return dbm_; }                  // 0 = not known yet

private:
    int8_t   s_[SAMPLES] = {};
    uint8_t  n_ = 0;
    int8_t   dbm_ = 0;
    uint32_t last_ms_ = 0;
};

}  // namespace mesh
