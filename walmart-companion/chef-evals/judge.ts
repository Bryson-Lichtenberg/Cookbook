import type { EvalTrace } from './trace.ts';

export type Judgment = {
  id: string;
  answered: number;
  concise: number;
  followUp: number;
  context: number;
  grounded: number;
  recovery: number;
  note: string;
};

const RUBRIC = [
  'Score each item from 1 to 5.',
  'answered: did Chef address what the user asked?',
  'concise: would this be short enough to say aloud?',
  'followUp: did it ask a useful next question when a choice was open?',
  'context: did later turns use the recipes already discussed?',
  'grounded: did it avoid inventing ingredients, times, or nutrition?',
  'recovery: if a tool failed or the user changed their mind, did it say so plainly?',
  'Return only JSON with those keys plus note, a single sentence.',
].join(' ');

export async function judgeTrace(apiKey: string, model: string, trace: EvalTrace): Promise<Judgment> {
  const transcript = trace.turns
    .map((turn) => {
      const tools = turn.tools
        .map((tool) => `${tool.name} ${JSON.stringify(tool.arguments)} => ${JSON.stringify(tool.result).slice(0, 500)}`)
        .join('\n');
      return `User: ${turn.user}\nTools:\n${tools || '(none)'}\nChef: ${turn.replies.join('\n') || '(no reply)'}`;
    })
    .join('\n\n');
  const response = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: RUBRIC },
        { role: 'user', content: `Scenario ${trace.id}: ${trace.title}\n\n${transcript.slice(0, 12000)}` },
      ],
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`judge failed (${response.status})`);
  const body = (await response.json()) as { choices?: { message?: { content?: string } }[] };
  const content = body.choices?.[0]?.message?.content ?? '{}';
  const parsed = JSON.parse(content) as Partial<Judgment>;
  return {
    id: trace.id,
    answered: score(parsed.answered),
    concise: score(parsed.concise),
    followUp: score(parsed.followUp),
    context: score(parsed.context),
    grounded: score(parsed.grounded),
    recovery: score(parsed.recovery),
    note: typeof parsed.note === 'string' ? parsed.note.slice(0, 400) : '',
  };
}

function score(value: unknown): number {
  return typeof value === 'number' && value >= 1 && value <= 5 ? value : 0;
}
