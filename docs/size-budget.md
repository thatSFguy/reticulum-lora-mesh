# Firmware size budget

CI fails any build whose flash or RAM usage exceeds the budgets below
(`scripts/size_report.py`, run at the end of the `firmware` job). The point is
that every flash-cost decision in the hardening plan is made with real numbers:
a change that grows a board past its budget must raise the budget *in the same
commit*, with a note explaining what bought the bytes.

Numbers are PlatformIO's own accounting (the `RAM:`/`Flash:` lines `pio run`
prints), so what CI checks is exactly what you see building locally.

## Budgets

Budget = baseline + 10%, rounded up to the next KiB. `TBD` rows are
report-only: CI prints the numbers but does not fail — record the first CI
numbers here (+10%) to arm the check for that board.

| env | flash budget (bytes) | RAM budget (bytes) | baseline flash | baseline RAM | baseline version |
|---|---|---|---|---|---|
| `rak-4631-nrf52840` | 358400 | 94208 | 325356 | 88276 | v0.28.0 (2027-01-02) |
| `seeed-xiaowio-nrf52840` | 358400 | 95232 | 325044 | 88396 | v0.28.0 (2027-01-02) |
| `generic-promicro-nrf52840` | 358400 | 95232 | 325656 | 88396 | v0.28.0 (2027-01-02) |
| `seeed-wiotrackerl1-nrf52840` | 372736 | 95232 | 338668 | 90140 | v0.28.0 (2027-01-02) |
| `seeed-solar-nrf52840` | 358400 | 93184 | 325564 | 88372 | v0.28.0 (2027-01-02) |
| `heltec-t114-nrf52840` | 370688 | 98304 | 336480 | 93268 | v0.28.0 (2027-01-02) |
| `rak-3401-nrf52840` | 358400 | 93184 | 325532 | 88276 | v0.28.0 (2027-01-02) |
| `seeed-t1000e-nrf52840` | 352256 | 97280 | 319820 | 88196 | v0.28.0 (2027-01-02) |
| `heltec-v4-esp32s3` | 757760 | 109568 | 727513 | 108440 | v0.28.0 (2027-01-02) |
| `heltec-v3-esp32s3` | 811008 | 111616 | 741653 | 108640 | v0.28.0 (2027-01-02) |
| `seeed-xiaowio-esp32s3` | 720896 | 108544 | 693977 | 106680 | v0.28.0 (2027-01-02) |
| `bq-stationg2-esp32s3` | 799744 | 111616 | 726825 | 108504 | v0.28.0 (2027-01-02) |
| `lilygo-tlorav21-esp32` | 912384 | 116736 | 841609 | 115464 | v0.28.0 (2027-01-02) |
| `lilygo-tdeck-esp32s3` | 821248 | 166912 | 767497 | 159444 | v0.28.0 (2027-01-02) |
| `why-2025badge-esp32c6` | 963584 | 102400 | 878299 | 100112 | v0.28.0 (2027-01-02) |

Baselines were captured from the `main` CI build of v0.15.0
(commit `0fa0a37`, run 28237078384, 2026-06-26).

## Context

- The tightest targets are the nRF52840 boards: the s140 SoftDevice v7 is
  resident, leaving ~792 KiB of app flash, and the bootloader reserves the top
  region. At the v0.15.0 baseline the nRF52 builds sit at ~36% flash / ~27% RAM
  of what PlatformIO reports available — comfortable, but flash is the budget
  that guards against dependency creep (the ground rule is: no new firmware
  dependency without a flash-delta justification from these numbers).
- The ESP32-S3 boards have far more headroom; their budgets exist mainly to
  catch accidents (a debug format library, an unstripped table) rather than to
  ration bytes.
- RAM budgets guard `.data`+`.bss` growth. Note the nRF52 totals PlatformIO
  reports already exclude the SoftDevice's RAM carve-out.

## Raising a budget

1. Make the change; CI's "Firmware size report" step shows the new usage per
   board in the job summary.
2. If a budget trips and the growth is justified (per the handoff plan: only
   hardening, compatibility, or bandwidth work), update the row here in the
   same commit and add a line to the notes below.

### Notes / history

- 2026-12: `heltec-v4-esp32s3` flash budget raised by 32 KiB at the operator's request (720896 -> 753664),
  baseline unchanged. The battery reading without calibration and the noise measurement with its
  receiver reset add about 11 kB and put it 4.6 kB over (725497). The board uses 11% of chip flash.
- 2026-12: `lilygo-tdeck-esp32s3` is now the build with the messenger (screen, keyboard, LXMF; no
  Bluetooth) instead of the bare node, which stays as `lilygo-tdeck-nodeonly`, for development.
  Budgets are the new baseline + 10%.
- 2026-12: `heltec-v4-esp32s3` looks for the V3's OLED at start-up (U8g2 added): 711797 / 720896
  flash, 100692 / 104448 RAM, inside the budget, which is unchanged.
- 2026-12: `heltec-t114-nrf52840` gets its colour screen (U8g2 drawing into a 4 kB buffer, sent
  over SPI1): about 9 kB flash and 5 kB RAM over its baseline, inside the budget, which is unchanged.
- 2026-12: `heltec-t114-nrf52840` (Heltec Mesh Node T114) and `rak-3401-nrf52840`
  (RAK3401 + RAK13302 1 W radio) added. Budgets are baseline + 10%.
- 2026-12: `lilygo-tdeck-esp32s3` added (LilyGo T-Deck, as a plain node: no screen or keyboard code).
  Budgets are baseline + 10%.
- 2026-12: `why-2025badge-esp32c6` added (WHY2025 badge, on its ESP32-C6). Built with Arduino
  core 3.1.3 (pioarduino 53.03.13-1), Bluetooth included; 26% of its 3.3 MB program slot. Budgets
  are baseline + 10%.
- 2026-12: `seeed-solar-nrf52840` added (Seeed SenseCAP Solar Node P1 / P1-Pro). Budgets are baseline + 10%.
- 2026-12: `heltec-v3-esp32s3` added (Heltec WiFi LoRa 32 V3), with the screen library.
  Budgets are baseline + 10%.
- 2026-12: `seeed-wiotrackerl1-nrf52840` added (Seeed Wio Tracker L1 / L1 Pro, nRF52840 + Wio-SX1262).
  Numbers with the status screen (U8g2, SH1106): 347964 flash, 86276 RAM — in line with the
  XIAO nRF52840 plus the screen, same MCU and radio; budgets are baseline + 10% (382976 / 95232).
- 2026-12: `lilygo-tlorav21-esp32` added (LilyGo T-LoRa V2.1-1.6, classic ESP32). It carries the Bluetooth
  stack and the screen library (U8g2 2.36.18, with a 1 kB picture buffer). The chip has 4 MB of
  flash, of which one program slot is 1.25 MB: 63% used.
- 2026-12: ESP32-S3 budgets raised for Bluetooth, at the operator's request: flash to 720896
  and RAM to 104448 on both boards. The BLE stack (NimBLE-Arduino 2.6.0, peripheral role
  only) adds about 230 kB of flash and 15 kB of RAM; the boards are at 10% and 20% of chip
  flash and 29% of RAM. The nRF52 boards are unchanged: they use the SoftDevice.
- 2026-07: budgets introduced (handoff plan Task 0), baselined at v0.15.0.
- 2026-12: ESP32-S3 RAM budgets raised 75776 -> 79872 (+4 KiB), baselines unchanged.
  The Reticulum edge tables for `kiss auto` (`rns_edge`: 32 destination bindings, 8
  pinned links, 16 reverse entries, about 2.3 kB) put `heltec-v4-esp32s3` 28 bytes and
  `seeed-xiaowio-esp32s3` 656 bytes over. Compatibility work; both boards use about 23% of
  chip RAM. The nRF52 boards stayed inside their budgets, with 2 to 3 kB left.
- 2026-12: nRF52 RAM budgets raised by 4 KiB each (`rak-4631-nrf52840` 73728 -> 77824,
  `seeed-xiaowio-nrf52840` and `generic-promicro-nrf52840` 74752 -> 78848), baselines unchanged. The Reticulum fan-out
  queue (`rns_fanout`, 1.0 kB) and the announce replay store (`rns_replay`, 8 announces,
  2.3 kB) put the three boards 0.5 to 1.4 kB over. Compatibility work; the boards use
  30 to 32% of chip RAM. The same change adds about 7.6 kB of flash, which leaves the
  nRF52 boards about 8.5 kB under their flash budgets.
- 2026-12: ESP32-S3 RAM budgets raised 79872 -> 83968 (+4 KiB), baselines unchanged.
  The reassembly pool (`sar_pool`, 1.7 kB) put `heltec-v4-esp32s3` 1036 bytes and `seeed-xiaowio-esp32s3`
  1648 bytes over on CI, which reads about 4 kB more ESP32 RAM than a local build; that
  commit went in with a failing size check. Both boards use about 25% of chip RAM. The
  send slots that followed (`sar_out`) replace the old tunnel queue and add about 0.1 kB
  of RAM and 2.8 kB of flash, leaving the nRF52 boards about 3 kB under their flash
  budgets.
- 2026-12: nRF52 flash budgets raised by 16 KiB each at the operator's request
  (`rak-4631-nrf52840` and `generic-promicro-nrf52840` 319488 -> 335872, `seeed-xiaowio-nrf52840` 320512 -> 336896),
  baselines unchanged, to make room for RNode emulation over BLE and what follows it. The
  boards had 1.2 to 2.2 kB left. The BLE work itself came out smaller than the room it
  freed: folding eight copies of the save routine into one (`store_save`) left the boards
  about 1.9 kB smaller than before, at 39% of chip flash.
- 2026-12: RAM budgets raised by 4 KiB on every armed board at the operator's request
  (`rak-4631-nrf52840` 77824 -> 81920, `seeed-xiaowio-nrf52840` and `generic-promicro-nrf52840` 78848 -> 82944, ESP32-S3
  83968 -> 88064), baselines unchanged. The send slots (`sar_out`) went from 4 packets of
  768 bytes to 10 of 512 (3.3 -> 5.5 kB): a Reticulum resource sends windows of up to 10
  packets, and over BLE the node cannot make the host wait, so the fifth packet of a
  window was refused and cost a 15-20 s timeout. The nRF52 boards were 0.7 to 1.7 kB over
  and now use 32 to 34% of chip RAM. The ESP32 boards were inside their budget locally but
  CI reads about 4 kB more there.
- 2026-12: RAM budgets raised by 4 KiB on the nRF52 boards at the operator's request
  (`rak-4631-nrf52840` 81920 -> 86016, `seeed-xiaowio-nrf52840` and `generic-promicro-nrf52840` 82944 -> 87040),
  baselines unchanged. The Reticulum fan-out queue and the announce replay store took
  packets of up to 256 bytes; a phone's announce with a long name is longer, was dropped
  by its own node and so never reached the rest of the mesh. Both now take the Reticulum
  MTU of 500 bytes (+0.7 kB and +2.0 kB). The boards use 34 to 36% of chip RAM.
- 2026-12: flash budgets raised by 8 KiB on the nRF52 boards at the operator's request
  (`rak-4631-nrf52840` and `generic-promicro-nrf52840` 335872 -> 344064, `seeed-xiaowio-nrf52840` 336896 -> 345088),
  baselines unchanged. The boards had 52 to 760 bytes left, and noticing a neighbour that
  no longer hears us (0.4 kB) put two of them over. The boards use 41% of chip flash; the
  hard limit is the 393216-byte loader slot.
- 2026-12: all four nRF52 boards are linked for slot A of the update loader layout
  (`loader/layout.h`). A slot holds 393216 bytes, which is now the hard limit for the
  application; the budgets above stay well under it. The flashed image also carries the
  1.2 kB loader in front of the application.
- 2026-12: RAM budgets raised by 4 KiB on three nRF52 boards (`rak-4631-nrf52840` 86016 -> 90112,
  `seeed-xiaowio-nrf52840` and `generic-promicro-nrf52840` 87040 -> 91136), baselines unchanged.
  Each of the 64 routes now keeps a spare next hop (about 2 kB), used at once when a neighbour
  stops answering. The boards use 35 to 37% of chip RAM.
- 2026-12: flash budgets raised by 4 KiB on the same three boards (`rak-4631-nrf52840` and
  `generic-promicro-nrf52840` 344064 -> 348160, `seeed-xiaowio-nrf52840` 345088 -> 349184),
  baselines unchanged. Counting a neighbour's missed beacons (0.7 kB) put
  `generic-promicro-nrf52840` 140 bytes over. The boards use 42% of chip flash; the hard limit
  is the 393216-byte loader slot.
- 2026-12: RAM budgets raised by 4 KiB on `heltec-t114-nrf52840` (93184 -> 97280) and
  `heltec-v4-esp32s3` (104448 -> 108544), baselines unchanged. Blind frames for one-way hops
  (`lib/mesh/blind.h`: four waiting frames and a send buffer, about 1.7 kB) put them 1004 and
  1388 bytes over. Both boards use under 40 % of their RAM.
- 2026-12: flash budgets raised by 4 KiB on three nRF52 boards (`rak-4631-nrf52840` and
  `generic-promicro-nrf52840` 348160 -> 352256, `seeed-xiaowio-nrf52840` 349184 -> 353280),
  baselines unchanged. Remembering a destination that was just lost, and announcing it as
  unreachable (1.4 kB), put two of them 768 and 1356 bytes over and left the third 136 bytes.
  The boards use 43% of chip flash; the hard limit is the 393216-byte loader slot.
- 2026-12: flash budgets raised by 4 KiB on three nRF52 boards (`rak-4631-nrf52840` and
  `generic-promicro-nrf52840` 352256 -> 356352, `seeed-xiaowio-nrf52840` 353280 -> 357376) and
  the RAM budget by 4 KiB on `seeed-xiaowio-esp32s3` (104448 -> 108544), baselines unchanged.
  Looking for a Reticulum destination with no known node instead of dropping its packet
  (`rns_edge`: eight searches, 0.3 kB of RAM, 1 kB of code) put two of the nRF52 boards 640 and
  1068 bytes over, left the third 56 bytes, and put the ESP32-S3 board 188 bytes over. The
  nRF52 boards use 43% of chip flash; the hard limit is the 393216-byte loader slot.
- 2026-12: flash budgets raised by 4 KiB on the same three nRF52 boards (`rak-4631-nrf52840` and
  `generic-promicro-nrf52840` 356352 -> 360448, `seeed-xiaowio-nrf52840` 357376 -> 361472),
  baselines unchanged. The ping (`PKT_PING`, `lib/mesh/ping.h`: the route to a node and back, hop
  by hop) costs about 3.5 kB of code and 0.1 kB of RAM. It put `generic-promicro-nrf52840` 508
  bytes over and left the other two 88 and 1416 bytes. The loader slot is 393216 bytes, so about
  36 kB remain on these boards.
- 2026-12: flash budget raised by 4 KiB on `heltec-t114-nrf52840` (369664 -> 373760), baseline
  unchanged. Three settings (relay on/off, receive gain over LoRa, a transmit limit) and the
  settings table that carries them (`lib/mesh/settings.h`) cost about 4.5 kB together and put it
  720 bytes over. With its screen it is the largest nRF52 build: about 23 kB remain below the
  393216-byte loader slot. The other nRF52 boards stayed within their budgets.
- 2026-12: flash budget raised by 4 KiB on `rak-4631-nrf52840` and `generic-promicro-nrf52840`
  (360448 -> 364544), baselines unchanged. Relaying by role (`relay auto`: a companion does not
  relay) is a few hundred bytes, on top of the noise median and the settings table, which had
  left these two under 1 kB. It put them 496 and 1444 bytes over. About 31 kB remain below the
  393216-byte loader slot.
- 2026-12: flash budget raised by 4 KiB on `seeed-xiaowio-nrf52840` (361472 -> 365568), baseline
  unchanged, as on the other two small nRF52 builds just before. `erase all` and the Bluetooth
  setting kept apart from its state (`ble on` stays on) put it 928 bytes over.
- 2026-12: `bq-stationg2-esp32s3` added (B&Q Station G2), with the screen library: 733673 flash,
  106140 RAM. Budgets as for the Heltec V3.
- 2026-12: sequence numbers on routes (v0.27.0). RAM budget raised by 4 KiB on
  `rak-4631-nrf52840` (90112 -> 94208), `seeed-xiaowio-nrf52840` and `generic-promicro-nrf52840`
  (91136 -> 95232); flash budget raised by 4 KiB on `rak-4631-nrf52840` and
  `generic-promicro-nrf52840` (364544 -> 368640). Baselines unchanged. Each of the 64 routes
  holds 20 bytes more (the count it carries, the best count and cost ever held, the same for
  the spare): about 1.5 kB of RAM and 2.4 kB of code. These boards were 12 to 600 bytes under
  before. About 37% of RAM is in use, and about 27 kB remain below the 393216-byte loader slot.
- 2027-01: flash budget raised by 4 KiB on `heltec-t114-nrf52840` (373760 -> 377856), baseline
  unchanged. Switching a node off (`off`, or its button held for five seconds) costs about 1 kB;
  the board was 12 bytes under before.
- 2027-01: flash budget raised by 4 KiB on `seeed-xiaowio-nrf52840` (365568 -> 369664), baseline
  unchanged. The link report to a Reticulum host (KISS command `0xE2`) costs about 1.4 kB; the board
  was 480 bytes under before.
- 2027-01: each route remembers the cost it held at the six counts before its newest (12 bytes a
  route, 768 bytes of RAM for 64 routes, about 1.9 kB of code), so that a route coming round
  through relays a few counts behind is not refused as old. That put `heltec-t114-nrf52840`
  1476 bytes of flash and 148 of RAM over, `heltec-v4-esp32s3` 349 and 672, and
  `lilygo-tlorav21-esp32` 528 of RAM. Flash budgets raised by 4 KiB (`heltec-t114-nrf52840`
  377856 -> 381952, `heltec-v4-esp32s3` 753664 -> 757760) and RAM by 1 KiB on the three
  (97280 -> 98304, 108544 -> 109568, 115712 -> 116736), baselines unchanged.
- 2027-01: flash budget raised by 4 KiB on `generic-promicro-nrf52840` and `rak-4631-nrf52840`
  (368640 -> 372736), baselines unchanged. The link report fades a neighbour whose beacons
  stopped (32 bytes); the Pro Micro was 12 bytes under before and is 20 over with it, the RAK
  256 under. The update slot is 393216 bytes.
- 2027-01: size clean-up, and every baseline taken again. Out of every image: the float parser and
  float printf of the C library (5.5 kB on the Pro Micro), BLAKE2b's rounds written out twelve
  times (22 kB, `-DBLAKE2_NO_UNROLLING`), and on the nRF52 boards the USB device classes nobody
  uses (13.7 kB of flash and 3.4 kB of RAM); a dead console command and two bench commands moved to
  bench builds (1.8 kB). The Pro Micro went from 368660 to 325656 bytes. Budgets had been raised
  five times in the days before, board by board; they are back to the rule above (baseline + 10 %)
  on the new baselines, or stay where they were if that is lower, and `seeed-t1000e-nrf52840` has one now.

