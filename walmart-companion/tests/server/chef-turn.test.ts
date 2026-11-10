import { answerFunctionCalls, type FunctionCall } from '../../server/chef/turn.ts';
import { toolOk, type ToolResult } from '../../server/chef/types.ts';

describe('tool batch hook', () => {
  it('runs after every output is sent and before the continuation is decided', async () => {
    const order: string[] = [];
    await answerFunctionCalls({
      calls: [call('a', 'searchRecipes'), call('b', 'getRecipeDetails')],
      seen: new Set(),
      execute: async (name) => {
        order.push(`execute:${name}`);
        return toolOk({});
      },
      send: (payload) => order.push(`send:${(payload as { type: string }).type}`),
      closed: () => false,
      followUp: { type: 'response.create' },
      log: () => undefined,
      onBatchDone: () => order.push('batch'),
      decideFollowUp: async () => {
        order.push('decide');
        return true;
      },
    });
    expect(order).toEqual([
      'execute:searchRecipes',
      'send:conversation.item.create',
      'execute:getRecipeDetails',
      'send:conversation.item.create',
      'batch',
      'decide',
      'send:response.create',
    ]);
  });

  it('is skipped when the call closes mid-batch or nothing new ran', async () => {
    let batches = 0;
    let open = true;
    const base = {
      seen: new Set<string>(),
      execute: async (): Promise<ToolResult> => {
        open = false;
        return toolOk({});
      },
      send: () => undefined,
      closed: () => !open,
      followUp: { type: 'response.create' },
      log: () => undefined,
      onBatchDone: () => {
        batches += 1;
      },
    };
    await answerFunctionCalls({ ...base, calls: [call('x', 'getRecipeDetails')] });
    open = true;
    await answerFunctionCalls({ ...base, calls: [call('x', 'getRecipeDetails')] });
    expect(batches).toBe(0);
  });
});

function call(callId: string, name: string): FunctionCall {
  return { callId, name, arguments: '{}' };
}
