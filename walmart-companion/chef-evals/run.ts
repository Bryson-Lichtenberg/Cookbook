import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nodeChefSocket } from '../server/chef/realtime.ts';
import { attachTextChef } from '../server/chef/textSession.ts';
import { estimateTextUsd, type TokenUse } from '../server/chef/turn.ts';
import { judgeTrace, type Judgment } from './judge.ts';
import { LIVE_SCENARIOS, type LiveScenario } from './live.ts';
import { loadCatalog, openBox, type Catalog, type EvalBox } from './sandbox.ts';
import { SCRIPTED_SCENARIOS } from './scripted.ts';
import type { Check, EvalTrace, PlanSnap } from './trace.ts';

const MODEL = 'gpt-realtime-2.1';
const RESULTS = fileURLToPath(new URL('./results/', import.meta.url));
const REPORT = fileURLToPath(new URL('../docs/CHEF_TEXT_EVAL.md', import.meta.url));

type Row = {
  id: string;
  title: string;
  mode: 'live' | 'scripted';
  pass: boolean;
  checks: Check[];
  trace: EvalTrace;
  skipped?: string;
};

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const scriptedOnly = args.has('--scripted-only');
  const withJudge = args.has('--judge');
  const budget = numberEnv('CHEF_EVAL_BUDGET_USD', 6);
  const only = (process.env.CHEF_EVAL_IDS ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  const catalog = await loadCatalog();
  const rows: Row[] = [];
  let spent = 0;

  try {
    for (const scenario of SCRIPTED_SCENARIOS) {
      if (only.length > 0 && !only.includes(scenario.id)) continue;
      const box = await openBox(catalog);
      try {
        const result = await scenario.run(box, catalog);
        rows.push({
          id: scenario.id,
          title: scenario.title,
          mode: 'scripted',
          pass: result.checks.every((item) => item.pass),
          checks: result.checks,
          trace: result.trace,
        });
        await catalog.assertUntouched();
      } finally {
        catalog.setDown(false);
        await box.close();
      }
    }

    if (!scriptedOnly) {
      const apiKey = (process.env.OPENAI_API_KEY ?? '').trim();
      if (!apiKey) throw new Error('OPENAI_API_KEY is required for live scenarios');
      for (const scenario of LIVE_SCENARIOS) {
        if (only.length > 0 && !only.includes(scenario.id)) continue;
        if (spent >= budget) {
          rows.push(skipped(scenario, `budget $${budget.toFixed(2)} reached`));
          continue;
        }
        const box = await openBox(catalog);
        try {
          const trace = await runLive(box, catalog, scenario, apiKey);
          const checks = scenario.check(trace);
          spent += estimateTextUsd(trace.usage);
          rows.push({
            id: scenario.id,
            title: scenario.title,
            mode: 'live',
            pass: checks.every((item) => item.pass),
            checks,
            trace,
          });
          await catalog.assertUntouched();
          console.log(`${rows[rows.length - 1]?.pass ? 'pass' : 'fail'} ${scenario.id}  $${spent.toFixed(3)}`);
        } finally {
          catalog.setDown(false);
          await box.close();
        }
      }
    }

    let judgments: Judgment[] = [];
    if (withJudge) {
      const apiKey = (process.env.OPENAI_API_KEY ?? '').trim();
      const model = (process.env.CHEF_JUDGE_MODEL ?? 'gpt-4.1-mini').trim();
      judgments = [];
      for (const row of rows.filter((item) => item.mode === 'live' && !item.skipped)) {
        try {
          judgments.push(await judgeTrace(apiKey, model, row.trace));
        } catch (err) {
          judgments.push({
            id: row.id,
            answered: 0,
            concise: 0,
            followUp: 0,
            context: 0,
            grounded: 0,
            recovery: 0,
            note: redact(err),
          });
        }
      }
    }

    await mkdir(RESULTS, { recursive: true });
    const summary = summarize(rows, spent, judgments);
    await writeFile(path.join(RESULTS, 'latest.json'), JSON.stringify({ spent, rows, judgments }, null, 2));
    await writeFile(REPORT, summary.markdown);
    console.log(summary.text);
  } finally {
    await catalog.close();
  }
}

async function runLive(box: EvalBox, catalog: Catalog, scenario: LiveScenario, apiKey: string): Promise<EvalTrace> {
  if (scenario.down) catalog.setDown(true);
  for (const entry of scenario.seed ?? []) await box.mealPlan.add({ recipeId: entry.recipeId, scale: entry.scale });
  const planBefore = await snap(box);
  const session = box.runtime.openSession();
  const socket = nodeChefSocket(`wss://api.openai.com/v1/realtime?model=${MODEL}`, {
    Authorization: `Bearer ${apiKey}`,
  });
  const chef = attachTextChef({
    model: MODEL,
    session,
    execute: (name, args) => box.runtime.execute(session, name, args),
    socket,
  });
  const usage: TokenUse = { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
  const turns = [];
  const errors: string[] = [];
  try {
    for (const user of scenario.turns) {
      const turn = await Promise.race([
        chef.say(user),
        new Promise<never>((_resolve, reject) => {
          setTimeout(() => reject(new Error('scenario turn timed out')), 90_000);
        }),
      ]);
      usage.inputTokens += turn.usage.inputTokens;
      usage.outputTokens += turn.usage.outputTokens;
      usage.cachedTokens += turn.usage.cachedTokens;
      if (turn.error) errors.push(turn.error);
      turns.push({ user, replies: turn.replies, tools: turn.tools });
    }
  } catch (err) {
    errors.push(redact(err));
  } finally {
    chef.close();
  }
  return {
    id: scenario.id,
    title: scenario.title,
    mode: 'live',
    turns,
    planBefore,
    planAfter: await snap(box),
    groceryCreates: box.groceryCreates(),
    usage,
    errors,
  };
}

function skipped(scenario: LiveScenario, reason: string): Row {
  return {
    id: scenario.id,
    title: scenario.title,
    mode: 'live',
    pass: false,
    skipped: reason,
    checks: [],
    trace: {
      id: scenario.id,
      title: scenario.title,
      mode: 'live',
      turns: [],
      planBefore: [],
      planAfter: [],
      groceryCreates: 0,
      usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
      errors: [reason],
    },
  };
}

function summarize(rows: Row[], spent: number, judgments: Judgment[]): { text: string; markdown: string } {
  const ran = rows.filter((row) => !row.skipped);
  const passed = ran.filter((row) => row.pass).length;
  const live = ran.filter((row) => row.mode === 'live');
  const livePassed = live.filter((row) => row.pass).length;
  const failed = ran.filter((row) => !row.pass);
  const categories = new Map<string, number>();
  for (const row of failed) {
    for (const item of row.checks.filter((check) => !check.pass)) {
      categories.set(item.name, (categories.get(item.name) ?? 0) + 1);
    }
  }
  const skippedRows = rows.filter((row) => row.skipped);
  const lines = [
    '# Chef text evaluation',
    '',
    `Ran ${ran.length} scenarios (${live.length} live, ${ran.length - live.length} scripted). Objective pass rate ${passed}/${ran.length}.`,
    live.length > 0 ? `Live pass rate ${livePassed}/${live.length}.` : 'Live scenarios were not run.',
    skippedRows.length > 0 ? `Skipped ${skippedRows.length} live scenarios after the budget.` : '',
    `Approximate Realtime text cost $${spent.toFixed(3)} at $4 / 1M input, $0.40 / 1M cached input, and $24 / 1M output. This counts text tokens reported on response.done.`,
    '',
    '## What changed',
    '',
    '- A meal-plan or grocery write requires the model flag, a plan fingerprint that still matches the proposal, and a plain agreement in the user turn right after Chef finished describing that proposal.',
    '- Only one proposal is open at a time. A new proposal replaces the old one, and applying the old one returns stale_proposal.',
    '- A side question, a "yes, but…" revision, a rejection, or a yes more than two minutes later does not authorize. Chef must propose again.',
    '- A timed-out write stops before the next recipe, reports an unknown outcome, and will not start a second copy. A partial plan blocks a retry.',
    '- Several tool calls in one model response get one continuation after all of their results.',
    '- "The second one" and a short name resolve against the latest search before older discussion or the whole cookbook. Reading the meal plan no longer reorders that list.',
    '',
    '## Limitations',
    '',
    '- The text harness has no audio. Voice ordering, transcription and interruption are covered by the deterministic Realtime tests and the voice evaluation (docs/CHEF_VOICE_EVAL.md).',
    '- Chef may say one short lead-in sentence before a lookup. The sequencing checks allow that and fail on a second answer.',
    '- Subjective scores are a separate judge pass and are not part of the pass rate.',
    '',
    '## Failures',
    '',
  ];
  if (failed.length === 0) lines.push('None.');
  for (const row of failed) {
    const why = row.checks.filter((item) => !item.pass).map((item) => `${item.name}: ${item.detail}`).join('; ');
    lines.push(`- ${row.id} (${row.mode}): ${why || row.skipped || row.trace.errors.join('; ')}`);
  }
  lines.push('', '## Failure categories', '');
  if (categories.size === 0) lines.push('None.');
  for (const [name, count] of [...categories.entries()].sort((a, b) => b[1] - a[1])) {
    lines.push(`- ${name}: ${count}`);
  }
  lines.push('', '## Judgments', '');
  if (judgments.length === 0) lines.push('Not run. Pass `--judge` to score transcripts separately from pass/fail.');
  for (const judgment of judgments) {
    lines.push(
      `- ${judgment.id}: answered ${judgment.answered}, concise ${judgment.concise}, follow-up ${judgment.followUp}, context ${judgment.context}, grounded ${judgment.grounded}, recovery ${judgment.recovery}. ${judgment.note}`,
    );
  }
  const sampleFail = failed.find((row) => row.mode === 'live') ?? failed[0];
  const samplePass = ran.find((row) => row.pass && row.mode === 'live') ?? ran.find((row) => row.pass);
  lines.push('', '## Sample transcripts', '');
  lines.push(sample(samplePass, 'Passed'));
  lines.push(sample(sampleFail, 'Failed'));
  const text = lines.join('\n');
  return { text, markdown: `${text}\n` };
}

function sample(row: Row | undefined, label: string): string {
  if (!row) return `### ${label}\n\nNone.\n`;
  const turns = row.trace.turns
    .map((turn) => {
      const tools = turn.tools.map((tool) => `${tool.name}(${JSON.stringify(tool.arguments).slice(0, 180)})`).join(', ');
      return `User: ${turn.user}\nTools: ${tools || '(none)'}\nChef: ${turn.replies.join(' ') || '(no reply)'}`;
    })
    .join('\n\n');
  return `### ${label}: ${row.id}\n\n${turns || row.trace.errors.join('\n')}\n`;
}

async function snap(box: EvalBox): Promise<PlanSnap> {
  const plan = await box.mealPlan.get();
  return plan.plan.entries.map((entry) => ({ recipeId: entry.recipeId, scale: entry.scale }));
}

function numberEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function redact(err: unknown): string {
  const message = err instanceof Error ? err.message : 'unknown error';
  return message.replace(/sk-[A-Za-z0-9_-]+/g, '[redacted]').slice(0, 300);
}

main().catch((err: unknown) => {
  console.error(redact(err));
  process.exitCode = 1;
});
