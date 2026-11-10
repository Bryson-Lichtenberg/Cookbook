import type { Check, VoiceMetrics } from './metrics.ts';

export const MEASUREMENT_NOTE =
  'These tests exercise the OpenAI audio service over WebRTC with synthesized speech and do NOT measure the CoreS3 microphone, speaker, acoustic echo, or room noise.';

export type ReportRow = {
  id: string;
  title: string;
  pass: boolean;
  skipped?: string;
  checks: Check[];
  metrics: VoiceMetrics | null;
  costUsd: number;
};

export function buildReport(options: {
  rows: ReportRow[];
  spentUsd: number;
  budgetUsd: number;
  catalog: { id: string; title: string }[];
  filter: string[];
}): string {
  const ran = options.rows.filter((row) => !row.skipped);
  const passed = ran.filter((row) => row.pass).length;
  const failed = ran.filter((row) => !row.pass);
  const lines = [
    '# Chef voice evaluation',
    '',
    MEASUREMENT_NOTE,
    '',
    `Ran ${ran.length} of ${options.catalog.length} scenarios. Objective pass rate ${passed}/${ran.length || 0}.`,
    `Approximate cost $${options.spentUsd.toFixed(4)} of a $${options.budgetUsd.toFixed(2)} budget.`,
    'Token rates: audio input $32/1M, cached input $0.40/1M, text input $4/1M, text output $24/1M, audio output $64/1M, plus about $0.003 per minute of transcription estimated from the synthesized utterance length.',
    options.filter.length > 0 ? `Filter: ${options.filter.join(', ')}.` : 'Filter: all scenarios.',
    '',
    '## Scenarios',
    '',
    ...options.catalog.map((scenario) => {
      const row = options.rows.find((item) => item.id === scenario.id);
      const state = !row ? 'not selected' : row.skipped ? `skipped (${row.skipped})` : row.pass ? 'pass' : 'fail';
      return `- ${state}: ${scenario.id}: ${scenario.title}`;
    }),
    '',
    '## Metrics',
    '',
    '| Scenario | Result | Ready ms | Speech end → audio ms | Stopped → response ms | Responses | Cancelled | Overlaps | Greetings | Narrated | Speech started | Cost |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...ran.map((row) => metricRow(row)),
    '',
    '## Interruptions',
    '',
    '| Scenario | Speech → server VAD ms | → cancelled ms | → buffer cleared ms | → inbound silence ms | Stale frames | Usable after |',
    '| --- | ---: | ---: | ---: | ---: | ---: | --- |',
    ...ran.map((row) => interruptRow(row)),
    '',
    '## Checks',
    '',
  ];
  for (const row of ran) {
    lines.push(`### ${row.pass ? 'Passed' : 'Failed'}: ${row.id}`);
    lines.push('');
    for (const item of row.checks) {
      lines.push(`- ${item.pass ? 'pass' : 'fail'} \`${item.name}\`: ${item.detail}`);
    }
    if (row.metrics) {
      const tools = Object.entries(row.metrics.toolCounts)
        .map(([name, count]) => `${name} ${count}`)
        .join(', ');
      const hits = row.metrics.transcriptionHits.map((hit) => `${hit.word} ${hit.hit ? 'yes' : 'no'}`).join(', ');
      lines.push(`- tools: ${tools || 'none'}`);
      lines.push(`- keyword transcripts: ${hits || 'none'}`);
      lines.push(`- committed user turns: ${row.metrics.userTurnsCommitted}`);
    }
    lines.push('');
  }
  lines.push('## Failures');
  lines.push('');
  lines.push(failed.length === 0 ? 'None.' : failed.map((row) => `- ${row.id}`).join('\n'));
  lines.push('');
  lines.push('## Limitations');
  lines.push('');
  lines.push(`- ${MEASUREMENT_NOTE}`);
  lines.push('- The soft device sends scripted WAVs. It never opens a serial port, never talks to a CoreS3, and never plays through the Mac speakers.');
  lines.push('- Timing includes WebRTC and codec delay. Inbound RMS is when audio arrives at the client, not when a speaker would radiate it.');
  lines.push('- Transcription dollars are estimated from local clip length. Token dollars come from `response.done` usage. Undifferentiated tokens are priced as audio.');
  lines.push('- A meal-plan write is counted from the tool result in the client trace or the server call log. When neither exists yet, one observed plan mutation after `applyMealPlanChanges` is accepted.');
  lines.push('- The sideband answers `EndConversation` and `SetVolume`. The soft device does not. `assistant_audio_end` waits up to 8 seconds for a later audio segment, so the next user line can start several seconds after the previous answer.');
  lines.push('');
  return lines.join('\n');
}

function metricRow(row: ReportRow): string {
  const metrics = row.metrics;
  const result = row.pass ? 'pass' : 'fail';
  return `| ${row.id} | ${result} | ${ms(metrics?.readyMs)} | ${ms(metrics?.speechEndToAudioMs)} | ${ms(metrics?.stoppedToResponseCreatedMs)} | ${metrics?.responses ?? 'n/a'} | ${metrics?.cancelled ?? 'n/a'} | ${metrics?.overlaps ?? 'n/a'} | ${metrics?.greetings ?? 'n/a'} | ${metrics?.narratedToolCalls ?? 'n/a'} | ${metrics?.speechStartedCount ?? 'n/a'} | ${row.costUsd.toFixed(4)} |`;
}

function interruptRow(row: ReportRow): string {
  const interruption = row.metrics?.interruption;
  if (!interruption) return `| ${row.id} | n/a | n/a | n/a | n/a | n/a | n/a |`;
  const usable = row.metrics?.usableAfterInterruption;
  return `| ${row.id} | ${ms(interruption.speechToServerStartedMs)} | ${ms(interruption.speechToCancelledMs)} | ${ms(interruption.speechToClearedMs)} | ${ms(interruption.speechToSilentMs)} | ${interruption.staleFrames} | ${usable === null || usable === undefined ? 'n/a' : usable ? 'yes' : 'no'} |`;
}

function ms(value: number | null | undefined): string {
  return value === null || value === undefined ? 'n/a' : String(value);
}
