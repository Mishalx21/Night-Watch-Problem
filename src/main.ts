// Process entry point: always starts the server, however it is launched.
// Tests import createApp from server.ts, so nothing here runs under test.
import { createApp } from './server.js';

// Local runs: read API keys from .env if it exists. On a host they are environment variables and there is no .env.
// (Only main.ts reads it, and the LLM code reads the variables at call time, so loading here is early enough.)
try { process.loadEnvFile(); } catch { /* no .env file */ }

const log = (...a: unknown[]) => console.error(new Date().toISOString(), ...a);

// One bad event must never take the process down: a restart wipes every night in memory.
process.on('unhandledRejection', (e) => log('unhandledRejection', e));
process.on('uncaughtException', (e) => log('uncaughtException', e));

const port = Number(process.env.PORT) || 3000;
const server = createApp().listen(port, () => log(`Night Watch listening on :${port}`));
server.keepAliveTimeout = 65_000;                   // longer than typical proxy idle timeouts
server.headersTimeout = 66_000;
