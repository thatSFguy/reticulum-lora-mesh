#include <unity.h>
#include <string.h>
#include "fwpatch.h"
#include "vectors.h"
using namespace mesh;

void setUp() {}
void tearDown() {}

static uint8_t  got[8192];
static uint32_t got_n;
static bool     in_order, refuse;
static bool sink(void*, uint32_t off, const uint8_t* d, uint16_t n) {
    if (refuse) return false;
    if (off != got_n || got_n + n > sizeof(got)) { in_order = false; return true; }
    memcpy(got + got_n, d, n); got_n += n;
    return true;
}
static FwPatch fp;
static FwpResult apply(const uint8_t* old, uint32_t old_n, const uint8_t* p, uint32_t pn, uint16_t step,
                       uint32_t max_new = sizeof(got)) {
    got_n = 0; in_order = true;
    fp.begin(old, old_n, max_new, sink, nullptr);
    FwpResult r = FWP_MORE;
    for (uint32_t i = 0; i < pn && r == FWP_MORE; i += step) r = fp.feed(p + i, (uint16_t)(pn - i < step ? pn - i : step));
    return r;
}
static void is_new() {
    TEST_ASSERT_TRUE(in_order);
    TEST_ASSERT_EQUAL_UINT32(sizeof(FWP_NEW), got_n);
    TEST_ASSERT_EQUAL_MEMORY(FWP_NEW, got, sizeof(FWP_NEW));
}

// A patch made by the release tool gives the new image, however the radio cuts it up.
void test_patch_gives_the_new_image() {
    const uint16_t steps[] = {1, 7, 192, 4096};
    for (uint16_t s : steps) {
        refuse = false;
        TEST_ASSERT_EQUAL(FWP_DONE, apply(FWP_OLD, sizeof(FWP_OLD), FWP_PATCH_W10, sizeof(FWP_PATCH_W10), s));
        is_new();
        TEST_ASSERT_EQUAL_UINT32(sizeof(FWP_NEW), fp.new_size());
        TEST_ASSERT_EQUAL_UINT32(sizeof(FWP_NEW), fp.written());
    }
}

void test_back_to_the_older_image() {
    refuse = false;
    TEST_ASSERT_EQUAL(FWP_DONE, apply(FWP_NEW, sizeof(FWP_NEW), FWP_PATCH_BACK, sizeof(FWP_PATCH_BACK), 192));
    TEST_ASSERT_EQUAL_UINT32(sizeof(FWP_OLD), got_n);
    TEST_ASSERT_EQUAL_MEMORY(FWP_OLD, got, sizeof(FWP_OLD));
}

void test_window_sizes() {
    refuse = false;
    TEST_ASSERT_EQUAL(FWP_DONE, apply(FWP_OLD, sizeof(FWP_OLD), FWP_PATCH_W8, sizeof(FWP_PATCH_W8), 192));
    is_new();
    // A window the node has no room for is refused at the header, before anything is written.
    TEST_ASSERT_EQUAL(FWP_BAD_HEADER, apply(FWP_OLD, sizeof(FWP_OLD), FWP_PATCH_W11, sizeof(FWP_PATCH_W11), 192));
    TEST_ASSERT_EQUAL_UINT32(0, got_n);
}

// Half a patch is not an image: the state says so, and what came out so far is in order.
void test_a_patch_cut_short_is_not_done() {
    refuse = false;
    TEST_ASSERT_EQUAL(FWP_MORE, apply(FWP_OLD, sizeof(FWP_OLD), FWP_PATCH_W10, sizeof(FWP_PATCH_W10) / 2, 192));
    TEST_ASSERT_TRUE(in_order);
    TEST_ASSERT_TRUE(got_n < sizeof(FWP_NEW));
    TEST_ASSERT_EQUAL_MEMORY(FWP_NEW, got, got_n);
    // the rest makes it whole
    const uint32_t half = sizeof(FWP_PATCH_W10) / 2;
    TEST_ASSERT_EQUAL(FWP_DONE, fp.feed(FWP_PATCH_W10 + half, (uint16_t)(sizeof(FWP_PATCH_W10) - half)));
    is_new();
    // and what is fed after the end changes nothing
    TEST_ASSERT_EQUAL(FWP_DONE, fp.feed(FWP_PATCH_W10, 50));
    is_new();
}

void test_what_is_refused() {
    refuse = false;
    uint8_t p[sizeof(FWP_PATCH_W10)];
    // another kind of patch, or another packing
    memcpy(p, FWP_PATCH_W10, sizeof(p)); p[0] = 0x01;      // LZMA
    TEST_ASSERT_EQUAL(FWP_BAD_HEADER, apply(FWP_OLD, sizeof(FWP_OLD), p, sizeof(p), 192));
    memcpy(p, FWP_PATCH_W10, sizeof(p)); p[0] = 0x14;      // in-place patch
    TEST_ASSERT_EQUAL(FWP_BAD_HEADER, apply(FWP_OLD, sizeof(FWP_OLD), p, sizeof(p), 192));
    // a new image larger than the slot
    TEST_ASSERT_EQUAL(FWP_BAD_SIZE, apply(FWP_OLD, sizeof(FWP_OLD), FWP_PATCH_W10, sizeof(FWP_PATCH_W10), 192, sizeof(FWP_NEW) - 1));
    TEST_ASSERT_EQUAL_UINT32(0, got_n);
    // an old image that is not the one the patch was made for: here, a shorter one. The patch
    // reads past its end and is stopped there; nothing is read outside the old image.
    TEST_ASSERT_EQUAL(FWP_BAD_DATA, apply(FWP_OLD, 1000, FWP_PATCH_W10, sizeof(FWP_PATCH_W10), 192));
    // the flash refuses
    refuse = true;
    TEST_ASSERT_EQUAL(FWP_WRITE_FAILED, apply(FWP_OLD, sizeof(FWP_OLD), FWP_PATCH_W10, sizeof(FWP_PATCH_W10), 192));
    refuse = false;
    // not begun
    FwPatch idle; TEST_ASSERT_EQUAL(FWP_BAD_HEADER, idle.feed(FWP_PATCH_W10, 10));
}

// Damage anywhere in the patch: it may end in an error or in a wrong image (the hash in the
// manifest is what catches that), never in more output than the image it announced.
void test_damaged_patches_stay_inside() {
    refuse = false;
    uint8_t p[sizeof(FWP_PATCH_W10)];
    uint32_t x = 12345; int done = 0, stopped = 0;
    for (int i = 0; i < 2000; i++) {
        memcpy(p, FWP_PATCH_W10, sizeof(p));
        x = x * 1103515245u + 12345u; const uint32_t at = (x >> 8) % sizeof(p);
        x = x * 1103515245u + 12345u; p[at] ^= (uint8_t)(1u << ((x >> 8) % 8));
        FwpResult r = apply(FWP_OLD, sizeof(FWP_OLD), p, sizeof(p), 64);
        TEST_ASSERT_TRUE(in_order);
        TEST_ASSERT_TRUE(fp.written() <= sizeof(got));
        if (r == FWP_DONE) done++; else stopped++;
    }
    TEST_ASSERT_TRUE(stopped > 0);
    TEST_ASSERT_EQUAL(2000, done + stopped);
}

void test_it_is_small() {
    TEST_ASSERT_TRUE(sizeof(FwPatch) <= 1536);           // the window, the output buffer and a few words
}

int main(int, char**) {
    UNITY_BEGIN();
    RUN_TEST(test_patch_gives_the_new_image);
    RUN_TEST(test_back_to_the_older_image);
    RUN_TEST(test_window_sizes);
    RUN_TEST(test_a_patch_cut_short_is_not_done);
    RUN_TEST(test_what_is_refused);
    RUN_TEST(test_damaged_patches_stay_inside);
    RUN_TEST(test_it_is_small);
    return UNITY_END();
}
