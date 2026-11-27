import { register } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
register(new URL('./mock-playwright-loader.mjs', import.meta.url).href, pathToFileURL(fileURLToPath(import.meta.url)));
