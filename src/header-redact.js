const REDACTED = '[REDACTED]';
const SENSITIVE_HEADERS = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'proxy-authorization',
  'x-api-key',
  'x-auth-token',
  'x-csrf-token',
  'x-webhook-signature',
]);

// Scrub sensitive headers from captured network data before persistence.
// Values are replaced wholesale (never logged raw), matching names case-insensitively.
export function redactHeaders(headers) {
  if (!headers || typeof headers !== 'object') return {};
  const scrubbed = {};
  for (const [name, value] of Object.entries(headers)) {
    const sensitive = SENSITIVE_HEADERS.has(name.toLowerCase());
    scrubbed[name] = sensitive ? (Array.isArray(value) ? value.map(() => REDACTED) : REDACTED) : value;
  }
  return scrubbed;
}
