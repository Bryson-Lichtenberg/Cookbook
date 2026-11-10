export type ToolErrorCode =
  | 'no_matches'
  | 'ambiguous'
  | 'mealie_unavailable'
  | 'stale_index'
  | 'meal_plan_unavailable'
  | 'invalid'
  | 'unauthorized'
  | 'not_confirmed'
  | 'proposal_not_found'
  | 'stale_proposal'
  | 'timeout'
  | 'disconnected';

export type ToolResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; error: ToolErrorCode; message: string };

export type ChefToolDefinition = {
  type: 'function';
  name: string;
  description: string;
  parameters: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties: false;
  };
};

export function toolOk(data: Record<string, unknown>): ToolResult {
  return { ok: true, data };
}

export function toolErr(error: ToolErrorCode, message: string): ToolResult {
  return { ok: false, error, message };
}
