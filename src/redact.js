const DEFAULT_MAX_LENGTH = 2_000;
const TRUNCATION_SUFFIX = '…[truncated]';
const REDACTED = '[redacted]';

// Header spelling before the generic Bearer rule so `Authorization: Bearer x`
// collapses to one redacted header value instead of `Authorization: Bearer [redacted]`.
const AUTHORIZATION = /\b(authorization\s*:)\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\r\n]*)/gi;
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const URL_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]+@/gi;
const JWT = /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?![A-Za-z0-9_-])/g;
const LONG_HEX = /(?<![A-Za-z0-9_-])[0-9a-fA-F]{32,}(?![A-Za-z0-9_-])/g;
const LONG_BASE64URL = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{40,}(?![A-Za-z0-9_-])/g;

function coerce(value) {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') {
    try {
      const json = JSON.stringify(value);
      if (typeof json === 'string') return json;
    } catch {
      // Fall through to String() for cycles and other unserializable values.
    }
    try { return String(value); } catch { return '[unserializable]'; }
  }
  try { return String(value); } catch { return '[unserializable]'; }
}

export function redactText(value, options = {}) {
  const requested = options && typeof options === 'object' ? options.maxLength : undefined;
  const maxLength = Number.isSafeInteger(requested) && requested >= 0 ? requested : DEFAULT_MAX_LENGTH;

  let text = coerce(value);
  text = text.replace(AUTHORIZATION, `$1 ${REDACTED}`);
  text = text.replace(BEARER, `Bearer ${REDACTED}`);
  text = text.replace(URL_USERINFO, `$1${REDACTED}@`);
  text = text.replace(JWT, REDACTED);
  text = text.replace(LONG_HEX, REDACTED);
  text = text.replace(LONG_BASE64URL, REDACTED);
  return text.length > maxLength ? `${text.slice(0, maxLength)}${TRUNCATION_SUFFIX}` : text;
}
