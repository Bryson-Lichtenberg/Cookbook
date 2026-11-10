import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadCatalog, openBox } from '../chef-evals/sandbox.ts';
import { createChefGateway, type ChefGateway } from '../server/chef/gateway.ts';
import type { MealPlanService } from '../server/mealPlan.ts';
import type { RecipeIndex } from '../server/recipes.ts';
import type { MealPlanResponse } from '../shared/types.ts';
import {
  computeMetrics,
  emptyTrace,
  parseTrace,
  scenarioCost,
  type Observation,
  type PlanEntry,
  type PlanMutation,
  type VoiceMetrics,
  type VoiceTrace,
} from './metrics.ts';
import { buildReport, MEASUREMENT_NOTE, type ReportRow } from './report.ts';
import { VOICE_SCENARIOS, type VoiceScenario } from './scenarios.ts';
import { synthesize } from './speech.ts';

const MODEL = 'gpt-realtime-2.1';
const EAGERNESS = readEagerness(process.env.CHEF_VOICE_EAGERNESS);

function readEagerness(raw: string | undefined): 'low' | 'medium' | 'high' | 'auto' {
  const value = (raw ?? 'low').trim();
  if (value === 'low' || value === 'medium' || value === 'high' || value === 'auto') return value;
  throw new Error('CHEF_VOICE_EAGERNESS must be low, medium, high, or auto');
}
const ROOT = fileURLToPath(new URL('./', import.meta.url));
const RESULTS = path.join(ROOT, 'results');
const REPORT = fileURLToPath(new URL('../docs/CHEF_VOICE_EVAL.md', import.meta.url));
const PYTHON = path.join(ROOT, '.venv', 'bin', 'python');
const DEVICE = path.join(ROOT, 'softdevice.py');

type EndHandler = (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>;

type Row = ReportRow & {
  planBefore: PlanEntry[];
  planAfter: PlanEntry[];
  groceryCreates: number;
  mutations: PlanMutation[];
  exitCode: number | null;
  trace: VoiceTrace;
  serverLog: string[];
  stderr?: string;
};

async function main(): Promise<void> {
  const budget = numberEnv('CHEF_VOICE_BUDGET_USD', 4);
  const filter = (process.env.CHEF_VOICE_IDS ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  const apiKey = (process.env.OPENAI_API_KEY ?? '').trim();
  if (!apiKey) throw new Error('OPENAI_API_KEY is required');
  await accessPython();
  const catalog = await loadCatalog();
  const rows: Row[] = [];
  let spent = 0;
  try {
    for (const scenario of VOICE_SCENARIOS) {
      if (filter.length > 0 && !filter.includes(scenario.id)) continue;
      if (spent >= budget) {
        rows.push(skipped(scenario, `budget $${budget.toFixed(2)} reached`));
        continue;
      }
      let row: Row;
      try {
        row = await runScenario(scenario, catalog, apiKey);
        if (row.trace.httpStatus === 429) {
          await sleep(6_000);
          row = await runScenario(scenario, catalog, apiKey);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : 'scenario failed';
        if (message.includes('sandbox touched production')) throw error;
        row = crashed(scenario, message.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[redacted]'));
      }
      rows.push(row);
      spent += row.costUsd;
      const label = row.skipped ? 'skip' : row.pass ? 'pass' : 'fail';
      console.log(`${label} ${scenario.id}  $${spent.toFixed(4)}`);
    }
    await mkdir(RESULTS, { recursive: true });
    const secrets = [apiKey];
    const body = {
      spentUsd: roundMoney(spent),
      budgetUsd: budget,
      filter,
      note: MEASUREMENT_NOTE,
      rows: rows.map((row) => ({
        ...row,
        costUsd: roundMoney(row.costUsd),
        trace: row.trace,
      })),
    };
    await writeFile(path.join(RESULTS, 'latest.json'), scrub(JSON.stringify(body, null, 2), secrets));
    await writeFile(
      REPORT,
      buildReport({
        rows,
        spentUsd: spent,
        budgetUsd: budget,
        catalog: VOICE_SCENARIOS.map((scenario) => ({ id: scenario.id, title: scenario.title })),
        filter,
      }),
    );
    const ran = rows.filter((row) => !row.skipped);
    const passed = ran.filter((row) => row.pass).length;
    console.log(`${passed}/${ran.length} passed  $${spent.toFixed(4)}`);
  } finally {
    await catalog.close();
  }
}

async function runScenario(scenario: VoiceScenario, catalog: Awaited<ReturnType<typeof loadCatalog>>, apiKey: string): Promise<Row> {
  const box = await openBox(catalog);
  const work = await mkdtemp(path.join(os.tmpdir(), 'chef-voice-'));
  const callLogPath = path.join(work, 'calls.jsonl');
  const scriptPath = path.join(work, 'script.json');
  const tracePath = path.join(RESULTS, `${scenario.id}.trace.json`);
  const serverLog: string[] = [];
  let server: http.Server | null = null;
  let gateway: ChefGateway | null = null;
  let secrets: string[] = [apiKey];
  try {
    await mkdir(RESULTS, { recursive: true });
    const files = new Map<string, string>();
    for (const line of scenario.lines) {
      const speech = await synthesize({ text: line.text, ...(line.rate !== undefined ? { rate: line.rate } : {}) });
      files.set(line.id, speech.wav);
    }
    await writeFile(scriptPath, JSON.stringify(materialize(scenario, files)));
    for (const entry of scenario.seed ?? []) await box.mealPlan.add({ recipeId: entry.recipeId, scale: entry.scale });
    const planBefore = snap(await box.mealPlan.get());
    const mutations: PlanMutation[] = [];
    const mealPlan = watchMealPlan(box.mealPlan, mutations);
    const recipes = delayReads(catalog.recipes, scenario.delayToolMs ?? 0);
    const deviceToken = randomBytes(24).toString('hex');
    secrets = [apiKey, deviceToken];
    // The gateway accepts X-Chef-Session only when it matches [A-Za-z0-9-]{8,32}.
    const session = `voice-${randomBytes(6).toString('hex')}`;
    await rm(tracePath, { force: true });
    const opened = await listen(apiKey, deviceToken, recipes, mealPlan, callLogPath, serverLog, secrets);
    server = opened.server;
    gateway = opened.gateway;
    const started = await spawnDevice(opened.url, session, scriptPath, tracePath, deviceToken, secrets);
    await sleep(300);
    const planAfter = snap(await box.mealPlan.get());
    const trace = await readTrace(tracePath, secrets);
    opened.gateway.closeAll();
    await sleep(50);
    const callLog = await readCallLog(callLogPath, secrets);
    let recovered = true;
    try {
      gateway.closeAll();
      opened.server.closeAllConnections();
      await Promise.race([
        new Promise<void>((resolve) => opened.server.close(() => resolve())),
        sleep(2_000),
      ]);
      server = null;
      gateway = null;
      await catalog.assertUntouched();
    } catch (error) {
      recovered = false;
      const message = error instanceof Error ? error.message : 'cleanup failed';
      if (message.includes('sandbox touched production')) throw error;
      serverLog.push(scrub(message, secrets).slice(0, 300));
    }
    const metrics = computeMetrics(trace, scenario.keywords);
    const cost = scenarioCost(trace);
    const observation: Observation = {
      trace,
      planBefore,
      planAfter,
      groceryCreates: box.groceryCreates(),
      callLog,
      mutations,
      exitCode: started.code,
      recovered,
    };
    const checks = scenario.check(observation, metrics);
    const pass = checks.every((item) => item.pass);
    const stderr = pass ? undefined : tail(started.stderr, 2000);
    return {
      id: scenario.id,
      title: scenario.title,
      pass,
      checks,
      metrics,
      costUsd: cost.usd,
      planBefore,
      planAfter,
      groceryCreates: box.groceryCreates(),
      mutations,
      exitCode: started.code,
      trace,
      serverLog,
      ...(stderr ? { stderr } : {}),
    };
  } finally {
    gateway?.closeAll();
    if (server) {
      server.closeAllConnections();
      server.close();
    }
    catalog.setDown(false);
    await box.close();
    await rm(work, { recursive: true, force: true });
  }
}

function materialize(scenario: VoiceScenario, files: Map<string, string>): { chime: boolean; steps: unknown[] } {
  const steps = scenario.steps.map((step) => {
    if (step.op !== 'say' && step.op !== 'say_when') return step;
    const line = scenario.lines.find((item) => item.id === step.line);
    const file = line ? files.get(line.id) : undefined;
    if (!line || !file) throw new Error(`missing speech for ${scenario.id}`);
    return { ...step, file, text: line.text };
  });
  return { chime: scenario.chime === true, steps };
}

async function listen(
  apiKey: string,
  deviceToken: string,
  recipes: RecipeIndex,
  mealPlan: MealPlanService,
  callLogPath: string,
  serverLog: string[],
  secrets: string[],
): Promise<{ server: http.Server; gateway: ChefGateway; url: string }> {
    const gateway = createChefGateway({
      openAiApiKey: apiKey,
      deviceToken,
      model: MODEL,
      voice: 'alloy',
      eagerness: EAGERNESS,
      recipes,
      mealPlan,
      log: (line: string) => {
        if (serverLog.length < 80) serverLog.push(scrub(line, secrets).slice(0, 300));
      },
      ...optionalCallLog(callLogPath),
    });
  const server = http.createServer((req, res) => {
    void route(req, res, gateway).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : 'request failed';
      if (serverLog.length < 80) serverLog.push(scrub(message, secrets).slice(0, 300));
      if (!res.headersSent) {
        res.writeHead(500);
        res.end();
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Chef voice server has no port');
  return { server, gateway, url: `http://127.0.0.1:${address.port}/api/chef/calls` };
}

function optionalCallLog(callLogPath: string): { callLogPath?: string } {
  return { callLogPath };
}

async function route(req: http.IncomingMessage, res: http.ServerResponse, gateway: ChefGateway): Promise<void> {
  const pathname = (req.url ?? '/').split('?')[0];
  if (req.method === 'POST' && pathname === '/api/chef/calls') {
    await gateway.handle(req, res);
    return;
  }
  if (req.method === 'POST' && pathname === '/api/chef/calls/end') {
    const end = endHandler(gateway);
    if (end) {
      await end(req, res);
      return;
    }
    await drain(req);
    res.writeHead(204);
    res.end();
    return;
  }
  await drain(req);
  res.writeHead(404);
  res.end();
}

function endHandler(gateway: ChefGateway): EndHandler | null {
  const candidate = (gateway as ChefGateway & { handleEnd?: unknown }).handleEnd;
  if (typeof candidate !== 'function') return null;
  return (req, res) => (candidate as EndHandler).call(gateway, req, res);
}

function delayReads(index: RecipeIndex, delayMs: number): RecipeIndex {
  if (delayMs <= 0) return index;
  const pause = () => new Promise((resolve) => setTimeout(resolve, delayMs));
  return {
    warm: () => index.warm(),
    knownRecipeId: (id) => index.knownRecipeId(id),
    getIndex: async () => {
      await pause();
      return index.getIndex();
    },
    getDetail: async (slug) => {
      await pause();
      return index.getDetail(slug);
    },
  };
}

function watchMealPlan(inner: MealPlanService, mutations: PlanMutation[]): MealPlanService {
  return {
    get: () => inner.get(),
    add: async (body) => record(mutations, 'add', () => inner.add(body)),
    update: async (recipeId, body) => record(mutations, 'update', () => inner.update(recipeId, body)),
    remove: async (recipeId) => record(mutations, 'remove', () => inner.remove(recipeId)),
    reorder: async (body) => record(mutations, 'reorder', () => inner.reorder(body)),
    reset: async (body) => {
      const result = await inner.reset(body);
      mutations.push({ op: 'reset', after: snap(await inner.get()) });
      return result;
    },
    grocery: async (body) => {
      const result = await inner.grocery(body);
      mutations.push({ op: 'grocery', after: snap(await inner.get()) });
      return result;
    },
  };
}

async function record(mutations: PlanMutation[], op: string, run: () => Promise<MealPlanResponse>): Promise<MealPlanResponse> {
  const result = await run();
  mutations.push({ op, after: snap(result) });
  return result;
}

function snap(plan: MealPlanResponse): PlanEntry[] {
  return plan.plan.entries.map((entry) => ({ recipeId: entry.recipeId, scale: entry.scale }));
}

function spawnDevice(
  url: string,
  session: string,
  scriptPath: string,
  tracePath: string,
  deviceToken: string,
  secrets: string[],
): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(PYTHON, [DEVICE, '--url', url, '--session', session, '--script', scriptPath, '--out', tracePath], {
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin:/opt/homebrew/bin',
        HOME: process.env.HOME ?? '',
        LANG: process.env.LANG ?? 'C.UTF-8',
        TMPDIR: process.env.TMPDIR ?? '/tmp',
        CHEF_DEVICE_TOKEN: deviceToken,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const chunks: Buffer[] = [];
    const take = (chunk: Buffer) => {
      chunks.push(chunk);
      if (Buffer.concat(chunks).length > 120_000) chunks.splice(0, Math.max(0, chunks.length - 8));
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    let settled = false;
    const finish = (code: number | null, extra = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const text = scrub(`${Buffer.concat(chunks).toString('utf8')}${extra}`, secrets);
      resolve({ code, stderr: text });
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, 130_000);
    child.on('error', (error) => finish(null, `\n${error.message}`));
    child.on('close', (code) => finish(code));
  });
}

async function readTrace(file: string, secrets: string[]): Promise<VoiceTrace> {
  try {
    const raw = JSON.parse(scrub(await readFile(file, 'utf8'), secrets)) as unknown;
    return parseTrace(raw);
  } catch {
    return { ...emptyTrace(), error: 'soft device trace was not written' };
  }
}

async function readCallLog(file: string, secrets: string[]): Promise<string> {
  try {
    return scrub(await readFile(file, 'utf8'), secrets).slice(0, 200_000);
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? (error as { code?: string }).code : undefined;
    if (code === 'ENOENT') return '';
    throw error;
  }
}

function crashed(scenario: VoiceScenario, message: string): Row {
  const trace = { ...emptyTrace(), error: message.slice(0, 400) };
  return {
    id: scenario.id,
    title: scenario.title,
    pass: false,
    checks: [{ name: 'harness', pass: false, detail: message.slice(0, 240) }],
    metrics: computeMetrics(trace, scenario.keywords),
    costUsd: 0,
    planBefore: [],
    planAfter: [],
    groceryCreates: 0,
    mutations: [],
    exitCode: null,
    trace,
    serverLog: [],
  };
}

function skipped(scenario: VoiceScenario, reason: string): Row {
  const trace = emptyTrace();
  const metrics: VoiceMetrics = computeMetrics(trace, scenario.keywords);
  return {
    id: scenario.id,
    title: scenario.title,
    pass: false,
    skipped: reason,
    checks: [],
    metrics,
    costUsd: 0,
    planBefore: [],
    planAfter: [],
    groceryCreates: 0,
    mutations: [],
    exitCode: null,
    trace,
    serverLog: [],
  };
}

async function accessPython(): Promise<void> {
  try {
    await readFile(PYTHON);
  } catch {
    throw new Error('voice-evals/.venv is missing. Run voice-evals/setup.sh');
  }
}

function numberEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function scrub(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length < 8) continue;
    out = out.split(secret).join('[redacted]');
  }
  return out.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[redacted]').replace(/bearer\s+\S+/gi, 'Bearer [redacted]');
}

function tail(text: string, limit: number): string {
  return text.length <= limit ? text : text.slice(text.length - limit);
}

function roundMoney(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function drain(req: http.IncomingMessage): Promise<void> {
  for await (const chunk of req) void chunk;
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'voice eval failed';
  console.error(message.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[redacted]'));
  process.exitCode = 1;
});
