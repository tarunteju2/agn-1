// Loader hook: replaces the real playwright module with a fake whose
// chromium.launch rejects with a sentinel carrying the serialized launch
// options. Used by test/worker-launch-boundary.test.js to observe the exact
// environment worker.js passes to Playwright without launching Chromium.
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'playwright') return { url: 'fake-playwright', shortCircuit: true };
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (url === 'fake-playwright') {
    return {
      format: 'module',
      shortCircuit: true,
      source: `export const chromium = {
  async launch(options) {
    throw new Error('LAUNCH_OPTIONS:' + JSON.stringify(options));
  },
};
`,
    };
  }
  return nextLoad(url, context);
}
