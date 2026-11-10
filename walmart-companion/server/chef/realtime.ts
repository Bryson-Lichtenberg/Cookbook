import { DEVICE_TOOL_NAMES } from './prompts.ts';
import { sidebandUrl } from './signaling.ts';
import { toolErr, type ToolResult } from './types.ts';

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
  socketFactory: ChefSocketFactory;
  log: (line: string) => void;
  onClose?: () => void;
  configureTimeoutMs?: number;
}): Sideband {
  const socket = options.socketFactory(sidebandUrl(options.callId), {
    Authorization: `Bearer ${options.apiKey}`,
  });
  const outputs = new Map<string, ToolResult>();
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

  function acceptTool(name: string, callId: string, args: string): void {
    if (DEVICE_TOOL_NAMES.has(name) || callId === '') return;
    enqueue(async () => {
      if (outputs.has(callId)) return;
      if (closed) return;
      let result: ToolResult;
      try {
        result = await options.execute(name, args);
      } catch {
        result = toolErr('disconnected', 'The assistant lost its private connection.');
      }
      outputs.set(callId, result);
      if (closed) return;
      options.log(`chef tool ${name}`);
      send({
        type: 'conversation.item.create',
        item: { type: 'function_call_output', call_id: callId, output: JSON.stringify(result) },
      });
      send({ type: 'response.create' });
    });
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
    for (const call of toolCalls(parsed)) acceptTool(call.name, call.callId, call.arguments);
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

function toolCalls(event: Record<string, unknown>): { name: string; callId: string; arguments: string }[] {
  if (event.type === 'response.function_call_arguments.done') {
    return oneCall(event);
  }
  if (event.type !== 'response.done' || !isRecord(event.response) || !Array.isArray(event.response.output)) return [];
  const calls: { name: string; callId: string; arguments: string }[] = [];
  for (const item of event.response.output) {
    if (!isRecord(item)) continue;
    calls.push(...oneCall(item));
  }
  return calls;
}

function oneCall(item: Record<string, unknown>): { name: string; callId: string; arguments: string }[] {
  if (item.type === 'response.function_call_arguments.done' || item.type === 'function_call') {
    if (typeof item.name !== 'string' || typeof item.call_id !== 'string') return [];
    const args = typeof item.arguments === 'string' && item.arguments !== '' ? item.arguments : '{}';
    return [{ name: item.name, callId: item.call_id, arguments: args }];
  }
  return [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
