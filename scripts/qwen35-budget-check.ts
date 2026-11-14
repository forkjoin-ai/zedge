import { resolveGenerationBudget } from '../../gnosis/distributed-inference-host/src/bin/openai-server.ts';

export function main() {
  return JSON.stringify({
    outOfBudget: resolveGenerationBudget({ max_tokens: 512, think_budget: 128 }),
    inBudget: resolveGenerationBudget({
      max_tokens: 512,
      thinking_budget_mode: 'in-budget',
      think_budget: 128,
    }),
    disabled: resolveGenerationBudget({
      max_tokens: 512,
      disable_thinking: true,
      think_budget: 128,
    }),
  });
}
