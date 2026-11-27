import { writeFile } from 'node:fs/promises';

export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'playwright') return { url: 'mock-playwright://chromium', shortCircuit: true };
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (url !== 'mock-playwright://chromium') return nextLoad(url, context);
  return {
    format: 'module',
    shortCircuit: true,
    source: `
      import { writeFile } from 'node:fs/promises';

      const captureFile = process.env.WORKER_LAUNCH_CAPTURE;
      export const chromium = {
        launch: async (options) => {
          await writeFile(captureFile, JSON.stringify({ options, env: process.env }));
          throw new Error('mock launch: options captured');
        },
      };
    `,
  };
}
