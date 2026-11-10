import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { defaultProductionStateDir, loadCatalog, openBox } from '../../chef-evals/sandbox.ts';
import { SCRIPTED_SCENARIOS } from '../../chef-evals/scripted.ts';

const RECIPE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';

describe('chef eval sandbox', () => {
  it('writes only inside a temporary meal plan and leaves production files alone', async () => {
    const production = await mkdtemp(path.join(os.tmpdir(), 'chef-prod-'));
    try {
      await writeFile(path.join(production, 'meal-plan.json'), 'KEEP');
      await writeFile(
        path.join(production, 'recipe-cache.json'),
        JSON.stringify({
          version: 1,
          fetchedAt: '2026-11-09T00:00:00.000Z',
          recipes: [
            {
              id: RECIPE,
              slug: 'sample-stew',
              name: 'Sample Stew',
              updatedAt: '2026-01-01T00:00:00.000Z',
              tags: [],
              tools: [{ name: 'Slow Cooker' }],
              recipeIngredient: [{ note: 'beef' }],
              recipeInstructions: [{ text: 'Cook it.' }],
              notes: [],
            },
          ],
        }),
      );
      const catalog = await loadCatalog(production);
      try {
        const box = await openBox(catalog);
        try {
          const session = box.runtime.openSession();
          const proposed = await box.runtime.execute(session, 'proposeMealPlanChanges', { add: [{ recipeId: RECIPE }] });
          expect(proposed.ok).toBe(true);
          if (!proposed.ok) return;
          box.runtime.noteAssistantReply(session, { status: 'completed', spoke: true, calledTools: false });
          box.runtime.noteUserTurn(session, 'yes');
          const applied = await box.runtime.execute(session, 'applyMealPlanChanges', {
            proposalId: proposed.data.proposalId,
            confirmed: true,
          });
          expect(applied.ok).toBe(true);
          expect(await readFile(path.join(production, 'meal-plan.json'), 'utf8')).toBe('KEEP');
          const sandboxPlan = await readFile(path.join(box.dir, 'meal-plan.json'), 'utf8');
          expect(sandboxPlan).toContain(RECIPE);
          expect(box.groceryCreates()).toBe(0);
          await catalog.assertUntouched();
        } finally {
          await box.close();
        }
      } finally {
        await catalog.close();
      }
    } finally {
      await rm(production, { recursive: true, force: true });
    }
  });

  it('refuses a production directory that is not outside the temp root', async () => {
    const production = await mkdtemp(path.join(os.tmpdir(), 'chef-prod-guard-'));
    try {
      await expect(loadCatalog(path.join(production, 'missing'))).rejects.toThrow();
    } finally {
      await rm(production, { recursive: true, force: true });
    }
  });
});

describe('chef scripted scenarios', () => {
  it('passes the local failure cases against the household cookbook', async () => {
    if (!existsSync(path.join(defaultProductionStateDir(), 'recipe-cache.json'))) return;
    const catalog = await loadCatalog();
    try {
      for (const scenario of SCRIPTED_SCENARIOS) {
        const box = await openBox(catalog);
        try {
          const result = await scenario.run(box, catalog);
          const failed = result.checks.filter((item) => !item.pass).map((item) => `${item.name}: ${item.detail}`);
          expect(failed, scenario.id).toEqual([]);
          await catalog.assertUntouched();
        } finally {
          catalog.setDown(false);
          await box.close();
        }
      }
    } finally {
      await catalog.close();
    }
  });
});
