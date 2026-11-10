import { CHEF_INSTRUCTIONS } from './prompts.ts';
import type { ChefSocket } from './realtime.ts';
import { noteAssistantReply, noteUserTurn, type ChefSession } from './session.ts';
import { CHEF_TOOL_DEFINITIONS } from './tools.ts';
import {
  answerFunctionCalls,
  assistantText,
  completedFunctionCalls,
  usageFromResponse,
  type TokenUse,
} from './turn.ts';
import type { ToolResult } from './types.ts';

const MAX_TOOL_ROUNDS = 6;

export const CHEF_TEXT_INSTRUCTIONS = `${CHEF_INSTRUCTIONS} This session is text only. SetVolume and EndConversation are unavailable. Do not call them.`;

export type TextToolTrace = {
  name: string;
  arguments: unknown;
  result: ToolResult;
};

export type TextTurn = {
  replies: string[];
  tools: TextToolTrace[];
  usage: TokenUse;
  error?: string;
};

export type TextChef = {
  configured: Promise<void>;
  say: (text: string) => Promise<TextTurn>;
  close: () => void;
};

export function textSessionBody(model: string): Record<string, unknown> {
  return {
    type: 'realtime',
    model,
    instructions: CHEF_TEXT_INSTRUCTIONS,
    output_modalities: ['text'],
    tool_choice: 'auto',
    tools: CHEF_TOOL_DEFINITIONS,
  };
}

export function attachTextChef(options: {
  model: string;
  session: ChefSession;
  execute: (name: string, args: unknown) => Promise<ToolResult>;
  socket: ChefSocket;
  log?: (line: string) => void;
  configureTimeoutMs?: number;
}): TextChef {
  const log = options.log ?? (() => undefined);
  const seen = new Set<string>();
  let closed = false;
  let tail: Promise<void> = Promise.resolve();
  let resolveConfigured: () => void = () => undefined;
  let rejectConfigured: (err: Error) => void = () => undefined;
  let settled = false;
  const configured = new Promise<void>((resolve, reject) => {
    resolveConfigured = resolve;
    rejectConfigured = reject;
  });
  const timer = setTimeout(() => fail(new Error('text session configure timeout')), options.configureTimeoutMs ?? 8_000);
  let pending: Pending | null = null;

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
    resolveConfigured();
  }

  function send(payload: unknown): void {
    if (closed) return;
    try {
      options.socket.send(JSON.stringify(payload));
    } catch {
      closed = true;
    }
  }

  function enqueue(task: () => Promise<void>): void {
    tail = tail.then(task, task);
  }

  function finishPending(error?: string): void {
    const current = pending;
    if (!current || current.done) return;
    current.done = true;
    if (error) current.error = error;
    current.resolve();
  }

  async function onEvent(event: Record<string, unknown>): Promise<void> {
    const type = typeof event.type === 'string' ? event.type : '';
    if (type === 'session.updated') succeed();
    if (type === 'error' && !settled) fail(new Error('text session rejected'));
    if (type === 'error' && pending && !pending.done) {
      finishPending(errorMessage(event));
      return;
    }
    if (type !== 'response.done' || !pending || pending.done) return;
    const status = isRecord(event.response) && typeof event.response.status === 'string' ? event.response.status : 'completed';
    const usage = usageFromResponse(event);
    pending.usage.inputTokens += usage.inputTokens;
    pending.usage.outputTokens += usage.outputTokens;
    pending.usage.cachedTokens += usage.cachedTokens;
    const text = assistantText(event);
    if (text) pending.replies.push(text);
    const calls = completedFunctionCalls(event);
    noteAssistantReply(options.session, { status, spoke: text.length > 0, calledTools: calls.length > 0 });
    if (status !== 'completed') {
      finishPending(`response ${status}`);
      return;
    }
    if (calls.length === 0) {
      finishPending();
      return;
    }
    pending.rounds += 1;
    if (pending.rounds > MAX_TOOL_ROUNDS) {
      finishPending('too many tool rounds');
      return;
    }
    await answerFunctionCalls({
      calls,
      seen,
      execute: async (name, args) => {
        const result = await options.execute(name, args);
        pending?.tools.push({ name, arguments: parseArgs(args), result });
        return result;
      },
      send,
      closed: () => closed,
      followUp: { type: 'response.create', response: { output_modalities: ['text'] } },
      log,
    });
  }

  options.socket.addEventListener('open', () => {
    send({ type: 'session.update', session: textSessionBody(options.model) });
  });
  options.socket.addEventListener('message', (event) => {
    const parsed = parseEvent(event.data);
    if (!parsed) return;
    enqueue(() => onEvent(parsed));
  });
  options.socket.addEventListener('error', () => {
    fail(new Error('text session error'));
    finishPending('text session error');
  });
  options.socket.addEventListener('close', () => {
    closed = true;
    fail(new Error('text session closed'));
    finishPending('text session closed');
  });

  return {
    configured,
    say: async (text) => {
      await configured;
      if (closed) throw new Error('text session closed');
      if (pending && !pending.done) throw new Error('a turn is already running');
      noteUserTurn(options.session, text);
      const turn = createPending();
      pending = turn;
      send({
        type: 'conversation.item.create',
        item: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
      });
      send({ type: 'response.create', response: { output_modalities: ['text'] } });
      await turn.donePromise;
      return {
        replies: turn.replies,
        tools: turn.tools,
        usage: turn.usage,
        ...(turn.error ? { error: turn.error } : {}),
      };
    },
    close: () => {
      clearTimeout(timer);
      closed = true;
      finishPending('text session closed');
      try {
        options.socket.close();
      } catch {
        // Already closed.
      }
    },
  };
}

type Pending = {
  replies: string[];
  tools: TextToolTrace[];
  usage: TokenUse;
  rounds: number;
  error?: string;
  done: boolean;
  resolve: () => void;
  donePromise: Promise<void>;
};

function createPending(): Pending {
  let resolve: () => void = () => undefined;
  const donePromise = new Promise<void>((done) => {
    resolve = done;
  });
  return {
    replies: [],
    tools: [],
    usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
    rounds: 0,
    done: false,
    resolve,
    donePromise,
  };
}

function parseArgs(args: string): unknown {
  try {
    return JSON.parse(args) as unknown;
  } catch {
    return args;
  }
}

function errorMessage(event: Record<string, unknown>): string {
  if (!isRecord(event.error)) return 'realtime error';
  return typeof event.error.message === 'string' ? event.error.message : 'realtime error';
}

function parseEvent(data: unknown): Record<string, unknown> | null {
  const text = typeof data === 'string' ? data : '';
  if (!text || text.length > 1_000_000) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!isRecord(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
