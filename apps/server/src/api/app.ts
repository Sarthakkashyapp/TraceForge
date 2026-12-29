import express, { type ErrorRequestHandler, type Express, type RequestHandler } from 'express';
import type { Config } from '../config.js';
import { buildOpenApiDocument } from '../contracts/openapi.js';
import { streamCheck } from './stream-check.js';

/** Lets browser code from our own website read responses. */
function allowWebOrigin(webOrigin: string): RequestHandler {
  return (req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', webOrigin);
    if (req.method !== 'OPTIONS') return next();
    // A browser asks first before it sends JSON to another address.
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Last-Event-ID');
    res.setHeader('Access-Control-Max-Age', '600');
    res.status(204).end();
  };
}

const handleError: ErrorRequestHandler = (error, _req, res, next) => {
  // Set by express.json() for text that is not JSON or is too long.
  if (!res.headersSent && (error?.status === 400 || error?.status === 413)) {
    res.status(error.status).json({ error: { code: 'INVALID_BODY', message: 'The request body is not valid.' } });
    return;
  }
  console.error('API error:', error);
  if (res.headersSent) return next(error);
  res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Unexpected server error.' } });
};

/** The public API. The mock shop is deliberately not reachable from here. */
export function createApi(
  config: Pick<Config, 'WEB_ORIGIN'>,
  stream: RequestHandler = streamCheck(),
  geminiCheck?: RequestHandler,
  runs?: RequestHandler,
): Express {
  const specification = buildOpenApiDocument();
  const app = express();
  app.disable('x-powered-by');
  app.use(allowWebOrigin(config.WEB_ORIGIN));

  app.get('/api/health', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ status: 'ok' });
  });
  app.get('/api/specification', (_req, res) => {
    res.json(specification);
  });
  app.get('/api/stream-check', stream);
  if (runs) app.use('/api/runs', runs);
  if (geminiCheck) app.post('/api/internal/gemini-check', geminiCheck);

  app.use((_req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Route not found.' } });
  });
  app.use(handleError);
  return app;
}
