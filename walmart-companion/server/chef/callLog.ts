import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import path from 'node:path';

const MAX_BYTES = 5 * 1024 * 1024;

export type LogValue = string | number | boolean;
export type LogFields = Record<string, LogValue | undefined>;

export type CallTrace = {
  readonly sid: string;
  readonly summarized: boolean;
  event: (name: string, fields?: LogFields) => void;
  summarize: (fields: LogFields) => void;
  elapsed: () => number;
};

export type CallLog = {
  start: (sid: string) => CallTrace;
  orphan: (sid: string, event: string, fields?: LogFields) => void;
};

export function createCallLog(options: {
  filePath?: string;
  log?: (line: string) => void;
  redact?: (line: string) => string;
  now?: () => number;
}): CallLog {
  const log = options.log ?? (() => undefined);
  const redact = options.redact ?? ((line: string) => line);
  const now = options.now ?? (() => Date.now());
  const filePath = options.filePath;

  function emit(sid: string, startedAt: number, event: string, fields: LogFields = {}): void {
    const ms = Math.max(0, now() - startedAt);
    const record: Record<string, LogValue> = { t: new Date(now()).toISOString(), sid, ms, event };
    const compactFields: LogFields = {};
    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined) continue;
      if (typeof value === 'string') {
        const limit = key === 'text' ? 240 : 80;
        const safe = redact(value).slice(0, limit);
        record[key] = safe;
        compactFields[key] = safe;
      } else {
        record[key] = value;
        compactFields[key] = value;
      }
    }
    const line = redact(JSON.stringify(record));
    appendLine(filePath, line);
    log(redact(compact(sid, ms, event, compactFields)));
  }

  function open(sid: string, startedAt: number): CallTrace {
    let summarized = false;
    return {
      sid,
      get summarized() {
        return summarized;
      },
      event: (name, fields) => emit(sid, startedAt, name, fields),
      summarize: (fields) => {
        if (summarized) return;
        summarized = true;
        emit(sid, startedAt, 'call_summary', fields);
      },
      elapsed: () => Math.max(0, now() - startedAt),
    };
  }

  return {
    start: (sid) => open(sid, now()),
    orphan: (sid, event, fields) => emit(sid, now(), event, fields),
  };
}

function compact(sid: string, ms: number, event: string, fields: LogFields): string {
  const parts = [`chef call=${sid} +${ms} ${event}`];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    const text = typeof value === 'string' ? value : String(value);
    parts.push(`${key}=${text.replace(/[\s=]+/g, '_').slice(0, 160)}`);
  }
  return parts.join(' ');
}

function appendLine(filePath: string | undefined, line: string): void {
  if (!filePath) return;
  try {
    mkdirSync(path.dirname(filePath), { recursive: true });
    let size = 0;
    try {
      size = statSync(filePath).size;
    } catch {
      size = 0;
    }
    if (size > MAX_BYTES) {
      try {
        renameSync(filePath, `${filePath}.1`);
      } catch {
        // Keep appending to the current file if the rotation rename fails.
      }
    }
    appendFileSync(filePath, `${line}\n`, 'utf8');
  } catch {
    // A log write must not take down a live call.
  }
}
