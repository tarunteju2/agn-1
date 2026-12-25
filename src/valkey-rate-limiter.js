import { createClient } from 'redis';
import { createRateLimiter } from './rate-limiter.js';

export async function createValkeyRateLimiter({
  url = process.env.VALKEY_URL,
  mode = 'sliding-window',
  windowMs = 60_000,
  maxKeys = 10_000,
  trustProxy = process.env.TRUST_PROXY === '1',
  connectTimeoutMs = 5_000,
  logger = console,
  createClientImpl = createClient,
} = {}) {
  if (typeof url !== 'string' || !url.trim()) return null;
  if (typeof createClientImpl !== 'function') throw new Error('createClientImpl must be a function');
  if (!Number.isSafeInteger(connectTimeoutMs) || connectTimeoutMs < 1) throw new Error('connectTimeoutMs must be a positive integer');
  const normalizedUrl = url.trim();
  const client = createClientImpl({ url: normalizedUrl, socket: { connectTimeout: connectTimeoutMs } });
  client.on?.('error', (error) => logger.error?.('Valkey client error', { error: error?.message ?? String(error) }));
  try {
    await client.connect();
    if (typeof client.ping !== 'function') throw new Error('Valkey client must expose ping()');
    await client.ping();
  } catch (error) {
    try {
      if (typeof client.destroy === 'function') client.destroy();
      else if (typeof client.close === 'function') await client.close();
      else if (typeof client.disconnect === 'function') await client.disconnect();
    } catch {}
    throw error;
  }
  const limiter = createRateLimiter({ client, valkeyUrl: normalizedUrl, mode, windowMs, maxKeys, trustProxy });
  return {
    limiter,
    async close() {
      if (typeof client.quit === 'function') await client.quit();
      else if (typeof client.close === 'function') await client.close();
      else if (typeof client.disconnect === 'function') await client.disconnect();
      else client.destroy?.();
    },
  };
}
