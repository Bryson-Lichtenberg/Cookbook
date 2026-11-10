#pragma once

#include <stdint.h>

/* Write panel-order RGB565 pixels as an 8-bit RGB PNG (stored deflate).
   Returns 0 on success. */
int png_write_rgb565(const char *path, const uint16_t *px, int w, int h);
