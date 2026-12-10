// OWNER: member A. Process entry point: always starts the server, however it is launched
// (node, npm start, tsx, a process manager, a symlinked path). Tests import createApp from
// server.ts instead, so nothing here runs under test.
import { createApp } from './server.js';

const log = (...a: unknown[]) => console.error(new Date().toISOString(), ...a);

// One bad event must never take the process down: a restart wipes every night in memory.
process.on('unhandledRejection', (e) => log('unhandledRejection', e));
process.on('uncaughtException', (e) => log('uncaughtException', e));

const port = Number(process.env.PORT) || 3000;
const server = createApp().listen(port, () => log(`Night Watch listening on :${port}`));
server.keepAliveTimeout = 65_000;                   // longer than typical proxy idle timeouts
server.headersTimeout = 66_000;
