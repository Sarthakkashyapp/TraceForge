/**
 * Lets the Gemini agent investigate a new local shop. This makes real Gemini calls.
 * Use --bug-off for a shop without the planted bug.
 * It asks in the terminal before it tests anything. Only "y" approves the plan.
 */
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import type { AgentEvent } from '../src/agent/agent.js';
import { startInvestigation } from '../src/agent/investigate-sandbox.js';
import { loadConfig } from '../src/config.js';
import { operationIdSchema } from '../src/contracts/shop-api.js';
import { REFUND_WITHIN_PAYMENT } from '../src/engine/invariants.js';
import { createGeminiModel } from '../src/llm/gemini.js';
import type { RateLimitInfo } from '../src/llm/rate-limit.js';
import { startSandbox } from '../src/mock-api/sandbox.js';
import { describeLimits, type ApprovalRequest } from '../src/policy/approval-gate.js';

const { values } = parseArgs({ options: { 'bug-off': { type: 'boolean', default: false } } });
const { GEMINI_API_KEY: apiKey, GEMINI_MODEL: model } = loadConfig();
if (!apiKey) {
  console.error('GEMINI_API_KEY is not set, so the agent cannot run.');
  process.exit(1);
}

const describeLimit = ({ limit, providerCode, providerMessage, retryAfterMs }: RateLimitInfo) =>
  `limit: ${limit}, Google code: ${providerCode}, wait asked: ${retryAfterMs} ms, message: ${providerMessage}`;

function show(event: AgentEvent): void {
  switch (event.type) {
    case 'decision':
      return console.log(`Decision ${event.number} (${event.totalTokens} tokens so far)`);
    case 'retry':
      console.log(`  ${event.errorCode}, trying again in ${event.waitMs} ms`);
      return event.rateLimit ? console.log(`    ${describeLimit(event.rateLimit)}`) : undefined;
    case 'tool': {
      const fields = event.invalidFields ? ` (${event.invalidFields.join(', ')})` : '';
      return console.log(`  ${event.name} ${event.operationId ?? ''} -> ${event.result}${fields}`);
    }
    case 'stopped':
      return console.log(`Stopped: ${event.reason}${event.errorCode ? ` (${event.errorCode})` : ''}`);
    case 'plan_invalid':
      return console.log(`Plan ${event.attempt} is not valid: ${event.problems.join(' ')}`);
    case 'approval_requested':
      return void askUser(event.request);
    case 'approval_decided':
      return console.log(`Plan: ${event.status}`);
    case 'fallback_proof':
      return console.log(`Code is proving ${event.ruleId}, because the agent did not`);
  }
}

/** Shows the plan and passes on the answer. The backend's gate decides whether it counts. */
async function askUser({ runId, approvalId, fingerprint, plan, scope, expiresAt }: ApprovalRequest) {
  console.log(`\nPlan written by Gemini: ${plan.objective}`);
  plan.steps.forEach(({ operationId, actor, purpose }, index) =>
    console.log(`  ${index + 1}. ${operationId} as ${actor}: ${purpose}`),
  );
  console.log('What approval allows, written by the backend:');
  for (const { id, description } of scope.rules) console.log(`  Rule ${id}: ${description}`);
  for (const { operationId, method, path, changesState, maxRequests } of scope.operations) {
    console.log(`  ${method} ${path} (${operationId}), at most ${maxRequests} times while testing${changesState ? ', CHANGES DATA' : ''}`);
  }
  console.log(`  Users: ${scope.actors.join(', ')}.`);
  for (const line of describeLimits(scope)) console.log(`  ${line}`);
  console.log(`  Gemini may change the order, values and number of requests within these limits.`);
  console.log(`Fingerprint: ${fingerprint}. Expires: ${expiresAt}`);

  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const closed = new AbortController();
  // Without an answer, such as at the end of the input, the plan is rejected.
  terminal.once('close', () => closed.abort());
  void run.result.catch(() => {}).finally(() => closed.abort());
  const answer = await terminal
    .question('Approve this plan? (y/N) ', { signal: closed.signal })
    .catch(() => '');
  terminal.close();
  const decision = answer.trim().toLowerCase() === 'y' ? 'approve' : 'reject';
  run.decide({ runId, approvalId, fingerprint, decision });
}

console.log(`Model: ${model}. Planted bug: ${values['bug-off'] ? 'off' : 'on'} (hidden from the agent)`);
const run = startInvestigation({
  startSandbox: () => startSandbox({ duplicateRefund: !values['bug-off'] }),
  available: { operationIds: operationIdSchema.options, actors: ['userA'] },
  rules: [REFUND_WITHIN_PAYMENT],
  askModel: createGeminiModel({ apiKey, model }),
  onEvent: show,
});
const result = await run.result;

const { report } = result;
console.log(`\nOutcome: ${report.outcome}. ${report.summary}`);
if (result.rateLimit) console.log(`Gemini ${describeLimit(result.rateLimit)}`);
for (const { ruleId, status, reason } of report.rules) {
  console.log(`Rule ${ruleId}: ${status}${reason ? `. ${reason}` : ''}`);
}
for (const proof of result.proofs) {
  const reason = proof.incompleteReason ? `, ${proof.incompleteReason}` : '';
  const { reproduced, required } = proof.verification;
  console.log(`Proof: ${proof.status}, ${reproduced}/${required} final replays (${proof.minimization}${reason})`);
  for (const step of proof.steps) console.log(`  step ${step.step}: ${step.operationId}`);
  for (const { step, reason: why } of proof.excludedSteps) console.log(`  step ${step} left out: ${why}`);
}
const { refunds, findings, limitations } = report;
for (const { step, requestedAmount, remainingBefore, outcome, response, excess } of refunds) {
  const answer = response?.status ?? 'no answer';
  console.log(`Refund step ${step}: ${requestedAmount} of ${remainingBefore} left -> ${outcome} (${answer}), excess: ${excess}`);
}
for (const { level, text } of findings) console.log(`Finding (${level}): ${text}`);
for (const limitation of limitations) console.log(`Limitation: ${limitation}`);
if (result.closingText) console.log(`Agent's closing note (not evidence): ${result.closingText}`);
const { decisions, totalTokens, toolCalls, durationMs } = result.usage;
console.log(`Used ${decisions} decisions, ${totalTokens} tokens, ${toolCalls} tool calls, ${durationMs} ms`);
if (result.stopReason === 'model_error' || result.stopReason === 'tool_error') process.exitCode = 1;
