// fwpatch.h — applies a firmware difference file as it arrives.
//
// A difference file ("patch") turns the image a node runs into a new one. It is a few per cent
// of the image, so an update over LoRa takes minutes, not most of an hour. The node has no
// room to keep the patch (the spare slot is for the new image), so it is applied piece by
// piece in the order sent: feed() takes the next bytes of the patch, reads the old image and
// hands out the new one from its first byte to its last.
//
// Format: the "sequential" patch of the detools program (bsdiff inside), packed with
// heatshrink. Only that combination, with a window of at most 2^FWP_WINDOW_SZ2 bytes:
//   [type/packing: 0x04][size of the new image][heatshrink: window/lookahead][packed stream]
//   stream:  [0]  then, until the new image is complete:
//            [n] n bytes to add to the old image at the read position (which moves on by n)
//            [m] m bytes taken as they are
//            [signed d] the read position moves by d
// A size is 6 bits in its first byte (0x40 = negative, 0x80 = more follow), then 7 bits a
// byte, lowest first.
//
// Nothing in a patch is trusted. Every read of the old image and every length is checked
// here; whether the result is the right image is decided by the hash in the signed manifest,
// over the whole new image, as for a full transfer (fwxfer.h).
//
// Portable: no flash, no heap. RAM: the window, FWP_OUT bytes of output and a few words.
#pragma once
#include <stdint.h>
#include <string.h>

namespace mesh {

constexpr uint8_t  FWP_WINDOW_SZ2 = 10;                  // largest heatshrink window taken: 1 kB
constexpr uint16_t FWP_OUT        = 256;                 // new image bytes handed out at a time

enum FwpResult : uint8_t {
    FWP_MORE = 0,        // all of it used, the image is not complete yet
    FWP_DONE,            // the new image is complete; bytes fed after this are ignored
    FWP_BAD_HEADER,      // not a sequential heatshrink patch, or its window is too large
    FWP_BAD_SIZE,        // the new image would be larger than allowed
    FWP_BAD_DATA,        // a length or a position in the patch does not fit the images
    FWP_WRITE_FAILED,    // the sink refused
};

class FwPatch {
public:
    // The sink gets the new image in order: `off` is where `n` bytes belong. False stops it.
    typedef bool (*Sink)(void* ctx, uint32_t off, const uint8_t* data, uint16_t n);

    // `old` must stay readable (the running image, memory mapped). `max_new`: the slot.
    void begin(const uint8_t* old, uint32_t old_size, uint32_t max_new, Sink sink, void* ctx) {
        old_ = old; old_size_ = old_size; max_new_ = max_new; sink_ = sink; ctx_ = ctx;
        res_ = FWP_MORE; head_ = H_TYPE; to_size_ = 0; to_pos_ = 0; from_pos_ = 0; out_n_ = 0; flushed_ = 0;
        hs_ = S_TAG; bits_ = 0; nbits_ = 0; cur_ = 0; cur_left_ = 0; wpos_ = 0; copy_left_ = 0; copy_idx_ = 0;
        ps_ = P_DF; num_ = 0; num_shift_ = 0; num_neg_ = false; num_first_ = true; left_ = 0;
    }

    FwpResult result() const { return res_; }
    uint32_t  new_size() const { return to_size_; }     // known once the header has been fed
    uint32_t  written() const { return to_pos_; }       // new image bytes made so far

    // The next bytes of the patch, in order. Returns the state; an error is final.
    FwpResult feed(const uint8_t* p, uint16_t n) {
        for (uint16_t i = 0; i < n && res_ == FWP_MORE; i++) {
            if (head_ != H_STREAM) { header(p[i]); continue; }
            cur_ = p[i]; cur_left_ = 8;
            while (cur_left_ && res_ == FWP_MORE) unpack();
        }
        if (res_ == FWP_MORE || res_ == FWP_DONE) { if (!flush()) res_ = FWP_WRITE_FAILED; }
        return res_;
    }

private:
    // ---- header, not packed ------------------------------------------------------------
    enum Head : uint8_t { H_TYPE, H_SIZE, H_HS, H_STREAM };
    void header(uint8_t c) {
        if (head_ == H_TYPE) {
            // [0][type 3 bits][packing 4 bits]: sequential = 0, heatshrink = 4
            if (c != 0x04) { res_ = FWP_BAD_HEADER; return; }
            head_ = H_SIZE; num_first_ = true; return;
        }
        if (head_ == H_SIZE) {
            if (!number(c)) return;
            if (num_neg_ || num_ == 0 || num_ > (int64_t)max_new_) { res_ = FWP_BAD_SIZE; return; }
            to_size_ = (uint32_t)num_; head_ = H_HS; return;
        }
        // heatshrink: [window - 4][lookahead - 3]
        w_ = (uint8_t)((c >> 4) + 4); l_ = (uint8_t)((c & 0x0F) + 3);
        if (w_ > FWP_WINDOW_SZ2 || l_ >= w_) { res_ = FWP_BAD_HEADER; return; }
        memset(win_, 0, sizeof(win_));
        head_ = H_STREAM;
    }

    // ---- heatshrink ----------------------------------------------------------------------
    // Bits, highest first: 1 + a byte as it is, or 0 + how far back (w bits, less one) + how
    // many (l bits, less one), copied from what was last put out.
    enum Hs : uint8_t { S_TAG, S_LITERAL, S_INDEX, S_COUNT, S_COPY };
    bool take(uint8_t want) {                       // collects `want` bits into bits_, over calls
        while (nbits_ < want && cur_left_) {
            bits_ = (uint16_t)((bits_ << 1) | ((cur_ >> 7) & 1)); cur_ = (uint8_t)(cur_ << 1);
            cur_left_--; nbits_++;
        }
        if (nbits_ < want) return false;
        nbits_ = 0; return true;
    }
    void unpack() {
        switch (hs_) {
        case S_TAG:
            if (!take(1)) return;
            hs_ = bits_ ? S_LITERAL : S_INDEX; bits_ = 0; return;
        case S_LITERAL:
            if (!take(8)) return;
            emit((uint8_t)bits_); bits_ = 0; hs_ = S_TAG; return;
        case S_INDEX:
            if (!take(w_)) return;
            copy_idx_ = (uint16_t)(bits_ + 1); bits_ = 0; hs_ = S_COUNT; return;
        case S_COUNT:
            if (!take(l_)) return;
            copy_left_ = (uint16_t)(bits_ + 1); bits_ = 0; hs_ = S_COPY;
            // fall through
        case S_COPY: {
            const uint16_t mask = (uint16_t)((1u << w_) - 1);
            while (copy_left_ && res_ == FWP_MORE) {
                emit(win_[(uint16_t)(wpos_ - copy_idx_) & mask]);
                copy_left_--;
            }
            if (!copy_left_) hs_ = S_TAG;
            return;
        }
        }
    }
    void emit(uint8_t c) {                           // one byte out of the unpacker
        win_[wpos_ & ((1u << w_) - 1)] = c; wpos_++;
        parse(c);
    }

    // ---- the patch itself ------------------------------------------------------------------
    enum Ps : uint8_t { P_DF, P_DIFF_N, P_DIFF, P_EXTRA_N, P_EXTRA, P_ADJ };
    // A size, a byte at a time. True when complete: the value is in num_, its sign in num_neg_.
    bool number(uint8_t c) {
        if (num_first_) { num_ = c & 0x3F; num_neg_ = (c & 0x40) != 0; num_shift_ = 6; num_first_ = false; }
        else {
            if (num_shift_ > 34) { res_ = FWP_BAD_DATA; return false; }     // more than any image
            num_ |= (int64_t)(c & 0x7F) << num_shift_; num_shift_ = (uint8_t)(num_shift_ + 7);
        }
        if (c & 0x80) return false;
        num_first_ = true;
        return true;
    }
    bool length() {                                  // num_ as a count of new image bytes
        if (num_neg_ || num_ > (int64_t)(to_size_ - to_pos_)) { res_ = FWP_BAD_DATA; return false; }
        left_ = (uint32_t)num_; return true;
    }
    void parse(uint8_t c) {
        switch (ps_) {
        case P_DF:                                   // room for a data format: must be none
            if (!number(c)) return;
            if (num_ != 0) { res_ = FWP_BAD_HEADER; return; }
            ps_ = P_DIFF_N; return;
        case P_DIFF_N:
            if (!number(c)) return;
            if (!length()) return;
            if (left_ > old_size_ - from_pos_) { res_ = FWP_BAD_DATA; return; }   // reads past the old image
            ps_ = left_ ? P_DIFF : P_EXTRA_N; return;
        case P_DIFF:
            put((uint8_t)(c + old_[from_pos_++]));
            if (--left_ == 0) ps_ = P_EXTRA_N;
            return;
        case P_EXTRA_N:
            if (!number(c)) return;
            if (!length()) return;
            ps_ = left_ ? P_EXTRA : P_ADJ; return;
        case P_EXTRA:
            put(c);
            if (--left_ == 0) ps_ = P_ADJ;
            return;
        case P_ADJ: {
            if (!number(c)) return;
            const int64_t at = (int64_t)from_pos_ + (num_neg_ ? -num_ : num_);
            if (at < 0 || at > (int64_t)old_size_) { res_ = FWP_BAD_DATA; return; }
            from_pos_ = (uint32_t)at;
            if (to_pos_ == to_size_) res_ = FWP_DONE; else ps_ = P_DIFF_N;
            return;
        }
        }
    }
    void put(uint8_t c) {                            // one byte of the new image
        out_[out_n_++] = c; to_pos_++;
        if (out_n_ == FWP_OUT && !flush()) res_ = FWP_WRITE_FAILED;
    }
    bool flush() {
        if (!out_n_) return true;
        const bool ok = sink_ ? sink_(ctx_, flushed_, out_, out_n_) : true;
        flushed_ += out_n_; out_n_ = 0;
        return ok;
    }

    const uint8_t* old_ = nullptr;
    uint32_t  old_size_ = 0, max_new_ = 0, to_size_ = 0, to_pos_ = 0, from_pos_ = 0, flushed_ = 0, left_ = 0;
    Sink      sink_ = nullptr;
    void*     ctx_ = nullptr;
    FwpResult res_ = FWP_BAD_HEADER;                 // until begin()
    Head      head_ = H_TYPE;
    Hs        hs_ = S_TAG;
    Ps        ps_ = P_DF;
    int64_t   num_ = 0;
    uint8_t   num_shift_ = 0, w_ = 8, l_ = 4, cur_ = 0, cur_left_ = 0, nbits_ = 0;
    bool      num_neg_ = false, num_first_ = true;
    uint16_t  bits_ = 0, wpos_ = 0, copy_left_ = 0, copy_idx_ = 0, out_n_ = 0;
    uint8_t   win_[1u << FWP_WINDOW_SZ2];
    uint8_t   out_[FWP_OUT];
};

} // namespace mesh
