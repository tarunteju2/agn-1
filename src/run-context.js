const MAX_CONTEXT_CHARS = 8_000;
const MAX_CONTEXT_BYTES = 12_000;
const DISALLOWED_CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/u;

export const CONVERSATION_CONTEXT_LIMIT = MAX_CONTEXT_CHARS;

export function normalizeConversationContext(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error('conversationContext must be a string');
  const normalized = value.replace(/\r\n?/g, '\n').trim();
  if (normalized.length === 0) return undefined;
  if (normalized.length > MAX_CONTEXT_CHARS) throw new Error(`conversationContext must be at most ${MAX_CONTEXT_CHARS} characters`);
  if (Buffer.byteLength(normalized, 'utf8') > MAX_CONTEXT_BYTES) throw new Error(`conversationContext must be at most ${MAX_CONTEXT_BYTES} UTF-8 bytes`);
  if (DISALLOWED_CONTROL.test(normalized)) throw new Error('conversationContext contains disallowed control characters');
  return normalized;
}

export function conversationContextLength(value) {
  return typeof value === 'string' ? [...value].length : 0;
}
