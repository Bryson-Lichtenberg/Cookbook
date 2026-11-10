import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp, { type OverlayOptions } from 'sharp';

export const CARD_WIDTH = 320;
export const CARD_HEIGHT = 240;
export const CARD_BYTES = CARD_WIDTH * CARD_HEIGHT * 2;
export const LAYOUT_VERSION = 'v1';
const PHOTO_HEIGHT = 168;
const STRIP_HEIGHT = CARD_HEIGHT - PHOTO_HEIGHT;
const GRADIENT_HEIGHT = 42;
const TEXT_X = 10;
const TEXT_WIDTH = CARD_WIDTH - TEXT_X * 2;
const TITLE_SIZE = 26;
const TITLE_TWO = 24;
const FACTS_SIZE = 15;
const LABEL_SIZE = 16;
const TITLE_COLOR = '#F3EEE4';
const FACTS_COLOR = '#E0D9CB';
const BG = { r: 0x12, g: 0x18, b: 0x26 };
const NO_PHOTO_LABEL = 'No photo in the cookbook';
const PHOTO_UNAVAILABLE_LABEL = 'Photo unavailable';
const IMAGE_FILE = 'min-original.webp';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PIXELS = 16_777_216;

const FONT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fonts');
const BOLD_FONT = path.join(FONT_DIR, 'Inter-Bold.ttf');
const REGULAR_FONT = path.join(FONT_DIR, 'Inter-Regular.ttf');

const FALLBACK_SVG = `<?xml version="1.0" encoding="UTF-8"?>
<svg width="320" height="168" viewBox="0 0 320 168" xmlns="http://www.w3.org/2000/svg">
  <rect width="320" height="168" fill="#121826"/>
  <g transform="translate(160 58)" fill="none" stroke="#FF8A3D" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">
    <ellipse cx="0" cy="24" rx="40" ry="14"/>
    <ellipse cx="0" cy="20" rx="24" ry="7" stroke="#F3EEE4" stroke-opacity="0.85"/>
    <path d="M-50 -30 v18 M-57 -30 v13 M-43 -30 v13 M-50 -12 v20"/>
    <path d="M48 -30 v38"/>
    <path d="M42 -30 h12 v16 h-12 z"/>
  </g>
</svg>`;

ensureFontconfig();

export type CardPhotoFailure = 'timeout' | 'oversize' | 'decode' | 'fetch';

export type CardRequest = {
  recipeId: string;
  title: string;
  hasPhoto: boolean;
  /** Mealie image cache key. Part of the cache identity, never fetched by itself. */
  imageKey?: string;
  proteinGrams?: number;
  calories?: number;
  nutritionBasis?: 'per serving';
  timeText?: string;
};

export type PreparedCard = {
  bytes: Buffer;
  /** Set when a photo was requested and the fallback panel was drawn instead. */
  photoFailure?: CardPhotoFailure;
  /** Fallback label drawn on the card. Absent when the cookbook photo is shown. */
  label?: string;
};

export type CardMealie = {
  fetchRecipeImage: (
    recipeId: string,
    fileName: string,
  ) => Promise<{ contentType: string; contentLength?: number; body: ReadableStream<Uint8Array> | null }>;
};

export type CardService = {
  prepare: (request: CardRequest) => Promise<PreparedCard>;
};

type DrawnText = {
  png: Buffer;
  width: number;
  height: number;
  text: string;
};

type Layout = {
  title: DrawnText;
  facts: DrawnText | null;
  /** Exact strings drawn, used as the cache identity. */
  titleText: string;
  factsText: string;
};

export function createCardService(options: {
  mealie: CardMealie;
  prepareTimeoutMs?: number;
  photoTimeoutMs?: number;
  maxImageBytes?: number;
  cacheEntries?: number;
}): CardService {
  const prepareTimeoutMs = options.prepareTimeoutMs ?? 8_000;
  const photoTimeoutMs = options.photoTimeoutMs ?? Math.min(6_000, Math.max(30, prepareTimeoutMs - 1_500));
  const maxImageBytes = options.maxImageBytes ?? 6 * 1024 * 1024;
  const cache = new Lru<PreparedCard>(options.cacheEntries ?? 16);
  const aliases = new Map<string, string>();
  const inflight = new Map<string, Promise<PreparedCard>>();

  function prepare(request: CardRequest): Promise<PreparedCard> {
    const specKey = sourceKey(request);
    const aliased = aliases.get(specKey);
    if (aliased) {
      const hit = cache.get(aliased);
      if (hit) return Promise.resolve(hit);
      aliases.delete(specKey);
    }
    const pending = inflight.get(specKey);
    if (pending) return pending;
    const job = render(request)
      .then((result) => {
        if (!result.card.photoFailure) {
          cache.set(result.key, result.card);
          aliases.set(specKey, result.key);
          trimAliases(aliases, cache);
        }
        return result.card;
      })
      .finally(() => {
        if (inflight.get(specKey) === job) inflight.delete(specKey);
      });
    inflight.set(specKey, job);
    return job;
  }

  async function render(request: CardRequest): Promise<{ key: string; card: PreparedCard }> {
    const layout = await layoutCard(request);
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), prepareTimeoutMs);
    try {
      if (!request.hasPhoto) {
        const key = cacheKey(request, layout, NO_PHOTO_LABEL);
        const hit = cache.get(key);
        if (hit) return { key, card: hit };
        const bytes = await drawCard(null, layout, NO_PHOTO_LABEL);
        return { key, card: { bytes, label: NO_PHOTO_LABEL } };
      }
      const photoKey = cacheKey(request, layout, '');
      const cachedPhoto = cache.get(photoKey);
      if (cachedPhoto) return { key: photoKey, card: cachedPhoto };
      try {
        const bytes = await loadPhoto(options.mealie, request.recipeId, maxImageBytes, photoTimeoutMs, ac.signal);
        if (ac.signal.aborted) throw timeoutError();
        const png = await decodePhoto(bytes);
        const cardBytes = await drawCard(png, layout, '');
        return { key: photoKey, card: { bytes: cardBytes } };
      } catch (error) {
        if (ac.signal.aborted && !isPhotoFailure(error)) throw timeoutError();
        const failure = classify(error);
        const key = cacheKey(request, layout, PHOTO_UNAVAILABLE_LABEL);
        const bytes = await drawCard(null, layout, PHOTO_UNAVAILABLE_LABEL);
        return { key, card: { bytes, photoFailure: failure, label: PHOTO_UNAVAILABLE_LABEL } };
      }
    } finally {
      clearTimeout(timer);
    }
  }

  return { prepare };
}

export function formatCardFacts(request: Pick<CardRequest, 'proteinGrams' | 'calories' | 'nutritionBasis' | 'timeText'>): string {
  const parts: string[] = [];
  if (request.nutritionBasis === 'per serving') {
    if (request.proteinGrams !== undefined) parts.push(`${formatQuantity(request.proteinGrams)} g protein`);
    if (request.calories !== undefined) parts.push(`${formatQuantity(request.calories)} cal`);
    const last = parts[parts.length - 1];
    if (last) parts[parts.length - 1] = `${last} per serving`;
  }
  const time = request.timeText?.trim();
  if (time) parts.push(time);
  return parts.join(' · ');
}

export async function rgb565ToPng(rgb565: Buffer): Promise<Buffer> {
  if (rgb565.length !== CARD_BYTES) throw new Error('expected 153600 RGB565 bytes');
  const rgb = Buffer.allocUnsafe((CARD_BYTES / 2) * 3);
  const pixels = CARD_BYTES / 2;
  for (let i = 0; i < pixels; i += 1) {
    const value = ((rgb565[i * 2] ?? 0) << 8) | (rgb565[i * 2 + 1] ?? 0);
    const r5 = (value >> 11) & 0x1f;
    const g6 = (value >> 5) & 0x3f;
    const b5 = value & 0x1f;
    rgb[i * 3] = (r5 << 3) | (r5 >> 2);
    rgb[i * 3 + 1] = (g6 << 2) | (g6 >> 4);
    rgb[i * 3 + 2] = (b5 << 3) | (b5 >> 2);
  }
  return sharp(rgb, { raw: { width: CARD_WIDTH, height: CARD_HEIGHT, channels: 3 } }).png().toBuffer();
}

function sourceKey(request: CardRequest): string {
  return [
    LAYOUT_VERSION,
    request.recipeId,
    request.hasPhoto ? (request.imageKey ?? '') : '',
    request.title,
    formatCardFacts(request),
    request.hasPhoto ? 'photo' : 'none',
  ].join('\u001f');
}

function cacheKey(request: CardRequest, layout: Layout, label: string): string {
  return [
    LAYOUT_VERSION,
    request.recipeId,
    request.hasPhoto ? (request.imageKey ?? '') : '',
    layout.titleText,
    layout.factsText,
    label,
  ].join('\u001f');
}

async function layoutCard(request: CardRequest): Promise<Layout> {
  const title = await layoutTitle(request.title.trim() || 'Recipe');
  const factsText = formatCardFacts(request);
  const facts = factsText ? await layoutFacts(factsText) : null;
  return { title, facts, titleText: title.text, factsText: facts?.text ?? '' };
}

async function layoutTitle(title: string): Promise<DrawnText> {
  const single = await renderText(title, 'Bold', TITLE_SIZE, TITLE_COLOR);
  if (single.width <= TEXT_WIDTH) return { ...single, text: title };
  const line = await renderText('Ag', 'Bold', TITLE_TWO, TITLE_COLOR);
  const maxHeight = line.height * 2 + 8;
  const wrapped = await renderText(title, 'Bold', TITLE_TWO, TITLE_COLOR, TEXT_WIDTH);
  if (wrapped.height <= maxHeight) return { ...wrapped, text: title };
  const fitted = await fitWrapped(title, TITLE_TWO, TEXT_WIDTH, maxHeight);
  const drawn = await renderText(fitted, 'Bold', TITLE_TWO, TITLE_COLOR, TEXT_WIDTH);
  return { ...drawn, text: fitted };
}

async function layoutFacts(facts: string): Promise<DrawnText> {
  const single = await renderText(facts, 'Regular', FACTS_SIZE, FACTS_COLOR);
  if (single.width <= TEXT_WIDTH) return { ...single, text: facts };
  const fitted = await ellipsize(facts, 'Regular', FACTS_SIZE, TEXT_WIDTH);
  const drawn = await renderText(fitted, 'Regular', FACTS_SIZE, FACTS_COLOR);
  return { ...drawn, text: fitted };
}

async function fitWrapped(text: string, size: number, maxWidth: number, maxHeight: number): Promise<string> {
  let low = 1;
  let high = text.length;
  let best = '…';
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = ellipsisAt(text, mid);
    const measured = await renderText(candidate, 'Bold', size, TITLE_COLOR, maxWidth);
    if (measured.height <= maxHeight && measured.width <= maxWidth) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

async function ellipsize(text: string, weight: 'Bold' | 'Regular', size: number, maxWidth: number): Promise<string> {
  let low = 0;
  let high = text.length;
  let best = '…';
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = mid <= 0 ? '…' : ellipsisAt(text, mid);
    const measured = await renderText(candidate, weight, size, '#FFFFFF');
    if (measured.width <= maxWidth) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

async function renderText(
  text: string,
  weight: 'Bold' | 'Regular',
  size: number,
  color: string,
  wrapWidth?: number,
): Promise<{ png: Buffer; width: number; height: number }> {
  const font = weight === 'Bold' ? 'Inter Bold' : 'Inter';
  const { data, info } = await sharp({
    text: {
      text: `<span font="${font} ${size}px" foreground="${color}">${escapePango(text)}</span>`,
      fontfile: weight === 'Bold' ? BOLD_FONT : REGULAR_FONT,
      font: 'Inter',
      rgba: true,
      dpi: 72,
      align: 'left',
      ...(wrapWidth ? { width: wrapWidth, wrap: 'word' as const } : {}),
    },
  })
    .png()
    .toBuffer({ resolveWithObject: true });
  return { png: data, width: info.width, height: info.height };
}

async function drawCard(photoPng: Buffer | null, layout: Layout, label: string): Promise<Buffer> {
  const layers: OverlayOptions[] = [];
  if (photoPng) {
    layers.push({ input: photoPng, top: 0, left: 0 });
    layers.push({
      input: photoGradient(),
      raw: { width: CARD_WIDTH, height: GRADIENT_HEIGHT, channels: 4 },
      top: PHOTO_HEIGHT - GRADIENT_HEIGHT,
      left: 0,
    });
  } else {
    layers.push({ input: Buffer.from(FALLBACK_SVG), top: 0, left: 0 });
    const caption = await renderText(label, 'Regular', LABEL_SIZE, TITLE_COLOR);
    const left = Math.max(TEXT_X, Math.round((CARD_WIDTH - caption.width) / 2));
    layers.push({ input: caption.png, top: 118, left });
  }
  const gap = layout.facts ? 4 : 0;
  const block = layout.title.height + gap + (layout.facts?.height ?? 0);
  let titleTop = PHOTO_HEIGHT + Math.max(6, Math.round((STRIP_HEIGHT - block) / 2));
  if (titleTop + block > CARD_HEIGHT - 4) titleTop = Math.max(PHOTO_HEIGHT, CARD_HEIGHT - 4 - block);
  layers.push({ input: layout.title.png, top: titleTop, left: TEXT_X });
  if (layout.facts) {
    layers.push({ input: layout.facts.png, top: titleTop + layout.title.height + gap, left: TEXT_X });
  }
  const { data, info } = await sharp({
    create: { width: CARD_WIDTH, height: CARD_HEIGHT, channels: 3, background: BG },
  })
    .composite(layers)
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (info.width !== CARD_WIDTH || info.height !== CARD_HEIGHT || info.channels !== 3) {
    throw new Error('compose');
  }
  return rgb888ToRgb565(data);
}

let gradientBuffer: Buffer | null = null;

function photoGradient(): Buffer {
  if (gradientBuffer) return gradientBuffer;
  const buf = Buffer.alloc(CARD_WIDTH * GRADIENT_HEIGHT * 4);
  for (let y = 0; y < GRADIENT_HEIGHT; y += 1) {
    const t = y / (GRADIENT_HEIGHT - 1);
    const alpha = Math.round(t * t * 255);
    for (let x = 0; x < CARD_WIDTH; x += 1) {
      const i = (y * CARD_WIDTH + x) * 4;
      buf[i] = BG.r;
      buf[i + 1] = BG.g;
      buf[i + 2] = BG.b;
      buf[i + 3] = alpha;
    }
  }
  gradientBuffer = buf;
  return buf;
}

async function loadPhoto(
  mealie: CardMealie,
  recipeId: string,
  maxImageBytes: number,
  timeoutMs: number,
  parent: AbortSignal,
): Promise<Buffer> {
  if (!UUID_RE.test(recipeId)) throw new Error('fetch');
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  const onParent = () => ac.abort();
  if (parent.aborted) ac.abort();
  else parent.addEventListener('abort', onParent, { once: true });
  try {
    const image = await Promise.race([
      mealie.fetchRecipeImage(recipeId, IMAGE_FILE),
      abortPromise(ac.signal),
    ]);
    if (ac.signal.aborted) throw timeoutError();
    if (image.contentLength !== undefined && image.contentLength > maxImageBytes) {
      await image.body?.cancel().catch(() => undefined);
      throw new Error('oversize');
    }
    if (!image.body) throw new Error('fetch');
    return await readCapped(image.body, maxImageBytes, ac.signal);
  } finally {
    clearTimeout(timer);
    parent.removeEventListener('abort', onParent);
  }
}

async function readCapped(body: ReadableStream<Uint8Array>, maxImageBytes: number, signal: AbortSignal): Promise<Buffer> {
  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      if (signal.aborted) throw timeoutError();
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      size += value.byteLength;
      if (size > maxImageBytes) throw new Error('oversize');
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }
  if (size === 0) throw new Error('fetch');
  return Buffer.concat(chunks, size);
}

async function decodePhoto(bytes: Buffer): Promise<Buffer> {
  try {
    return await sharp(bytes, { failOn: 'error', limitInputPixels: MAX_PIXELS, animated: false })
      .rotate()
      .resize(CARD_WIDTH, PHOTO_HEIGHT, { fit: 'cover', position: 'centre' })
      .removeAlpha()
      .png()
      .toBuffer();
  } catch {
    throw new Error('decode');
  }
}

function classify(error: unknown): CardPhotoFailure {
  if (error instanceof Error) {
    if (error.name === 'TimeoutError' || error.message === 'timeout') return 'timeout';
    if (error.message === 'oversize') return 'oversize';
    if (error.message === 'decode') return 'decode';
  }
  return 'fetch';
}

function isPhotoFailure(error: unknown): boolean {
  return error instanceof Error && (error.message === 'timeout' || error.message === 'oversize' || error.message === 'decode' || error.message === 'fetch' || error.name === 'TimeoutError');
}

function timeoutError(): Error {
  const error = new Error('timeout');
  error.name = 'TimeoutError';
  return error;
}

function abortPromise(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) {
      reject(timeoutError());
      return;
    }
    signal.addEventListener('abort', () => reject(timeoutError()), { once: true });
  });
}

function formatQuantity(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function ellipsisAt(text: string, count: number): string {
  const raw = text.slice(0, Math.max(0, count)).trimEnd();
  const space = raw.lastIndexOf(' ');
  const base = space >= 12 ? raw.slice(0, space).trimEnd() : raw;
  return base.length > 0 ? `${base}…` : '…';
}

function escapePango(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function rgb888ToRgb565(rgb: Buffer): Buffer {
  const pixels = CARD_WIDTH * CARD_HEIGHT;
  const out = Buffer.allocUnsafe(pixels * 2);
  for (let i = 0; i < pixels; i += 1) {
    const r = rgb[i * 3] ?? 0;
    const g = rgb[i * 3 + 1] ?? 0;
    const b = rgb[i * 3 + 2] ?? 0;
    const value = ((r & 0xf8) << 8) | ((g & 0xfc) << 3) | (b >> 3);
    out[i * 2] = value >> 8;
    out[i * 2 + 1] = value & 0xff;
  }
  return out;
}

function trimAliases(aliases: Map<string, string>, cache: Lru<PreparedCard>): void {
  if (aliases.size <= cache.size * 2) return;
  for (const key of aliases.keys()) {
    aliases.delete(key);
    if (aliases.size <= cache.size) break;
  }
}

class Lru<T> {
  private readonly map = new Map<string, T>();
  private readonly max: number;

  constructor(max: number) {
    this.max = max;
  }

  get size(): number {
    return this.map.size;
  }

  get(key: string): T | undefined {
    const value = this.map.get(key);
    if (value === undefined) return undefined;
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  set(key: string, value: T): void {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }
}

function ensureFontconfig(): void {
  const cacheDir = path.join(tmpdir(), 'chef-fontconfig');
  mkdirSync(cacheDir, { recursive: true });
  const conf = path.join(cacheDir, 'fonts.conf');
  const xml = `<?xml version="1.0"?>
<fontconfig>
  <dir>${escapeXml(FONT_DIR)}</dir>
  <cachedir>${escapeXml(cacheDir)}</cachedir>
</fontconfig>
`;
  writeFileSync(conf, xml);
  process.env.FONTCONFIG_FILE = conf;
}

function escapeXml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}
