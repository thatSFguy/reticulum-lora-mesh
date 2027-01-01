// The ESP32 pin-hold calls radio_hal.cpp uses when a node is switched off: nothing to do here.
#pragma once
typedef int gpio_num_t;
inline int gpio_hold_en(gpio_num_t) { return 0; }
inline int gpio_hold_dis(gpio_num_t) { return 0; }
inline void gpio_deep_sleep_hold_en() {}
inline void gpio_deep_sleep_hold_dis() {}
