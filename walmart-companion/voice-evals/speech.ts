import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { access, mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CACHE = fileURLToPath(new URL('./.cache/', import.meta.url));

export type SpeechRequest = {
  text: string;
  rate?: number;
  voice?: string;
};

export type SpeechFile = {
  wav: string;
  durationMs: number;
};

/**
 * Render speech to a 48 kHz mono s16 WAV. macOS `say -o` writes a file and does not
 * play through the speakers. This macOS rejects LEI16 inside AIFF (`fmt?`), so the
 * same LEI16@24000 samples are written to a WAVE container and ffmpeg resamples them.
 */
export async function synthesize(request: SpeechRequest): Promise<SpeechFile> {
  const voice = request.voice ?? 'Samantha';
  const rate = request.rate ?? 180;
  const key = createHash('sha256')
    .update(JSON.stringify({ text: request.text, rate, voice, format: 'lei16-24k-to-48k-s16-v1' }))
    .digest('hex');
  await mkdir(CACHE, { recursive: true });
  const wav = path.join(CACHE, `${key}.wav`);
  if (await exists(wav)) return { wav, durationMs: await durationOf(wav) };
  const intermediate = path.join(CACHE, `${key}.say.wav`);
  try {
    await run('say', [
      '-o',
      intermediate,
      '--file-format=WAVE',
      '--data-format=LEI16@24000',
      '-v',
      voice,
      '-r',
      String(rate),
      request.text,
    ]);
    await run('ffmpeg', ['-y', '-loglevel', 'error', '-i', intermediate, '-ar', '48000', '-ac', '1', '-c:a', 'pcm_s16le', wav]);
  } finally {
    await rm(intermediate, { force: true });
  }
  return { wav, durationMs: await durationOf(wav) };
}

export function pcmWavDurationMs(bytes: Buffer): number | null {
  if (bytes.length < 44) return null;
  if (bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE') return null;
  let offset = 12;
  let rate = 0;
  let channels = 0;
  let bits = 0;
  let dataBytes = 0;
  while (offset + 8 <= bytes.length) {
    const id = bytes.toString('ascii', offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (start > bytes.length) return null;
    if (id === 'fmt ' && size >= 16 && start + 16 <= bytes.length) {
      channels = bytes.readUInt16LE(start + 2);
      rate = bytes.readUInt32LE(start + 4);
      bits = bytes.readUInt16LE(start + 14);
    } else if (id === 'data') {
      dataBytes = size;
      break;
    }
    offset = start + size + (size % 2);
  }
  if (rate <= 0 || channels <= 0 || bits < 8 || dataBytes <= 0) return null;
  const sampleBytes = channels * (bits / 8);
  if (!Number.isInteger(sampleBytes) || sampleBytes <= 0) return null;
  return Math.round((dataBytes / sampleBytes / rate) * 1000);
}

async function durationOf(wav: string): Promise<number> {
  const duration = pcmWavDurationMs(await readFile(wav));
  if (duration === null || duration <= 0) throw new Error(`speech file has no duration: ${path.basename(wav)}`);
  return duration;
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

function run(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    const errors: Buffer[] = [];
    child.stderr.on('data', (chunk: Buffer) => {
      errors.push(chunk);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      const detail = Buffer.concat(errors).toString('utf8').trim().slice(0, 400);
      reject(new Error(`${command} exited ${code}${detail ? `: ${detail}` : ''}`));
    });
  });
}
