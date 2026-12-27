import { createApi } from './api/app.js';
import { geminiCheck } from './api/gemini-check.js';
import { loadConfig } from './config.js';

const config = loadConfig();
const check = config.GEMINI_CHECK_TOKEN
  ? geminiCheck(config.GEMINI_CHECK_TOKEN, config)
  : undefined;
// 0.0.0.0 accepts outside connections, which hosting providers require.
const server = createApi(config, undefined, check).listen(config.PORT, '0.0.0.0', (error) => {
  if (error) throw error;
  console.log(`TraceForge API listening on port ${config.PORT}`);
});

// The host sends SIGTERM before replacing or stopping the service.
process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
  server.closeAllConnections();
});
