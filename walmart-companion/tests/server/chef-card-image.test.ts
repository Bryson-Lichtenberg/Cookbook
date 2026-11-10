import { Readable } from 'node:stream';
import sharp from 'sharp';
import {
  CARD_BYTES,
  CARD_HEIGHT,
  CARD_WIDTH,
  createCardService,
  formatCardFacts,
  rgb565ToPng,
  type CardRequest,
} from '../../server/chef/cardImage.ts';

const RECIPE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';

function request(partial: Partial<CardRequest> = {}): CardRequest {
  return {
    recipeId: RECIPE,
    title: 'Garlic Butter Chicken Alfredo',
    hasPhoto: false,
    ...partial,
  };
}

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return Readable.toWeb(Readable.from([bytes])) as ReadableStream<Uint8Array>;
}

async function solidWebp(r: number, g: number, b: number): Promise<Buffer> {
  return sharp({
    create: { width: 480, height: 360, channels: 3, background: { r, g, b } },
  })
    .webp()
    .toBuffer();
}

function pixel(bytes: Buffer, x: number, y: number): number {
  const index = (y * CARD_WIDTH + x) * 2;
  return ((bytes[index] ?? 0) << 8) | (bytes[index + 1] ?? 0);
}

describe('card facts line', () => {
  it('joins the known per-serving facts and omits the line when nothing is known', () => {
    expect(
      formatCardFacts({ proteinGrams: 47, calories: 515, nutritionBasis: 'per serving', timeText: '1 hr 20 min' }),
    ).toBe('47 g protein · 515 cal per serving · 1 hr 20 min');
    expect(formatCardFacts({ proteinGrams: 47, nutritionBasis: 'per serving' })).toBe('47 g protein per serving');
    expect(formatCardFacts({ timeText: '30 min' })).toBe('30 min');
    expect(formatCardFacts({})).toBe('');
    expect(formatCardFacts({ proteinGrams: 40, calories: 800, timeText: '1 hr' })).toBe('1 hr');
  });
});

describe('card image', () => {
  it('draws a 320x240 RGB565 card and a PNG preview', async () => {
    const service = createCardService({ mealie: { fetchRecipeImage: async () => { throw new Error('unused'); } } });
    const card = await service.prepare(request());
    expect(card.bytes).toHaveLength(CARD_BYTES);
    expect(card.label).toBe('No photo in the cookbook');
    expect(pixel(card.bytes, 310, 8)).toBe(0x10c4);
    const png = await rgb565ToPng(card.bytes);
    const meta = await sharp(png).metadata();
    expect(meta.width).toBe(CARD_WIDTH);
    expect(meta.height).toBe(CARD_HEIGHT);
    expect(meta.format).toBe('png');
  });

  it('uses the cookbook photo and a different label when the photo cannot be decoded', async () => {
    const webp = await solidWebp(220, 40, 30);
    let fetches = 0;
    const service = createCardService({
      mealie: {
        fetchRecipeImage: async (recipeId, fileName) => {
          fetches += 1;
          expect(recipeId).toBe(RECIPE);
          expect(fileName).toBe('min-original.webp');
          const body = fetches === 1 ? streamOf(webp) : streamOf(Buffer.from('not an image'));
          return { contentType: fetches === 1 ? 'image/webp' : 'application/octet-stream', body };
        },
      },
    });
    const photo = await service.prepare(request({ hasPhoto: true, imageKey: 'img-1' }));
    expect(photo.photoFailure).toBeUndefined();
    expect(photo.label).toBeUndefined();
    expect(pixel(photo.bytes, 4, 4) >> 11).toBeGreaterThan(20);

    const broken = await service.prepare(request({ hasPhoto: true, imageKey: 'img-2' }));
    expect(broken.photoFailure).toBe('decode');
    expect(broken.label).toBe('Photo unavailable');
    expect(broken.bytes).toHaveLength(CARD_BYTES);
    expect(Buffer.compare(photo.bytes, broken.bytes)).not.toBe(0);
  });

  it('falls back when Mealie times out, without waiting out the whole preparation budget', async () => {
    const service = createCardService({
      prepareTimeoutMs: 500,
      photoTimeoutMs: 40,
      mealie: { fetchRecipeImage: () => new Promise(() => undefined) },
    });
    const started = Date.now();
    const card = await service.prepare(request({ hasPhoto: true, imageKey: 'slow' }));
    expect(Date.now() - started).toBeLessThan(500);
    expect(card.photoFailure).toBe('timeout');
    expect(card.label).toBe('Photo unavailable');
    expect(card.bytes).toHaveLength(CARD_BYTES);
  });

  it('aborts an oversized download before buffering it', async () => {
    let pulled = 0;
    const service = createCardService({
      maxImageBytes: 1_000,
      mealie: {
        fetchRecipeImage: async (_recipeId, _fileName) => ({
          contentType: 'image/webp',
          contentLength: 9_000_000,
          body: new ReadableStream<Uint8Array>({
            pull(controller) {
              const chunk = new Uint8Array(500);
              pulled += chunk.length;
              controller.enqueue(chunk);
            },
          }),
        }),
      },
    });
    const declared = await service.prepare(request({ hasPhoto: true, imageKey: 'huge' }));
    expect(declared.photoFailure).toBe('oversize');
    expect(pulled).toBeLessThan(1_000);

    const streaming = createCardService({
      maxImageBytes: 1_000,
      mealie: {
        fetchRecipeImage: async () => ({
          contentType: 'image/webp',
          body: new ReadableStream<Uint8Array>({
            pull(controller) {
              const chunk = new Uint8Array(800);
              pulled += chunk.length;
              controller.enqueue(chunk);
            },
          }),
        }),
      },
    });
    const streamed = await streaming.prepare(request({ hasPhoto: true, imageKey: 'stream' }));
    expect(streamed.photoFailure).toBe('oversize');
    expect(pulled).toBeGreaterThan(1_000);
    expect(pulled).toBeLessThan(8_000);
  });

  it('dedupes concurrent preparation and serves a later request from cache', async () => {
    const webp = await solidWebp(40, 90, 200);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let fetches = 0;
    const service = createCardService({
      mealie: {
        fetchRecipeImage: async () => {
          fetches += 1;
          await gate;
          return { contentType: 'image/webp', body: streamOf(webp) };
        },
      },
    });
    const spec = request({ hasPhoto: true, imageKey: 'same', title: 'Weeknight Chili' });
    const first = service.prepare(spec);
    const second = service.prepare(spec);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fetches).toBe(1);
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(Buffer.compare(a.bytes, b.bytes)).toBe(0);
    const third = await service.prepare(spec);
    expect(fetches).toBe(1);
    expect(Buffer.compare(third.bytes, a.bytes)).toBe(0);

    await service.prepare(request({ hasPhoto: true, imageKey: 'other', title: 'Weeknight Chili' }));
    expect(fetches).toBe(2);
  });

  it('keeps a long title inside the card', async () => {
    const service = createCardService({ mealie: { fetchRecipeImage: async () => { throw new Error('unused'); } } });
    const card = await service.prepare(
      request({
        title: 'Very Long Roasted Garlic And Herb Chicken Alfredo With Extra Vegetables And A Creamy Sauce',
        timeText: '1 hr 20 min',
        nutritionBasis: 'per serving',
        proteinGrams: 47.04,
        calories: 515,
      }),
    );
    expect(card.bytes).toHaveLength(CARD_BYTES);
    expect(pixel(card.bytes, 312, 8)).toBe(0x10c4);
    expect(pixel(card.bytes, 319, 239)).toBe(0x10c4);
  });
});
