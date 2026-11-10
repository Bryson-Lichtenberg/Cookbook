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

/**
 * Run every new function call from one completed model response, then ask for exactly one continuation.
 * Device tools are ignored so the board can answer them on its own channel.
 */
export async function answerFunctionCalls(options: {
  calls: readonly FunctionCall[];
  seen: Set<string>;
  execute: (name: string, args: string) => Promise<ToolResult>;
  send: (payload: unknown) => void;
  closed: () => boolean;
  followUp: Record<string, unknown>;
  log: (line: string) => void;
}): Promise<void> {
  const fresh = options.calls.filter((call) => !DEVICE_TOOL_NAMES.has(call.name) && !options.seen.has(call.callId));
  if (fresh.length === 0 || options.closed()) return;
  for (const call of fresh) {
    if (options.closed()) return;
    options.seen.add(call.callId);
    let result: ToolResult;
    try {
      result = await options.execute(call.name, call.arguments);
    } catch {
      result = toolErr('disconnected', 'The assistant lost its private connection.');
    }
    if (options.closed()) return;
    options.log(`chef tool ${call.name}`);
    options.send({
      type: 'conversation.item.create',
      item: { type: 'function_call_output', call_id: call.callId, output: JSON.stringify(result) },
    });
  }
  if (!options.closed()) options.send(options.followUp);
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
