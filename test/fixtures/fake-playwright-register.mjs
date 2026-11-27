// Registers a fake 'playwright' specifier so src/worker.js never loads real
// Chromium and we can capture the exact launch options it passes.
import { register } from 'node:module';

globalThis.__launchCalls = [];

register('./fake-playwright-loader.mjs', import.meta.url);
