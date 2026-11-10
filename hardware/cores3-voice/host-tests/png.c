#include "png.h"

#include <stdio.h>
#include <stdlib.h>

static void crc_byte(uint32_t *crc, unsigned b) {
    *crc ^= b;
    for (int i = 0; i < 8; i++) {
        if (*crc & 1u) *crc = (*crc >> 1) ^ 0xEDB88320u;
        else *crc >>= 1;
    }
}

static void adler_byte(uint32_t *a, uint32_t *b, unsigned byte) {
    *a += byte;
    if (*a >= 65521u) *a -= 65521u;
    *b += *a;
    if (*b >= 65521u) *b -= 65521u;
}

static unsigned raw_byte(const uint16_t *px, int w, size_t index) {
    size_t stride = 1u + (size_t)w * 3u;
    size_t row = index / stride;
    size_t col = index % stride;
    if (col == 0u) return 0;
    size_t pix = (col - 1u) / 3u;
    int ch = (int)((col - 1u) % 3u);
    uint16_t p = px[row * (size_t)w + pix];
    uint16_t n = (uint16_t)((p << 8) | (p >> 8));
    unsigned r5 = (n >> 11) & 31u;
    unsigned g6 = (n >> 5) & 63u;
    unsigned b5 = n & 31u;
    unsigned rgb[3];
    rgb[0] = (r5 << 3) | (r5 >> 2);
    rgb[1] = (g6 << 2) | (g6 >> 4);
    rgb[2] = (b5 << 3) | (b5 >> 2);
    return rgb[ch];
}

static int emit(FILE *fp, uint32_t *crc, unsigned b) {
    if (fputc((int)b, fp) == EOF) return -1;
    crc_byte(crc, b);
    return 0;
}

int png_write_rgb565(const char *path, const uint16_t *px, int w, int h) {
    if (!path || !px || w <= 0 || h <= 0) return -1;
    FILE *fp = fopen(path, "wb");
    if (!fp) return -1;
    static const unsigned char sig[8] = {137, 80, 78, 71, 13, 10, 26, 10};
    if (fwrite(sig, 1, 8, fp) != 8) {
        fclose(fp);
        return -1;
    }

    unsigned char ihdr[17];
    ihdr[0] = 'I'; ihdr[1] = 'H'; ihdr[2] = 'D'; ihdr[3] = 'R';
    ihdr[4] = (unsigned char)((unsigned)w >> 24);
    ihdr[5] = (unsigned char)((unsigned)w >> 16);
    ihdr[6] = (unsigned char)((unsigned)w >> 8);
    ihdr[7] = (unsigned char)w;
    ihdr[8] = (unsigned char)((unsigned)h >> 24);
    ihdr[9] = (unsigned char)((unsigned)h >> 16);
    ihdr[10] = (unsigned char)((unsigned)h >> 8);
    ihdr[11] = (unsigned char)h;
    ihdr[12] = 8;
    ihdr[13] = 2;
    ihdr[14] = 0;
    ihdr[15] = 0;
    ihdr[16] = 0;
    unsigned char lenb[4] = {0, 0, 0, 13};
    if (fwrite(lenb, 1, 4, fp) != 4 || fwrite(ihdr, 1, 17, fp) != 17) {
        fclose(fp);
        return -1;
    }
    uint32_t crc = 0xFFFFFFFFu;
    for (int i = 0; i < 17; i++) crc_byte(&crc, ihdr[i]);
    crc ^= 0xFFFFFFFFu;
    unsigned char crcb[4] = {
        (unsigned char)(crc >> 24), (unsigned char)(crc >> 16),
        (unsigned char)(crc >> 8), (unsigned char)crc};
    if (fwrite(crcb, 1, 4, fp) != 4) {
        fclose(fp);
        return -1;
    }

    size_t raw = (1u + (size_t)w * 3u) * (size_t)h;
    size_t nblocks = (raw + 65534u) / 65535u;
    if (nblocks == 0u) nblocks = 1u;
    size_t zlen = 2u + nblocks * 5u + raw + 4u;
    unsigned char zl[4] = {
        (unsigned char)(zlen >> 24), (unsigned char)(zlen >> 16),
        (unsigned char)(zlen >> 8), (unsigned char)zlen};
    if (fwrite(zl, 1, 4, fp) != 4) {
        fclose(fp);
        return -1;
    }

    crc = 0xFFFFFFFFu;
    const char idat[4] = {'I', 'D', 'A', 'T'};
    for (int i = 0; i < 4; i++) {
        if (emit(fp, &crc, (unsigned char)idat[i])) {
            fclose(fp);
            return -1;
        }
    }
    if (emit(fp, &crc, 0x78) || emit(fp, &crc, 0x01)) {
        fclose(fp);
        return -1;
    }

    uint32_t ad_a = 1, ad_b = 0;
    size_t at = 0;
    while (at < raw) {
        size_t n = raw - at;
        if (n > 65535u) n = 65535u;
        unsigned final = (at + n == raw) ? 1u : 0u;
        unsigned char hdr[5];
        hdr[0] = (unsigned char)final;
        hdr[1] = (unsigned char)(n & 255u);
        hdr[2] = (unsigned char)((n >> 8) & 255u);
        unsigned nlen = (unsigned)(~(unsigned)n) & 0xFFFFu;
        hdr[3] = (unsigned char)(nlen & 255u);
        hdr[4] = (unsigned char)((nlen >> 8) & 255u);
        for (int i = 0; i < 5; i++) {
            if (emit(fp, &crc, hdr[i])) {
                fclose(fp);
                return -1;
            }
        }
        for (size_t i = 0; i < n; i++) {
            unsigned byte = raw_byte(px, w, at + i);
            if (emit(fp, &crc, byte)) {
                fclose(fp);
                return -1;
            }
            adler_byte(&ad_a, &ad_b, byte);
        }
        at += n;
    }
    uint32_t adler = (ad_b << 16) | ad_a;
    for (int shift = 24; shift >= 0; shift -= 8) {
        if (emit(fp, &crc, (adler >> shift) & 255u)) {
            fclose(fp);
            return -1;
        }
    }
    crc ^= 0xFFFFFFFFu;
    unsigned char icrc[4] = {
        (unsigned char)(crc >> 24), (unsigned char)(crc >> 16),
        (unsigned char)(crc >> 8), (unsigned char)crc};
    if (fwrite(icrc, 1, 4, fp) != 4) {
        fclose(fp);
        return -1;
    }

    unsigned char iend_len[4] = {0, 0, 0, 0};
    unsigned char iend[4] = {'I', 'E', 'N', 'D'};
    crc = 0xFFFFFFFFu;
    for (int i = 0; i < 4; i++) crc_byte(&crc, iend[i]);
    crc ^= 0xFFFFFFFFu;
    unsigned char ecrc[4] = {
        (unsigned char)(crc >> 24), (unsigned char)(crc >> 16),
        (unsigned char)(crc >> 8), (unsigned char)crc};
    int ok = fwrite(iend_len, 1, 4, fp) == 4 && fwrite(iend, 1, 4, fp) == 4 &&
             fwrite(ecrc, 1, 4, fp) == 4;
    if (fclose(fp) != 0) return -1;
    return ok ? 0 : -1;
}
