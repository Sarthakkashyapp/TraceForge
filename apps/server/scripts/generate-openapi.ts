/** Writes the OpenAPI file from the Zod contract. Run after changing the contract. */
import { writeFileSync } from 'node:fs';
import { buildOpenApiDocument } from '../src/contracts/openapi.js';

const file = new URL('../openapi.json', import.meta.url);
writeFileSync(file, `${JSON.stringify(buildOpenApiDocument(), null, 2)}\n`);
console.log('Wrote apps/server/openapi.json');
