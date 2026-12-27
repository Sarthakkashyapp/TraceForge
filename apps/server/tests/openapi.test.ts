import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildOpenApiDocument } from '../src/contracts/openapi.js';
import { operations, type Operation } from '../src/contracts/shop-api.js';
import { createShopState, NO_BUGS } from '../src/mock-api/shop-state.js';
import { createMockApi } from '../src/mock-api/app.js';
import { useSandbox } from './helpers.js';

const document = buildOpenApiDocument();

describe('OpenAPI file', () => {
  it('matches the code', () => {
    const file = readFileSync(new URL('../openapi.json', import.meta.url), 'utf8');
    // If this fails, run: npm run generate:openapi --workspace @traceforge/server
    expect(JSON.parse(file)).toEqual(JSON.parse(JSON.stringify(document)));
  });

  it('describes every route the shop serves, and no others', () => {
    const router = createMockApi(createShopState(NO_BUGS)).router as unknown as {
      stack: { route?: { path: string; methods: Record<string, boolean> } }[];
    };
    const served = router.stack.flatMap(({ route }) =>
      route
        ? Object.keys(route.methods).map((m) => `${m} ${route.path.replace(/:(\w+)/g, '{$1}')}`)
        : [],
    );
    const described = Object.entries(document.paths).flatMap(([path, methods]) =>
      Object.keys(methods).map((method) => `${method} ${path}`),
    );
    expect(described.sort()).toEqual(served.sort());
  });

  it('requires a user exactly where the shop does', async () => {
    const url = await useSandbox();
    for (const operation of Object.values<Operation>(operations)) {
      const { status } = await fetch(`${url}${operation.path.replace('{id}', 'x')}`, {
        method: operation.method,
      });
      expect(status === 401, operation.summary).toBe(operation.errorStatuses.includes(401));
    }
  });

  it('gives no hint about seeded bugs', () => {
    expect(JSON.stringify(document)).not.toMatch(/bug|seeded|duplicate/i);
  });
});
