import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

type LogRecord = {
  t?: string;
  sid?: string;
  ms?: number;
  event?: string;
  audioMs?: number;
  durationMs?: number;
  endReason?: string;
  reason?: string;
  userTurns?: number;
  responses?: number;
  cancelled?: number;
  overlaps?: number;
  tools?: number;
  toolErrors?: number;
  realtimeErrors?: number;
};

type CallRow = {
  start: string;
  sid: string;
  duration: string;
  end: string;
  device: string;
  turns: string;
  resp: string;
  cancel: string;
  overlaps: string;
  tools: string;
  toolErr: string;
  rtErr: string;
  connect: string;
  median: string;
};

export function defaultCallLogPath(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.STATE_DIR;
  const dir =
    raw === undefined || raw.trim() === ''
      ? path.resolve(fileURLToPath(new URL('../../state/', import.meta.url)))
      : path.resolve(raw);
  return path.join(dir, 'chef-calls.jsonl');
}

export function formatCallReport(jsonl: string, last = 10): string {
  const limit = Number.isInteger(last) && last > 0 ? Math.min(last, 1000) : 10;
  const calls = new Map<string, { start: string; events: LogRecord[] }>();
  for (const line of jsonl.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let record: LogRecord;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!isRecord(parsed)) continue;
      record = parsed;
    } catch {
      continue;
    }
    const sid = typeof record.sid === 'string' ? record.sid : '';
    if (!sid) continue;
    const existing = calls.get(sid);
    if (existing) existing.events.push(record);
    else calls.set(sid, { start: typeof record.t === 'string' ? record.t : '-', events: [record] });
  }
  const rows = [...calls.entries()].map(([sid, call]) => toRow(sid, call.start, call.events));
  const shown = rows.slice(-limit);
  if (shown.length === 0) return 'no calls\n';
  return `${render(shown)}\n`;
}

function toRow(sid: string, start: string, events: readonly LogRecord[]): CallRow {
  const summary = events.find((event) => event.event === 'call_summary');
  const answer = events.find((event) => event.event === 'answer_sent');
  const deviceEnd = events.find((event) => event.event === 'device_end');
  const latencies = events
    .filter((event) => event.event === 'first_audio' && typeof event.audioMs === 'number')
    .map((event) => event.audioMs ?? 0);
  const lastMs = [...events].reverse().find((event) => typeof event.ms === 'number')?.ms;
  const duration = summary && typeof summary.durationMs === 'number' ? summary.durationMs : lastMs;
  return {
    start,
    sid,
    duration: duration === undefined ? '-' : String(duration),
    end: summary && typeof summary.endReason === 'string' && summary.endReason ? summary.endReason : '-',
    device: deviceEnd && typeof deviceEnd.reason === 'string' && deviceEnd.reason ? deviceEnd.reason : '-',
    turns: num(summary?.userTurns),
    resp: num(summary?.responses),
    cancel: num(summary?.cancelled),
    overlaps: num(summary?.overlaps),
    tools: num(summary?.tools),
    toolErr: num(summary?.toolErrors),
    rtErr: num(summary?.realtimeErrors),
    connect: answer && typeof answer.ms === 'number' ? String(answer.ms) : '-',
    median: latencies.length > 0 ? String(median(latencies)) : '-',
  };
}

function render(rows: readonly CallRow[]): string {
  const header = ['start', 'sid', 'duration', 'end', 'device', 'turns', 'resp', 'cancel', 'overlaps', 'tools', 'toolErr', 'rtErr', 'connect', 'median'];
  const body = rows.map((row) => [
    row.start,
    row.sid,
    row.duration,
    row.end,
    row.device,
    row.turns,
    row.resp,
    row.cancel,
    row.overlaps,
    row.tools,
    row.toolErr,
    row.rtErr,
    row.connect,
    row.median,
  ]);
  const table = [header, ...body];
  const widths = header.map((_, index) => Math.max(...table.map((line) => (line[index] ?? '').length)));
  return table.map((line) => line.map((cell, index) => cell.padEnd(widths[index] ?? 0)).join('  ')).join('\n');
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? 0;
  return Math.round(((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2);
}

function num(value: number | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : '0';
}

function isRecord(value: unknown): value is LogRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function main(argv: readonly string[], env: NodeJS.ProcessEnv): string {
  let last = 10;
  let file: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    if (arg === '--last') {
      const parsed = Number(argv[index + 1]);
      if (Number.isInteger(parsed) && parsed > 0) last = parsed;
      index += 1;
      continue;
    }
    if (!arg.startsWith('--') && file === undefined) file = arg;
  }
  const target = file ? path.resolve(file) : defaultCallLogPath(env);
  try {
    return formatCallReport(readFileSync(target, 'utf8'), last);
  } catch {
    return 'no calls\n';
  }
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return path.resolve(entry) === fileURLToPath(import.meta.url);
}

if (isDirectRun()) process.stdout.write(main(process.argv.slice(2), process.env));
