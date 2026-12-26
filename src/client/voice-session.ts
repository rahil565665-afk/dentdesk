/** Pure decision used by the voice transport's disconnect callback. */
export function shouldReportUnexpectedDisconnect(intentionallyEnded: boolean, requestAborted: boolean, sessionFailed: boolean): boolean {
  return !intentionallyEnded && !requestAborted && !sessionFailed;
}

export interface VoiceErrorDetails { message: string; fatal: boolean; retryable: boolean; }

export interface VoiceResumeMessage { role: 'assistant' | 'user'; content: string; }

/** Keep only recent conversational text when a short-lived voice socket is replaced. */
export function buildVoiceResumeMessages(
  transcript: Array<{ role: string; text: string }>,
): VoiceResumeMessage[] {
  const candidates = transcript
    .filter((item) => (item.role === 'assistant' || item.role === 'user') && typeof item.text === 'string' && item.text.trim())
    .slice(-24);
  let remaining = 24_000;
  const newestFirst: VoiceResumeMessage[] = [];
  for (const item of candidates.reverse()) {
    if (remaining <= 0) break;
    const text = item.text.trim().slice(0, Math.min(3_000, remaining));
    if (!text) continue;
    newestFirst.push({ role: item.role as 'assistant' | 'user', content: text });
    remaining -= text.length;
  }
  return newestFirst.reverse();
}

/** Convert provider errors to safe, actionable text without exposing raw payloads. */
export function getVoiceErrorDetails(value: unknown): VoiceErrorDetails {
  const message = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const data = message.data && typeof message.data === 'object'
    ? message.data as Record<string, unknown>
    : message;
  const rawError = typeof data.error === 'string' ? data.error
    : typeof data.message === 'string' ? data.message
      : typeof message.message === 'string' ? message.message : '';
  const normalized = rawError.toLowerCase();
  const retryable = /websocket|transport|network|econnreset|econnaborted|socket hang up|connection (?:closed|lost|reset|failed)|failed to connect/.test(normalized);
  let description = 'A voice-service error occurred. You can keep the session open and try speaking again.';
  if (/llm completion timeout|gemini|google.*(model|llm|generation)|model.*(timeout|unavailable)/.test(normalized)) {
    description = 'The assistant model did not respond in time. Please try again. If this repeats, check the firm’s Gemini connection and provider availability.';
  } else if (/cartesia|text.to.speech|tts|speech output/.test(normalized)) {
    description = 'The speech provider could not connect. Check the firm’s Cartesia connection and provider availability, then try again.';
  } else if (/timeout|timed out|deadline exceeded/.test(normalized)) {
    description = 'The assistant took too long to respond. Please try again.';
  } else if (/websocket|transport|connection|network/.test(normalized)) {
    description = 'The voice connection encountered a network problem. Please try again.';
  }
  return { message: description, fatal: data.fatal === true || retryable, retryable };
}

/** Preserve safe API failure details instead of replacing every token error with one generic message. */
export function getVoiceAuthorizationError(status: number, payload: unknown): string {
  const body = payload && typeof payload === 'object' && !Array.isArray(payload)
    ? payload as Record<string, unknown>
    : {};
  const detail = typeof body.error === 'string' ? body.error.trim()
    : typeof body.message === 'string' ? body.message.trim()
      : '';
  if (detail) return detail.slice(0, 500);
  if (status === 401) return 'Your dashboard sign-in has expired. Sign in again, then start the voice test.';
  if (status === 403) return 'Voice authorization was rejected. Confirm you are signed in with dashboard administrator access and reload the page.';
  if (status === 409) return 'The firm’s voice setup is incomplete. Open Provider Connections, resolve the indicated firm database or provider requirement, and retry.';
  return `Could not authorize the voice test (HTTP ${status}). Check the firm’s connection settings and try again.`;
}

/** Translate a rejected/aborted WebSocket handshake into setup guidance. */
export function getVoiceConnectError(value: unknown): string | null {
  const raw = value instanceof Error ? value.message : typeof value === 'string' ? value : '';
  if (!/\b1006\b|WEBSOCKET_ERROR/i.test(raw)) return null;
  return 'The voice server closed the WebSocket during connection setup. First confirm this firm’s Supabase schema is v3 in Provider connections, then reload the firm and retry. If it is already v3, verify the firm’s Supabase connection and the Vercel voice-runtime configuration.';
}
