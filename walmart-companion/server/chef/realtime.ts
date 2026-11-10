import { sidebandUrl } from './signaling.ts';
import { answerFunctionCalls, completedFunctionCalls, userUtterance } from './turn.ts';
import type { ToolResult } from './types.ts';

export type ChefSocketEvent = { data?: unknown };

export type ChefSocket = {
  send: (data: string) => void;
  close: () => void;
  addEventListener: (type: 'open' | 'message' | 'error' | 'close', listener: (event: ChefSocketEvent) => void) => void;
};

export type ChefSocketFactory = (url: string, headers: Record<string, string>) => ChefSocket;

export function nodeChefSocket(url: string, headers: Record<string, string>): ChefSocket {
  const Socket = WebSocket as unknown as new (
    url: string,
    options?: { headers?: Record<string, string> },
  ) => ChefSocket;
  return new Socket(url, { headers });
}

export type Sideband = {
  configured: Promise<void>;
  close: () => void;
};

export function attachChefSideband(options: {
  callId: string;
  apiKey: string;
  session: Record<string, unknown>;
  execute: (name: string, args: unknown) => Promise<ToolResult>;
  onUserTurn?: (text: string) => void;
  socketFactory: ChefSocketFactory;
  log: (line: string) => void;
  onClose?: () => void;
  configureTimeoutMs?: number;
}): Sideband {
  const socket = options.socketFactory(sidebandUrl(options.callId), {
    Authorization: `Bearer ${options.apiKey}`,
  });
  const seen = new Set<string>();
  const heard = new Set<string>();
  let tail: Promise<void> = Promise.resolve();
  let closed = false;
  let notified = false;
  let settled = false;
  function notifyClosed(): void {
    if (notified) return;
    notified = true;
    closed = true;
    options.onClose?.();
  }
  let resolveConfigured: () => void = () => undefined;
  let rejectConfigured: (err: Error) => void = () => undefined;
  const configured = new Promise<void>((resolve, reject) => {
    resolveConfigured = resolve;
    rejectConfigured = reject;
  });
  const timer = setTimeout(() => fail(new Error('sideband configure timeout')), options.configureTimeoutMs ?? 8_000);

  function fail(err: Error): void {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    rejectConfigured(err);
  }

  function succeed(): void {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    options.log('chef sideband configured');
    resolveConfigured();
  }

  function send(payload: unknown): void {
    if (closed) return;
    try {
      socket.send(JSON.stringify(payload));
    } catch {
      closed = true;
    }
  }

  function enqueue(task: () => Promise<void>): void {
    tail = tail.then(task, task);
  }

  function acceptResponse(event: Record<string, unknown>): void {
    const spoken = userUtterance(event);
    if (spoken && !heard.has(spoken.id)) {
      heard.add(spoken.id);
      if (spoken.id.startsWith('tx:')) heard.add(`item:${spoken.id.slice(3)}`);
      options.onUserTurn?.(spoken.text);
    }
    const calls = completedFunctionCalls(event);
    if (calls.length === 0) return;
    enqueue(() =>
      answerFunctionCalls({
        calls,
        seen,
        execute: (name, args) => options.execute(name, args),
        send,
        closed: () => closed,
        followUp: { type: 'response.create' },
        log: options.log,
      }),
    );
  }

  socket.addEventListener('open', () => {
    options.log('chef sideband open');
    send({ type: 'session.update', session: options.session });
  });
  socket.addEventListener('message', (event) => {
    const parsed = parseEvent(event.data);
    if (!parsed) return;
    const type = typeof parsed.type === 'string' ? parsed.type : '';
    if (type === 'session.updated') succeed();
    if (type === 'error' && !settled) fail(new Error('sideband rejected the session'));
    acceptResponse(parsed);
  });
  socket.addEventListener('error', () => {
    options.log('chef sideband error');
    fail(new Error('sideband error'));
  });
  socket.addEventListener('close', () => {
    options.log('chef sideband closed');
    notifyClosed();
    fail(new Error('sideband closed'));
  });

  return {
    configured,
    close: () => {
      clearTimeout(timer);
      notifyClosed();
      try {
        socket.close();
      } catch {
        // Already closed.
      }
    },
  };
}

function parseEvent(data: unknown): Record<string, unknown> | null {
  const text = eventText(data);
  if (!text || text.length > 1_000_000) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!isRecord(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function eventText(data: unknown): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  return '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
