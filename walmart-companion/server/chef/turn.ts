import { DEVICE_TOOL_NAMES } from './prompts.ts';
import { toolErr, type ToolResult } from './types.ts';

export type FunctionCall = { name: string; callId: string; arguments: string };

export function completedFunctionCalls(event: Record<string, unknown>): FunctionCall[] {
  if (event.type !== 'response.done' || !isRecord(event.response)) return [];
  const status = event.response.status;
  if (status !== undefined && status !== 'completed') return [];
  if (!Array.isArray(event.response.output)) return [];
  const calls: FunctionCall[] = [];
  for (const item of event.response.output) {
    if (!isRecord(item) || item.type !== 'function_call') continue;
    if (typeof item.name !== 'string' || typeof item.call_id !== 'string' || item.call_id === '') continue;
    const args = typeof item.arguments === 'string' && item.arguments !== '' ? item.arguments : '{}';
    calls.push({ name: item.name, callId: item.call_id, arguments: args });
  }
  return calls;
}

export function assistantText(event: Record<string, unknown>): string {
  if (event.type !== 'response.done' || !isRecord(event.response) || !Array.isArray(event.response.output)) return '';
  const parts: string[] = [];
  for (const item of event.response.output) {
    if (!isRecord(item) || item.type !== 'message' || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (!isRecord(part)) continue;
      if (typeof part.text === 'string' && part.text.trim()) parts.push(part.text.trim());
      if (typeof part.transcript === 'string' && part.transcript.trim()) parts.push(part.transcript.trim());
    }
  }
  return parts.join('\n').trim();
}

export type TokenUse = { inputTokens: number; outputTokens: number; cachedTokens: number };

export function usageFromResponse(event: Record<string, unknown>): TokenUse {
  const blank = { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
  if (!isRecord(event.response) || !isRecord(event.response.usage)) return blank;
  const usage = event.response.usage;
  const inputTokens = numberField(usage.input_tokens);
  const outputTokens = numberField(usage.output_tokens);
  const details = isRecord(usage.input_token_details) ? usage.input_token_details : undefined;
  const cachedTokens = details ? numberField(details.cached_tokens) : 0;
  return { inputTokens, outputTokens, cachedTokens };
}

/** Text rates for gpt-realtime-2.1, per OpenAI's pricing table. Audio tokens are not used by the text harness. */
export function estimateTextUsd(usage: TokenUse): number {
  const cached = Math.min(usage.cachedTokens, usage.inputTokens);
  const fresh = Math.max(0, usage.inputTokens - cached);
  return (fresh * 4 + cached * 0.4 + usage.outputTokens * 24) / 1_000_000;
}

export function userUtterance(event: Record<string, unknown>): { id: string; text: string } | null {
  if (event.type === 'conversation.item.input_audio_transcription.completed') {
    const text = typeof event.transcript === 'string' ? event.transcript.trim() : '';
    if (!text) return null;
    const id = typeof event.item_id === 'string' && event.item_id ? event.item_id : text;
    return { id: `tx:${id}`, text };
  }
  if (event.type !== 'conversation.item.done' && event.type !== 'conversation.item.added') return null;
  if (!isRecord(event.item) || event.item.role !== 'user') return null;
  const text = textFromContent(event.item.content);
  if (!text) return null;
  const id = typeof event.item.id === 'string' && event.item.id ? event.item.id : text;
  return { id: `item:${id}`, text };
}

/** Voice sideband output for EndConversation and SetVolume. The text harness never offers these tools. */
export function deviceToolOutput(call: FunctionCall): string {
  if (call.name === 'EndConversation') return JSON.stringify({ ok: true, next: 'Say a brief goodbye.' });
  if (call.name !== 'SetVolume') return JSON.stringify({ ok: false, error: 'invalid' });
  let volume: unknown;
  try {
    const parsed = JSON.parse(call.arguments) as unknown;
    volume = isRecord(parsed) ? parsed.volume : undefined;
  } catch {
    volume = undefined;
  }
  if (typeof volume !== 'number' || !Number.isInteger(volume) || volume < 0 || volume > 100) {
    return JSON.stringify({ ok: false, error: 'invalid' });
  }
  return JSON.stringify({ ok: true, volume });
}

export type ToolOutcome = { ok: boolean; error?: string; ms: number };

/**
 * Run every new function call from one completed model response, then ask for one continuation.
 * Device tools are answered only when deviceOutput is set. The text harness omits it, so those
 * calls stay deduped and unanswered here.
 */
export async function answerFunctionCalls(options: {
  calls: readonly FunctionCall[];
  seen: Set<string>;
  execute: (name: string, args: string) => Promise<ToolResult>;
  send: (payload: unknown) => void;
  closed: () => boolean;
  followUp: Record<string, unknown>;
  log: (line: string) => void;
  deviceOutput?: (call: FunctionCall) => string;
  /** Resolves with a result to answer the call without executing it. */
  beforeExecute?: (call: FunctionCall) => Promise<ToolResult | void>;
  /** When set, followUp is sent only if this resolves true. Omitted means always send. */
  decideFollowUp?: () => Promise<boolean>;
  onToolStart?: (call: FunctionCall) => void;
  onToolDone?: (call: FunctionCall, outcome: ToolOutcome) => void;
  /** Every output of this response was sent. Runs before the continuation is decided. */
  onBatchDone?: () => void;
}): Promise<void> {
  const fresh = options.calls.filter((call) => {
    if (options.seen.has(call.callId)) return false;
    if (DEVICE_TOOL_NAMES.has(call.name) && !options.deviceOutput) return false;
    return true;
  });
  if (fresh.length === 0 || options.closed()) return;
  for (const call of fresh) {
    if (options.closed()) return;
    options.seen.add(call.callId);
    const refused =
      options.beforeExecute && !DEVICE_TOOL_NAMES.has(call.name) ? await options.beforeExecute(call) : undefined;
    if (options.closed()) return;
    const startedAt = Date.now();
    options.onToolStart?.(call);
    let output: string;
    let ok = false;
    let error: string | undefined;
    try {
      if (DEVICE_TOOL_NAMES.has(call.name)) {
        output = options.deviceOutput?.(call) ?? JSON.stringify({ ok: false, error: 'invalid' });
        const parsed = JSON.parse(output) as { ok?: boolean; error?: string };
        ok = parsed.ok === true;
        if (!ok) error = typeof parsed.error === 'string' ? parsed.error : 'invalid';
      } else {
        const result = refused ?? (await options.execute(call.name, call.arguments));
        output = JSON.stringify(result);
        ok = result.ok;
        if (!result.ok) error = result.error;
      }
    } catch {
      output = JSON.stringify(toolErr('disconnected', 'The assistant lost its private connection.'));
      ok = false;
      error = 'disconnected';
    }
    options.onToolDone?.(call, { ok, ms: Math.max(0, Date.now() - startedAt), ...(error ? { error } : {}) });
    if (options.closed()) return;
    options.log(`chef tool ${call.name}`);
    options.send({
      type: 'conversation.item.create',
      item: { type: 'function_call_output', call_id: call.callId, output },
    });
  }
  if (options.closed()) return;
  options.onBatchDone?.();
  if (options.decideFollowUp) {
    const go = await options.decideFollowUp();
    if (!go || options.closed()) return;
  }
  options.send(options.followUp);
}

function textFromContent(content: unknown): string {
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const part of content) {
    if (!isRecord(part)) continue;
    if (typeof part.text === 'string' && part.text.trim()) parts.push(part.text.trim());
    if (typeof part.transcript === 'string' && part.transcript.trim()) parts.push(part.transcript.trim());
  }
  return parts.join(' ').trim();
}

function numberField(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
