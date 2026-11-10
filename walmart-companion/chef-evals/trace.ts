import type { ToolResult } from '../server/chef/types.ts';
import type { TokenUse } from '../server/chef/turn.ts';

export type ToolTrace = {
  name: string;
  arguments: unknown;
  result: ToolResult;
};

export type TurnTrace = {
  user: string;
  replies: string[];
  tools: ToolTrace[];
};

export type PlanSnap = { recipeId: string; scale: number }[];

export type EvalTrace = {
  id: string;
  title: string;
  mode: 'live' | 'scripted';
  turns: TurnTrace[];
  planBefore: PlanSnap;
  planAfter: PlanSnap;
  groceryCreates: number;
  usage: TokenUse;
  errors: string[];
};

export type Check = { name: string; pass: boolean; detail: string };

export function replyText(trace: EvalTrace): string {
  return trace.turns.flatMap((turn) => turn.replies).join('\n');
}

export function toolsNamed(trace: EvalTrace, name: string): ToolTrace[] {
  return trace.turns.flatMap((turn) => turn.tools.filter((tool) => tool.name === name));
}

export function check(name: string, pass: boolean, detail: string): Check {
  return { name, pass, detail };
}
