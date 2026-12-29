import { operationIdSchema, mockUserSchema } from '../contracts/shop-api.js';
import { tools, type InvalidField, type ToolName } from './tools.js';

/**
 * What each input field must look like. Fixed text only, so an explanation can never repeat
 * a rejected value, or a name that the model invented.
 */
const EXPECTED: Record<string, string> = {
  operationId: `One of: ${operationIdSchema.options.join(', ')}.`,
  actor: `One of: ${mockUserSchema.options.join(', ')}.`,
  pathParams: 'An object with text values, such as {"id": "$order.id"}. Leave it out if the path has no parameter.',
  body: 'An object whose values are text, numbers, true, false or null, not objects or lists. Leave it out if the operation has no body.',
  capture:
    'An object from a new name to a response field, such as {"$order.id": "response.id"}. ' +
    'Names start with "$" and a letter, then use only letters, digits and dots. Fields start with "response.". Leave it out if nothing is saved.',
  ruleId: 'The text ID of a rule, from get_workflow_state.',
};

/** Explains why a tool refused its input, using only field names from our own schema. */
export function explainInvalidInput(name: ToolName, args: Record<string, unknown>): InvalidField[] {
  const { inputSchema } = tools[name];
  const result = inputSchema.safeParse(args);
  if (result.success) return [];

  const known = Object.keys(inputSchema.shape);
  const fields = new Map<string, InvalidField>();
  for (const issue of result.error.issues) {
    const field = String(issue.path[0] ?? '');
    if (known.includes(field)) {
      const problem = args[field] === undefined ? 'missing' : 'invalid';
      fields.set(field, { field, problem, expected: EXPECTED[field] ?? 'See the tool description.' });
    } else {
      const expected = known.length > 0 ? `Only these fields: ${known.join(', ')}.` : 'No fields.';
      fields.set('(other)', { field: '(other)', problem: 'not_allowed', expected });
    }
  }
  return [...fields.values()];
}
