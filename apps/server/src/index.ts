import { createApi } from './api/app.js';
import { requireUser } from './api/auth.js';
import { geminiCheck } from './api/gemini-check.js';
import { runRoutes } from './api/runs.js';
import { loadConfig } from './config.js';
import { createGeminiModel, generateText } from './llm/gemini.js';
import { startSandbox } from './mock-api/sandbox.js';
import { RunManager } from './runs/run-manager.js';
import { GeminiBudget } from './runs/start-limits.js';
import { InMemoryRunStore } from './store/in-memory-run-store.js';

const config = loadConfig();
const { GEMINI_API_KEY: apiKey, GEMINI_MODEL: model } = config;
// Every Gemini request of this server is paid from this one budget.
const geminiBudget = new GeminiBudget();
const checkPacer = geminiBudget.createPacer(3);
const check = config.GEMINI_CHECK_TOKEN
  ? geminiCheck(config.GEMINI_CHECK_TOKEN, config, {
      generate: (request) => generateText({ ...request, pacer: checkPacer }),
    })
  : undefined;

const store = new InMemoryRunStore();
const manager = apiKey
  ? new RunManager({
      store,
      createModel: () => createGeminiModel({ apiKey, model, pacer: geminiBudget.createPacer() }),
      geminiBudget,
      startShop: (bugs) => startSandbox(bugs),
      log: (line) => console.log(line),
    })
  : null;

const signedIn = requireUser({ jwtKey: config.CLERK_JWT_KEY, webOrigin: config.WEB_ORIGIN });
const runs = runRoutes({ requireUser: signedIn, manager, store, behindCloudflare: config.RENDER });
const api = createApi(config, undefined, check, runs);
// 0.0.0.0 accepts outside connections, which hosting providers require.
const server = api.listen(config.PORT, '0.0.0.0', (error) => {
  if (error) throw error;
  console.log(`TraceForge API listening on port ${config.PORT}`);
});

// The host sends SIGTERM before replacing or stopping the service.
process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
  server.closeAllConnections();
});
