import { ExecutionError } from './execution-error.js';
import { BINDING_NAME } from './workflow.js';

/** Real values for placeholders in one execution, such as "$order.id" -> "ord_a81". */
export type Bindings = Map<string, unknown>;

/** Replaces placeholders anywhere inside a value, including nested objects. */
export function resolveBindings(value: unknown, bindings: Bindings): unknown {
  if (typeof value === 'string' && BINDING_NAME.test(value)) {
    if (!bindings.has(value)) {
      throw new ExecutionError('UNKNOWN_BINDING', `No earlier step provided ${value}.`);
    }
    return bindings.get(value);
  }
  if (Array.isArray(value)) return value.map((item) => resolveBindings(item, bindings));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, resolveBindings(item, bindings)]),
    );
  }
  return value;
}

/** Saves response values that later steps need. */
export function captureBindings(
  capture: Record<string, string>,
  response: unknown,
  bindings: Bindings,
): void {
  for (const [name, source] of Object.entries(capture)) {
    let value = response;
    for (const key of source.split('.').slice(1)) {
      value =
        value !== null && typeof value === 'object' && Object.hasOwn(value, key)
          ? (value as Record<string, unknown>)[key]
          : undefined;
    }
    if (value === undefined) {
      throw new ExecutionError('CAPTURE_FAILED', `${source} is missing, so ${name} has no value.`);
    }
    bindings.set(name, value);
  }
}
