import {
  apiErrorSchema,
  operations,
  type MockUser,
  type Operation,
  type OperationId,
} from '../contracts/shop-api.js';
import { captureBindings, resolveBindings, type Bindings } from './bindings.js';
import { ExecutionError } from './execution-error.js';
import type { ExecutionLimits, WorkflowStep } from './workflow.js';

/** What was actually sent and received. This is the evidence for a finding. */
export interface ExecutionRecord {
  step: number;
  operationId: OperationId;
  actor: MockUser;
  request: { method: string; path: string; body?: unknown };
  response: { status: number; ok: boolean; body: unknown };
  durationMs: number;
}

const SAFE_PATH_VALUE = /^[A-Za-z0-9_-]+$/;

function buildPath(operation: Operation, pathParams: Record<string, unknown>): string {
  const unused = new Set(Object.keys(pathParams));
  const path = operation.path.replace(/\{(\w+)\}/g, (_match, name: string) => {
    unused.delete(name);
    const value = pathParams[name];
    // Only simple IDs are allowed, so a value like "../payments" cannot change the route.
    if (typeof value !== 'string' || !SAFE_PATH_VALUE.test(value)) {
      throw new ExecutionError('INVALID_PATH_PARAMETER', `Path parameter "${name}" is invalid.`);
    }
    return value;
  });
  if (unused.size > 0) {
    throw new ExecutionError(
      'INVALID_PATH_PARAMETER',
      `Unexpected path parameters: ${[...unused].join(', ')}.`,
    );
  }
  return path;
}

/** Reads the body in pieces so an oversized response is stopped early. */
async function readLimitedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > maxBytes) {
      throw new ExecutionError('RESPONSE_TOO_LARGE', `Response exceeded ${maxBytes} bytes.`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseResponse(text: string, ok: boolean, operation: Operation): unknown {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new ExecutionError('INVALID_RESPONSE', 'Response is not valid JSON.', { cause: error });
  }
  const result = (ok ? operation.successSchema : apiErrorSchema).safeParse(json);
  if (!result.success) {
    throw new ExecutionError('INVALID_RESPONSE', 'Response does not match the API contract.', {
      cause: result.error,
    });
  }
  return result.data;
}

/** Runs one step against one sandbox and records the evidence. */
export async function executeStep(options: {
  baseUrl: string;
  stepNumber: number;
  step: WorkflowStep;
  bindings: Bindings;
  limits: ExecutionLimits;
}): Promise<ExecutionRecord> {
  const { baseUrl, stepNumber, step, bindings, limits } = options;
  const operation: Operation = operations[step.operationId];
  const path = buildPath(
    operation,
    resolveBindings(step.pathParams, bindings) as Record<string, unknown>,
  );
  const body = step.body === undefined ? undefined : resolveBindings(step.body, bindings);

  const startedAt = performance.now();
  let status: number;
  let ok: boolean;
  let text: string;
  try {
    const response = await fetch(`${baseUrl}${path}`, {
      method: operation.method,
      headers: {
        'X-Mock-User': step.actor,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(limits.requestTimeoutMs),
    });
    ({ status, ok } = response);
    text = await readLimitedText(response, limits.maxResponseBytes);
  } catch (error) {
    if (error instanceof ExecutionError) throw error;
    // Never retried here: the shop may already have processed the request.
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw new ExecutionError('REQUEST_TIMEOUT', 'The API did not respond in time.', {
        cause: error,
      });
    }
    throw new ExecutionError('REQUEST_FAILED', 'The API request failed.', { cause: error });
  }

  const responseBody = parseResponse(text, ok, operation);
  const record: ExecutionRecord = {
    step: stepNumber,
    operationId: step.operationId,
    actor: step.actor,
    request: { method: operation.method, path, ...(body === undefined ? {} : { body }) },
    response: { status, ok, body: responseBody },
    durationMs: Math.round(performance.now() - startedAt),
  };
  // A rejected request creates nothing, so there is nothing to capture.
  if (!ok) return record;
  try {
    captureBindings(step.capture, responseBody, bindings);
  } catch (error) {
    if (!(error instanceof ExecutionError)) throw error;
    throw new ExecutionError(error.code, error.message, { cause: error, record });
  }
  return record;
}
