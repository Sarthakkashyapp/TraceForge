import { z } from 'zod';
import { apiErrorSchema, mockUserSchema, operations, type Operation } from './shop-api.js';

/** OpenAPI 3.1 uses standard JSON Schema, which Zod can produce directly. */
export function toJsonSchema(schema: z.ZodType, io: 'input' | 'output') {
  const { $schema: _dialect, ...jsonSchema } = z.toJSONSchema(schema, { io });
  return jsonSchema;
}

const jsonContent = (schema: object) => ({ 'application/json': { schema } });

function describeOperation(operationId: string, operation: Operation) {
  const pathParameters = [...operation.path.matchAll(/\{(\w+)\}/g)].map(([, name]) => ({
    name,
    in: 'path',
    required: true,
    schema: { type: 'string' },
  }));
  // The shop asks for a user on every operation that can answer 401.
  const userParameter = operation.errorStatuses.includes(401)
    ? [{ $ref: '#/components/parameters/MockUser' }]
    : [];

  return {
    operationId,
    summary: operation.summary,
    'x-changes-state': operation.changesState,
    parameters: [...pathParameters, ...userParameter],
    ...(operation.bodySchema && {
      requestBody: {
        required: true,
        content: jsonContent(toJsonSchema(operation.bodySchema, 'input')),
      },
    }),
    responses: {
      [operation.successStatus]: {
        description: 'Success',
        content: jsonContent(toJsonSchema(operation.successSchema, 'output')),
      },
      ...Object.fromEntries(
        operation.errorStatuses.map((status) => [
          status,
          { $ref: '#/components/responses/ApiError' },
        ]),
      ),
    },
  };
}

/** Describes the shop using the same schemas that validate its real traffic. */
export function buildOpenApiDocument() {
  const paths: Record<string, Record<string, ReturnType<typeof describeOperation>>> = {};
  for (const [operationId, operation] of Object.entries(operations)) {
    const path = (paths[operation.path] ??= {});
    path[operation.method.toLowerCase()] = describeOperation(operationId, operation);
  }

  return {
    openapi: '3.1.0',
    info: {
      title: 'Mock Shop API',
      version: '1.0.0',
      description: 'Orders, payments and refunds. All money values are whole rupees.',
    },
    paths,
    components: {
      parameters: {
        MockUser: {
          name: 'X-Mock-User',
          in: 'header',
          required: true,
          description: 'Test identity. This is not real authentication.',
          schema: toJsonSchema(mockUserSchema, 'input'),
        },
      },
      responses: {
        ApiError: {
          description: 'The request was rejected.',
          content: jsonContent(toJsonSchema(apiErrorSchema, 'output')),
        },
      },
    },
  };
}
