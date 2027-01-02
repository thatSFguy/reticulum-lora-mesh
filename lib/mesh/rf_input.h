// rf_input.h — radio settings as a person types them (`rf freq`, `rf bw`).
//
// The console shows both in Hz, and people know them in MHz and kHz. The ranges do not overlap,
// so either is accepted: the radios here do 150 to 2500 MHz, and 7.8 to 500 kHz of bandwidth.
#pragma once

#include <stdint.h>

namespace mesh {

// A plain decimal number ("906.625", "62500") times `unit`, rounded; 0 if it is anything else
// or does not fit. Integer arithmetic: the float parser of the C library costs several kB.
inline uint32_t rf_decimal(const char* text, uint32_t unit, uint32_t unit_below) {
    uint64_t whole = 0, frac = 0, div = 1;
    bool digits = false, point = false;
    while (*text == ' ') text++;
    for (; *text; text++) {
        const char c = *text;
        if (c >= '0' && c <= '9') {
            digits = true;
            if (!point) { whole = whole * 10 + (uint64_t)(c - '0'); if (whole > 4000000000ull) return 0; }
            else if (div < 1000000000ull) { frac = frac * 10 + (uint64_t)(c - '0'); div *= 10; }
        } else if (c == '.' && !point) point = true;
        else return 0;
    }
    if (!digits) return 0;
    // Below `unit_below` it is in the large unit (MHz, kHz), from there on in Hz.
    const uint64_t mult = whole < unit_below ? unit : 1;
    const uint64_t v = whole * mult + (frac * mult + div / 2) / div;
    return (v > 0 && v < 4000000000ull) ? (uint32_t)v : 0;
}

// "906625000" or "906.625" -> 906625000. 0 if it is not a number.
inline uint32_t rf_freq_hz(const char* text) { return rf_decimal(text, 1000000, 10000); }

// "62500" or "62.5" -> 62500. 0 if it is not a number.
inline uint32_t rf_bw_hz(const char* text) { return rf_decimal(text, 1000, 1000); }

}  // namespace mesh
