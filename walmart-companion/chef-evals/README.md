# Chef text evaluations

Runs the production Chef instructions, tool list, and runtime against `gpt-realtime-2.1` without the CoreS3.

```bash
npm run chef:eval -- --scripted-only
npm run chef:eval
npm run chef:eval -- --judge
```

`OPENAI_API_KEY` is read from the environment or `.env`. The meal plan and grocery list for a run are temporary. The production files under `data/walmart-companion/` are hashed before and after.

`CHEF_EVAL_IDS` is a comma-separated list of scenario ids. `CHEF_EVAL_BUDGET_USD` defaults to 6. `CHEF_JUDGE_MODEL` defaults to `gpt-4.1-mini` and is only used with `--judge`.
