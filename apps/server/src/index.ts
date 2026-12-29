import { createApi } from './api/app.js';
import { geminiCheck } from './api/gemini-check.js';
import { runRoutes } from './api/runs.js';
import { loadConfig } from './config.js';
import { createGeminiModel } from './llm/gemini.js';
import { startSandbox } from './mock-api/sandbox.js';
import { RunManager } from './runs/run-manager.js';
import { InMemoryRunStore } from './store/in-memory-run-store.js';

const config = loadConfig();
const { GEMINI_API_KEY: apiKey, GEMINI_MODEL: model } = config;
const check = config.GEMINI_CHECK_TOKEN
  ? geminiCheck(config.GEMINI_CHECK_TOKEN, config)
  : undefined;

const store = new InMemoryRunStore();
const manager = apiKey
  ? new RunManager({
      store,
      createModel: () => createGeminiModel({ apiKey, model }),
      startShop: (bugs) => startSandbox(bugs),
      log: (line) => console.log(line),
    })
  : null;

const api = createApi(config, undefined, check, runRoutes({ manager, store }));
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
