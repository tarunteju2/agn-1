export function createWorkerPool(urls, { token, fetchImpl = fetch, refreshMs = 10_000, timeoutMs = 2_000, logger = console } = {}) {
  if (!Array.isArray(urls) || !urls.length) throw new Error('At least one worker URL is required');
  for (const url of urls) {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error('Worker URLs must be HTTP endpoints without credentials');
  }
  if (typeof token !== 'string' || !token) throw new Error('Worker token is required');
  if (typeof fetchImpl !== 'function') throw new Error('fetchImpl must be a function');
  if (!Number.isSafeInteger(refreshMs) || refreshMs < 1_000) throw new Error('Worker health interval must be an integer of at least 1000ms');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30_000) throw new Error('Worker health timeout must be an integer from 100 to 30000ms');

  const workers = urls.map((url) => ({ url, healthy: null, reportedActive: 0, maxConcurrency: null, reserved: 0 }));
  let timer = null;
  let refreshing = null;
  let stopped = false;

  async function refresh() {
    if (refreshing) return refreshing;
    refreshing = Promise.all(workers.map(async (worker) => {
      try {
        const response = await fetchImpl(`${worker.url}/health`, {
          headers: { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const body = await response.json();
        worker.reportedActive = Number.isSafeInteger(body.active) ? Math.max(0, body.active) : 0;
        worker.maxConcurrency = Number.isSafeInteger(body.maxConcurrency) && body.maxConcurrency > 0 ? body.maxConcurrency : null;
        worker.healthy = true;
      } catch (error) {
        if (worker.healthy !== false) logger.error(`Worker ${worker.url} health check failed: ${error.message}`);
        worker.healthy = false;
      }
    })).finally(() => { refreshing = null; });
    return refreshing;
  }

  return {
    pick() {
      const healthy = workers.filter((worker) => worker.healthy !== false);
      const pool = healthy.length ? healthy : workers;
      const available = pool.filter((worker) => worker.maxConcurrency === null || worker.reportedActive + worker.reserved < worker.maxConcurrency);
      if (healthy.length && !available.length) return null;
      const candidates = available.length ? available : pool;
      const chosen = candidates.reduce((best, worker) => (worker.reportedActive + worker.reserved < best.reportedActive + best.reserved ? worker : best));
      chosen.reserved += 1;
      let released = false;
      return {
        url: chosen.url,
        release() {
          if (released) return;
          released = true;
          chosen.reserved = Math.max(0, chosen.reserved - 1);
        },
      };
    },
    refresh,
    start() {
      if (stopped || timer) return;
      void refresh();
      timer = setInterval(() => { void refresh(); }, refreshMs);
      timer.unref?.();
    },
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = null;
    },
    stats() {
      return workers.map(({ url, healthy, reportedActive, maxConcurrency, reserved }) => ({ url, healthy, reportedActive, maxConcurrency, reserved }));
    },
  };
}
