/** Browser/server heartbeat policy for detecting half-open voice sockets quickly. */
export const VOICE_HEARTBEAT_INTERVAL_MS = 5_000;
export const VOICE_HEARTBEAT_TIMEOUT_MS = 30_000;
export const VOICE_ACTIVITY_GRACE_MS = 20_000;
export const MAX_AUTOMATIC_VOICE_RECOVERIES = 5;
export const VOICE_RESPONSE_WARNING_MS = 12_000;
export const VOICE_TOKEN_REFRESH_BEFORE_EXPIRY_MS = 30_000;
export const VOICE_TOKEN_REFRESH_RETRY_MS = 30_000;
export const MICROPHONE_RECOVERY_DELAYS_MS = [350, 800, 1_500] as const;

export function buildBrowserOpeningGreeting(firmName: string, configuredGreeting?: string): string {
  const firm = firmName.trim() || 'the law firm';
  let greeting = typeof configuredGreeting === 'string' ? configuredGreeting.trim() : '';
  if (!greeting || /^(greet warmly|greet the caller)/i.test(greeting)) {
    greeting = `Thank you for calling ${firm}. How may I help you today?`;
  }
  greeting = greeting.replace(/\s+/g, ' ').trim();
  const lowered = greeting.toLowerCase();
  const hasRole = lowered.includes('intake assistant');
  const hasDisclaimer = lowered.includes('not an attorney');
  if (hasRole && hasDisclaimer) return greeting;

  const identity = hasRole
    ? "I'm not an attorney."
    : hasDisclaimer
      ? "I'm the firm's intake assistant."
      : "I'm the firm's intake assistant, not an attorney.";
  const boundary = greeting.match(/[.!?]\s+/);
  if (boundary && typeof boundary.index === 'number') {
    const sentenceEnd = boundary.index + 1;
    return `${greeting.slice(0, sentenceEnd)} ${identity} ${greeting.slice(boundary.index + boundary[0].length).trimStart()}`;
  }
  return `${greeting} ${identity}`;
}

/** Only rate limits, timeouts and server failures are transient HTTP responses. */
export function shouldRetryVoiceTokenRefresh(status: number): boolean {
  if (!Number.isInteger(status)) return false;
  return status === 408 || status === 429 || status >= 500;
}

export function getVoiceTokenRefreshDelayMs(expiresAt: number, now = Date.now()): number {
  if (!Number.isFinite(expiresAt) || !Number.isFinite(now)) return VOICE_TOKEN_REFRESH_RETRY_MS;
  return Math.max(5_000, expiresAt - now - VOICE_TOKEN_REFRESH_BEFORE_EXPIRY_MS);
}

export function getMicrophoneRecoveryDelayMs(attempt: number): number | null {
  if (!Number.isInteger(attempt) || attempt < 0 || attempt >= MICROPHONE_RECOVERY_DELAYS_MS.length) return null;
  return MICROPHONE_RECOVERY_DELAYS_MS[attempt] ?? null;
}

/**
 * Choose a real input device to reacquire after capture stops delivering audio.
 * First retry the current device; subsequent retries try other enumerated mics.
 */
export function chooseMicrophoneDeviceId(
  devices: readonly { deviceId: string }[],
  preferredDeviceId: string | null | undefined,
  attempt: number,
): string {
  const ids = devices.map((device) => device.deviceId).filter((id): id is string => Boolean(id));
  const preferredAvailable = Boolean(preferredDeviceId && ids.includes(preferredDeviceId));
  if (preferredAvailable && attempt <= 1) return preferredDeviceId!;
  const alternatives = ids.filter((id) => id !== preferredDeviceId && id !== 'default');
  if (attempt >= 2 && alternatives.length > 0) {
    return alternatives[(attempt - 2) % alternatives.length]!;
  }
  if (preferredAvailable) return preferredDeviceId!;
  return ids[0] ?? preferredDeviceId ?? 'default';
}

export function hasVoiceHeartbeatExpired(lastAckAt: number, now: number): boolean {
  return !Number.isFinite(lastAckAt)
    || !Number.isFinite(now)
    || now - lastAckAt >= VOICE_HEARTBEAT_TIMEOUT_MS;
}

/**
 * Do not tear down an otherwise active call solely because an application-level
 * heartbeat acknowledgement was delayed. Real caller/assistant activity proves
 * the transport is still carrying useful data; let that turn finish first.
 */
export function shouldRecoverFromHeartbeatTimeout(
  lastAckAt: number,
  lastVoiceActivityAt: number,
  now: number,
): boolean {
  if (!hasVoiceHeartbeatExpired(lastAckAt, now)) return false;
  if (!Number.isFinite(lastVoiceActivityAt)) return true;
  return now - lastVoiceActivityAt >= VOICE_ACTIVITY_GRACE_MS;
}

/** Accept only a new acknowledgement for a heartbeat actually sent on this socket. */
export function isFreshVoiceHeartbeatAck(
  lastAckSequence: number,
  receivedSequence: number,
  lastSentSequence: number,
): boolean {
  return Number.isSafeInteger(lastAckSequence)
    && Number.isSafeInteger(receivedSequence)
    && Number.isSafeInteger(lastSentSequence)
    && receivedSequence > lastAckSequence
    && receivedSequence <= lastSentSequence;
}

/** Pure decision used by the voice transport's disconnect callback. */
export function shouldReportUnexpectedDisconnect(intentionallyEnded: boolean, requestAborted: boolean, sessionFailed: boolean): boolean {
  return !intentionallyEnded && !requestAborted && !sessionFailed;
}

/**
 * A fatal processor error ends the current Pipecat worker, but a fresh session
 * can safely restore bounded text context when no approval/action is pending.
 * Authentication failures are configuration errors and should not be retried.
 */
export function shouldRecoverFromFatalVoiceError(
  fatal: boolean,
  approvalPending: boolean,
  code: string,
): boolean {
  return fatal && !approvalPending && code !== 'provider_auth_error';
}

export type VoiceErrorKind = 'model' | 'speech' | 'timeout' | 'transport' | 'other';

export interface VoiceErrorDetails {
  message: string;
  fatal: boolean;
  /** A message-text heuristic for diagnostics only; it must never tear down a live socket. */
  retryable: boolean;
  kind: VoiceErrorKind;
  /** Set only when a provider error clearly identifies the STT or TTS direction. */
  speechDirection: 'input' | 'output' | null;
  /** Stable, content-free error category for runtime diagnostics. */
  code: string;
}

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
export function getVoiceErrorDetails(
  value: unknown,
  knownSpeechDirection?: 'input' | 'output',
): VoiceErrorDetails {
  const message = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const data = message.data && typeof message.data === 'object'
    ? message.data as Record<string, unknown>
    : message;
  const rawError = typeof data.error === 'string' ? data.error
    : typeof data.message === 'string' ? data.message
      : typeof message.message === 'string' ? message.message : '';
  // Pipecat includes the processor identity on some ErrorFrame payloads even
  // when the user-safe error text has already been normalized to a generic line.
  // Use that metadata to distinguish Gemini STT from TTS without exposing the
  // provider's raw response to the caller or browser diagnostics.
  const processorHint = [data.processor, data.processorName, data.source, message.processor]
    .filter((item): item is string => typeof item === 'string')
    .join(' ');
  const providerHint = [data.provider, data.providerName, message.provider]
    .filter((item): item is string => typeof item === 'string')
    .join(' ');
  const normalized = `${rawError} ${processorHint} ${providerHint}`.toLowerCase();
  const retryable = /websocket|transport|network|econnreset|econnaborted|socket hang up|connection (?:closed|lost|reset|failed)|failed to connect/.test(normalized);
  const speechDirection: VoiceErrorDetails['speechDirection'] = /gemini.*ttsservice|\btts\b|ttsservice|text.to.speech|speech.output|synthesis/.test(normalized)
    ? 'output'
    : /gemini.*sttservice|\bstt\b|sttservice|speech.recognition|speech.to.text|transcription/.test(normalized)
      ? 'input'
      : knownSpeechDirection ?? null;
  const kind: VoiceErrorKind = speechDirection !== null || /cartesia|text.to.speech|tts|speech output|speech recognition|gemini.*(?:stt|tts)|(?:stt|tts).*gemini/.test(normalized)
    ? 'speech'
    : /llm completion timeout|gemini|google.*(model|llm|generation)|model.*(timeout|unavailable)/.test(normalized)
      ? 'model'
      : /timeout|timed out|deadline exceeded/.test(normalized)
        ? 'timeout'
        : retryable ? 'transport' : 'other';
  let description = 'A voice-service error occurred. The live call will remain open while the service recovers.';
  if (kind === 'model') {
    description = 'The assistant model did not respond in time. The live call is still open; please wait or try speaking again. If this repeats, check the firm’s Gemini connection and provider availability.';
  } else if (kind === 'speech') {
    description = speechDirection === 'input'
      ? 'Gemini speech recognition is temporarily unavailable. The live call remains connected, but microphone input may not be transcribed until recognition recovers.'
      : speechDirection === 'output'
        ? 'Gemini speech output is temporarily unavailable. The live call remains connected; local browser speech is being used while Gemini recovers.'
        : 'The speech provider reported a temporary problem. The live call remains connected; check the speech input and output status.';
  } else if (kind === 'timeout') {
    description = 'The assistant took too long to respond. The live call is still open; please wait or try again.';
  } else if (kind === 'transport') {
    description = 'A voice service reported a temporary network issue. The active browser call is being kept open; it will reconnect automatically if the WebSocket actually drops.';
  }
  const fatal = data.fatal === true;
  const hasGeminiProvider = /gemini|google.*(model|llm|generation)/.test(normalized) || knownSpeechDirection !== undefined;
  const code = /llm completion timeout/.test(normalized) ? 'llm_completion_timeout'
    : /unauthorized|forbidden|authentication|api key|credential/.test(normalized) ? 'provider_auth_error'
      : /rate.?limit|too many requests|429|resource.?exhausted|quota exceeded/.test(normalized) ? 'provider_rate_limit'
        : hasGeminiProvider
          ? speechDirection === 'output' ? 'gemini_tts_provider_error'
            : speechDirection === 'input' ? 'gemini_stt_provider_error' : 'gemini_provider_error'
          : /cartesia/.test(normalized) ? 'cartesia_provider_error'
            : speechDirection === 'output' ? 'speech_output_provider_error'
              : speechDirection === 'input' ? 'speech_input_provider_error'
                : /websocket|network|transport|econnreset|econnaborted|socket hang up/.test(normalized) ? 'transport_error'
                  : /timeout|timed out|deadline exceeded/.test(normalized) ? 'provider_timeout'
                    : fatal ? 'fatal_runtime_error' : 'voice_service_error';
  if (fatal) description = 'The voice runtime reported a fatal session error. This test call cannot continue; start a new call after checking the firm’s voice connections.';
  return { message: description, fatal, retryable, kind, speechDirection, code };
}

/** Preserve safe API failure details instead of replacing every token error with one generic message. */
export function getVoiceAuthorizationError(status: number, payload: unknown): string {
  const body = payload && typeof payload === 'object' && !Array.isArray(payload)
    ? payload as Record<string, unknown>
    : {};
  const detail = typeof body.error === 'string' ? body.error.trim()
    : typeof body.message === 'string' ? body.message.trim()
      : '';
  if (status === 401) return 'Your dashboard sign-in has expired. Sign in again, then start the voice test.';
  if (detail) return detail.slice(0, 500);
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


/**
 * Queue client messages until the transport's connect() promise has resolved.
 * A WebSocket's onConnected callback is earlier than Pipecat's send-ready state.
 */
export function createTransportReadyMessageQueue<T>(send: (message: T) => void): {
  enqueue: (message: T) => void;
  markReady: () => void;
} {
  let ready = false;
  const pending: T[] = [];

  return {
    enqueue(message) {
      if (!ready) {
        pending.push(message);
        return;
      }
      send(message);
    },
    markReady() {
      if (ready) return;
      ready = true;
      for (const message of pending.splice(0)) send(message);
    },
  };
}
