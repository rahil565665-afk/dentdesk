/** Pure decision used by the voice transport's disconnect callback. */
export function shouldReportUnexpectedDisconnect(intentionallyEnded: boolean, requestAborted: boolean, sessionFailed: boolean): boolean {
  return !intentionallyEnded && !requestAborted && !sessionFailed;
}

export interface VoiceErrorDetails { message: string; fatal: boolean; }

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
  return { message: description, fatal: data.fatal === true };
}
