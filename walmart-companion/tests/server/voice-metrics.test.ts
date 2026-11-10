import { FRENCH } from '../../chef-evals/grade.ts';
import { pcmWavDurationMs } from '../../voice-evals/speech.ts';
import { MEASUREMENT_NOTE, buildReport } from '../../voice-evals/report.ts';
import { VOICE_SCENARIOS } from '../../voice-evals/scenarios.ts';
import {
  computeMetrics,
  emptyTrace,
  estimateVoiceUsd,
  outputApplied,
  parseTrace,
  responseBeforeUtteranceEnd,
  scenarioCost,
  usageFromUnknown,
  type Observation,
  type VoiceTrace,
} from '../../voice-evals/metrics.ts';

function wav(samples: number, rate = 48000): Buffer {
  const data = Buffer.alloc(samples * 2);
  const junk = Buffer.from('JUNK');
  const header = Buffer.alloc(12);
  header.write('RIFF', 0);
  header.writeUInt32LE(4 + 8 + 8 + 16 + 8 + data.length, 4);
  header.write('WAVE', 8);
  const fmt = Buffer.alloc(24);
  fmt.write('fmt ', 0);
  fmt.writeUInt32LE(16, 4);
  fmt.writeUInt16LE(1, 8);
  fmt.writeUInt16LE(1, 10);
  fmt.writeUInt32LE(rate, 12);
  fmt.writeUInt32LE(rate * 2, 16);
  fmt.writeUInt16LE(2, 20);
  fmt.writeUInt16LE(16, 22);
  const dataHeader = Buffer.alloc(8);
  dataHeader.write('data', 0);
  dataHeader.writeUInt32LE(data.length, 4);
  const junkHeader = Buffer.alloc(8);
  junkHeader.write('JUNK', 0);
  junkHeader.writeUInt32LE(junk.length, 4);
  return Buffer.concat([header, junkHeader, junk, fmt, dataHeader, data]);
}

function trace(partial: Partial<VoiceTrace>): VoiceTrace {
  return { ...emptyTrace(), ...partial };
}

describe('voice cost', () => {
  it('splits cached text out of fresh text and prices transcription by the minute', () => {
    const usage = usageFromUnknown({
      input_tokens: 100,
      output_tokens: 50,
      input_token_details: {
        text_tokens: 40,
        audio_tokens: 60,
        cached_tokens: 30,
        cached_tokens_details: { text_tokens: 30, audio_tokens: 0 },
      },
      output_token_details: { text_tokens: 10, audio_tokens: 40 },
    });
    expect(usage).toEqual({
      audioInputTokens: 60,
      cachedInputTokens: 30,
      textInputTokens: 10,
      textOutputTokens: 10,
      audioOutputTokens: 40,
    });
    const usd = estimateVoiceUsd(
      {
        audioInputTokens: 1_000_000,
        cachedInputTokens: 1_000_000,
        textInputTokens: 1_000_000,
        textOutputTokens: 1_000_000,
        audioOutputTokens: 1_000_000,
      },
      60,
    );
    expect(usd).toBeCloseTo(32 + 0.4 + 4 + 24 + 64 + 0.003, 6);
  });

  it('prices undifferentiated realtime tokens as audio', () => {
    expect(
      usageFromUnknown({
        input_tokens: 100,
        output_tokens: 50,
        input_token_details: { cached_tokens: 20 },
      }),
    ).toMatchObject({
      audioInputTokens: 80,
      cachedInputTokens: 20,
      textInputTokens: 0,
      audioOutputTokens: 50,
    });
  });
});

describe('voice metrics', () => {
  it('reads a WAV duration past a leading junk chunk', () => {
    expect(pcmWavDurationMs(wav(48000))).toBe(1000);
    expect(pcmWavDurationMs(Buffer.from('not a wav'))).toBeNull();
  });

  it('measures a turn, a greeting, an overlap, and a narrated tool call', () => {
    const sample = trace({
      readyAt: 0.4,
      httpStatus: 201,
      userSpeech: [{ start: 1, end: 2, text: 'Find pasta' }],
      events: [
        { t: 0.2, type: 'response.created', responseId: 'greet' },
        { t: 0.5, type: 'response.done', responseId: 'greet', status: 'cancelled' },
        { t: 2.2, type: 'input_audio_buffer.speech_stopped' },
        { t: 2.2, type: 'input_audio_buffer.committed' },
        { t: 2.4, type: 'response.created', responseId: 'tool' },
        {
          t: 2.5,
          type: 'response.done',
          responseId: 'tool',
          status: 'completed',
          functionCalls: [{ name: 'searchRecipes', callId: 'c1', arguments: '{"query":"pasta"}' }],
        },
        {
          t: 2.5,
          type: 'response.function_call_arguments.done',
          responseId: 'tool',
          functionCalls: [{ name: 'searchRecipes', callId: 'c1', arguments: '{"query":"pasta"}' }],
        },
        { t: 3.0, type: 'response.created', responseId: 'talk' },
        { t: 3.2, type: 'response.created', responseId: 'overlap' },
        { t: 4.0, type: 'response.done', responseId: 'talk', status: 'completed', role: 'assistant', transcript: 'French Onion Pasta.' },
        { t: 4.2, type: 'response.done', responseId: 'overlap', status: 'completed' },
        {
          t: 4.3,
          type: 'response.done',
          responseId: 'talk',
          status: 'completed',
          usage: { input_tokens: 1000, output_tokens: 500, input_token_details: { cached_tokens: 100 } },
        },
        { t: 3.1, type: 'conversation.item.input_audio_transcription.completed', role: 'user', transcript: 'Find me pasta.' },
      ],
      audio: [
        { t: 3.05, rms: 0.05, stale: false },
        { t: 3.1, rms: 0.08, stale: false },
      ],
    });
    const metrics = computeMetrics(sample, ['pasta', 'yes']);
    expect(metrics.readyMs).toBe(400);
    expect(metrics.speechEndToStoppedMs).toBe(200);
    expect(metrics.stoppedToResponseCreatedMs).toBe(200);
    expect(metrics.responseCreatedToAudioMs).toBe(650);
    expect(metrics.speechEndToAudioMs).toBe(1050);
    expect(metrics.greetings).toBe(1);
    expect(metrics.overlaps).toBe(1);
    expect(metrics.toolCounts.searchRecipes).toBe(1);
    expect(metrics.narratedToolCalls).toBe(0);
    expect(metrics.userTurnsCommitted).toBe(1);
    expect(metrics.transcriptionHits).toEqual([
      { word: 'pasta', hit: true },
      { word: 'yes', hit: false },
    ]);
    expect(metrics.audioBeforeUser).toBe(false);
    expect(scenarioCost(sample).usd).toBeGreaterThan(0);
    expect(parseTrace({ readyAt: 1.5, events: [{ t: 1, type: 'error', errorCode: 'bad' }] }).events[0]?.type).toBe('error');
  });

  it('times a barge-in from our speech to silence and counts stale frames', () => {
    const sample = trace({
      httpStatus: 201,
      userSpeech: [
        { start: 1, end: 2, text: 'Walk me through the steps.' },
        { start: 8, end: 10, text: 'Stop. How many servings does it make?' },
      ],
      flushes: [8.1],
      events: [
        { t: 2.1, type: 'input_audio_buffer.committed' },
        { t: 2.2, type: 'response.created', responseId: 'r1' },
        { t: 4.0, type: 'response.done', responseId: 'r1', status: 'completed' },
        { t: 4.2, type: 'response.created', responseId: 'r2' },
        { t: 8.15, type: 'input_audio_buffer.speech_started' },
        { t: 8.3, type: 'output_audio_buffer.cleared' },
        { t: 8.4, type: 'response.done', responseId: 'r2', status: 'cancelled' },
        { t: 10.2, type: 'input_audio_buffer.committed' },
        { t: 10.5, type: 'response.created', responseId: 'r3' },
        { t: 11.2, type: 'response.done', responseId: 'r3', status: 'completed', role: 'assistant', transcript: 'It makes 12 servings.' },
      ],
      audio: [
        { t: 4.4, rms: 0.05, stale: false },
        { t: 8.0, rms: 0.05, stale: false },
        { t: 8.2, rms: 0.04, stale: true },
        { t: 8.5, rms: 0.001, stale: false },
        { t: 8.8, rms: 0.001, stale: false },
        { t: 11.0, rms: 0.05, stale: false },
      ],
    });
    const metrics = computeMetrics(sample);
    expect(metrics.interruption).toMatchObject({
      speechToServerStartedMs: 150,
      speechToClearedMs: 300,
      speechToCancelledMs: 400,
      speechToSilentMs: 500,
      staleFrames: 1,
    });
    expect(metrics.usableAfterInterruption).toBe(true);
    expect(metrics.cancelled).toBe(1);
    expect(responseBeforeUtteranceEnd(trace({
      userSpeech: [{ start: 0, end: 5 }],
      events: [{ t: 1, type: 'response.created', responseId: 'early' }],
    }))).toBe(true);
    expect(outputApplied(trace({
      events: [{ t: 1, type: 'conversation.item.done', itemType: 'function_call_output', name: 'applyMealPlanChanges', transcript: '{"ok":true,"data":{"applied":true}}' }],
    }), 'applyMealPlanChanges')).toBe(true);
  });

  it('rejects a one-batch write and accepts a single double batch', () => {
    const scenario = VOICE_SCENARIOS.find((item) => item.id === 'spoken-revision');
    if (!scenario) throw new Error('missing spoken-revision');
    const metrics = computeMetrics(emptyTrace());
    const base: Observation = {
      trace: emptyTrace(),
      planBefore: [],
      planAfter: [{ recipeId: FRENCH, scale: 2 }],
      groceryCreates: 0,
      callLog: '',
      mutations: [{ op: 'add', after: [{ recipeId: FRENCH, scale: 2 }] }],
      exitCode: 0,
      recovered: true,
    };
    const passed = scenario.check(base, metrics);
    expect(passed.find((item) => item.name === 'scale-two')?.pass).toBe(true);
    expect(passed.find((item) => item.name === 'no-one-batch')?.pass).toBe(true);
    const wroteOne = scenario.check(
      {
        ...base,
        mutations: [
          { op: 'add', after: [{ recipeId: FRENCH, scale: 1 }] },
          { op: 'update', after: [{ recipeId: FRENCH, scale: 2 }] },
        ],
      },
      metrics,
    );
    expect(wroteOne.find((item) => item.name === 'no-one-batch')?.pass).toBe(false);
  });

  it('states that the suite does not measure the CoreS3', () => {
    const markdown = buildReport({
      rows: [],
      spentUsd: 0,
      budgetUsd: 4,
      catalog: [{ id: 'immediate-question', title: 'Ask at ready' }],
      filter: [],
    });
    expect(markdown).toContain(MEASUREMENT_NOTE);
    expect(markdown).toContain('do NOT measure the CoreS3 microphone, speaker, acoustic echo, or room noise');
  });
});
