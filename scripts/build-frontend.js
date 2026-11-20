import { build } from 'esbuild';
import { mkdir } from 'node:fs/promises';

await mkdir('public', { recursive: true });
await build({
  entryPoints: ['frontend/main.jsx'],
  outfile: 'public/client.js',
  bundle: true,
  platform: 'browser',
  format: 'esm',
  target: ['es2022'],
  jsx: 'automatic',
  sourcemap: process.env.NODE_ENV !== 'production',
  loader: { '.tsx': 'tsx', '.ts': 'ts' },
  alias: { '@': '.' },
  logLevel: 'info',
});
