// Resolves/bare-specifier-intercepts 'playwright' and returns a fake chromium.
// The launch call records its options and throws, ending the run quickly.
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'playwright') {
    return { shortCircuit: true, url: 'fake-playwright://chromium' };
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (url === 'fake-playwright://chromium') {
    return {
      shortCircuit: true,
      format: 'module',
      source: `
        export const chromium = {
          launch: async (options) => {
            process.stderr.write('LAUNCH_OPTIONS:' + JSON.stringify(options) + '\\n');
            throw new Error('fake chromium launch');
          },
        };
      `,
    };
  }
  return nextLoad(url, context);
}
