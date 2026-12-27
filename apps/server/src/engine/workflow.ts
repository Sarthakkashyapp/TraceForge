import { z } from 'zod';
import { mockUserSchema, operationIdSchema } from '../contracts/shop-api.js';

/** A placeholder such as "$payment.id". */
export const BINDING_NAME = /^\$[A-Za-z][A-Za-z0-9]*(\.[A-Za-z][A-Za-z0-9]*)*$/;

/** Where a captured value comes from, such as "response.id". */
const CAPTURE_SOURCE = /^response(\.[A-Za-z][A-Za-z0-9]*)+$/;

export const workflowStepSchema = z.strictObject({
  operationId: operationIdSchema,
  actor: mockUserSchema,
  pathParams: z.record(z.string(), z.string()).default({}),
  body: z.record(z.string(), z.json()).optional(),
  capture: z
    .record(z.string().regex(BINDING_NAME), z.string().regex(CAPTURE_SOURCE))
    .default({}),
});

/** A step as written by a caller; defaults are still optional. */
export type WorkflowStepInput = z.input<typeof workflowStepSchema>;
/** A validated step. */
export type WorkflowStep = z.output<typeof workflowStepSchema>;

/** Set by the backend. Workflow steps cannot change them. */
export interface ExecutionLimits {
  maxRequests: number;
  requestTimeoutMs: number;
  maxResponseBytes: number;
}

export const DEFAULT_LIMITS: ExecutionLimits = {
  maxRequests: 40,
  requestTimeoutMs: 5_000,
  maxResponseBytes: 64 * 1024,
};
