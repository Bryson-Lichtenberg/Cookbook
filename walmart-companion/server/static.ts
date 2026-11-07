import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { SECURITY_HEADERS, sendText } from './headers.ts';

export const UI_NOT_BUILT_MESSAGE = 'UI not built \u2014 run npm run build';

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

export async function handleStatic(
  req: IncomingMessage,
  res: ServerResponse,
  rawUrl: string,
  staticDir: string,
): Promise<void> {
  const method = req.method ?? 'GET';
  if (method !== 'GET' && method !== 'HEAD') {
    sendText(res, 405, 'Method not allowed', { Allow: 'GET, HEAD' });
    return;
  }

  const relative = safeRelativePath(rawUrl);
  if (relative === null) {
    sendText(res, 400, 'Bad request');
    return;
  }

  const root = path.resolve(staticDir);
  const candidate = path.resolve(root, relative);
  if (!isInside(root, candidate)) {
    sendText(res, 400, 'Bad request');
    return;
  }

  const fileStat = await stat(candidate).catch(() => null);
  if (fileStat?.isFile()) {
    const rootReal = await realpath(root).catch(() => root);
    const fileReal = await realpath(candidate).catch(() => null);
    if (!fileReal || !isInside(rootReal, fileReal)) {
      sendText(res, 400, 'Bad request');
      return;
    }
    sendFile(res, method, fileReal, fileStat.size, cacheControl(relative), contentType(fileReal));
    return;
  }

  const indexPath = path.join(root, 'index.html');
  const indexStat = await stat(indexPath).catch(() => null);
  if (!indexStat?.isFile()) {
    sendText(res, 503, UI_NOT_BUILT_MESSAGE);
    return;
  }
  const indexReal = await realpath(indexPath).catch(() => null);
  const rootReal = await realpath(root).catch(() => root);
  if (!indexReal || !isInside(rootReal, indexReal)) {
    sendText(res, 503, UI_NOT_BUILT_MESSAGE);
    return;
  }
  sendFile(res, method, indexReal, indexStat.size, 'no-cache', contentType(indexReal));
}

function sendFile(
  res: ServerResponse,
  method: string,
  filePath: string,
  size: number,
  cacheControl: string,
  type: string,
): void {
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': type,
    'Content-Length': size,
    'Cache-Control': cacheControl,
  });
  if (method === 'HEAD') {
    res.end();
    return;
  }
  const stream = createReadStream(filePath);
  stream.on('error', () => {
    res.destroy();
  });
  stream.pipe(res);
}

function cacheControl(relativePath: string): string {
  if (relativePath === 'index.html') return 'no-cache';
  if (relativePath === 'assets' || relativePath.startsWith('assets/')) {
    return 'public, max-age=31536000, immutable';
  }
  return 'no-cache';
}

function contentType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return CONTENT_TYPES[ext] ?? 'application/octet-stream';
}

function safeRelativePath(rawUrl: string): string | null {
  const stop = rawUrl.search(/[?#]/);
  const rawPath = stop === -1 ? rawUrl : rawUrl.slice(0, stop);
  if (rawPath.includes('\0') || /%00/i.test(rawPath)) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return null;
  const parts = (decoded.startsWith('/') ? decoded : `/${decoded}`).split('/');
  // Reject before normalize: an absolute path's leading ".." collapses to root and would hide the escape.
  if (parts.some((part) => part === '..')) return null;
  return parts.filter((part) => part !== '' && part !== '.').join('/');
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}
