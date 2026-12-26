export interface AudioPlaybackFailure {
  kind: 'autoplay-blocked' | 'unsupported-stream' | 'playback-failed';
  errorName: string;
  message: string;
}

/**
 * Convert an actual HTMLMediaElement.play() rejection or media-element error
 * into a safe user-facing explanation.
 *
 * AbortError is expected when a track is replaced or a call is disconnected;
 * it is not a playback failure. Audio-level meter silence is intentionally
 * not considered here because browser/transport meters are not a reliable
 * indication that a person can hear the remote audio.
 */
export function getAudioPlaybackFailure(error: unknown): AudioPlaybackFailure | null {
  const errorName = error && typeof error === 'object' && 'name' in error
    && typeof error.name === 'string'
    ? error.name
    : 'UnknownError';

  if (errorName === 'AbortError') return null;

  if (errorName === 'NotAllowedError' || errorName === 'SecurityError') {
    return {
      kind: 'autoplay-blocked',
      errorName,
      message: 'The browser blocked receptionist audio playback. Click or tap inside the voice tester to allow audio, then retry the call.',
    };
  }

  if (errorName === 'NotSupportedError' || errorName === 'MediaError') {
    return {
      kind: 'unsupported-stream',
      errorName,
      message: 'The browser could not play the incoming receptionist audio stream. End and restart the test call; if it continues, try a supported browser.',
    };
  }

  return {
    kind: 'playback-failed',
    errorName,
    message: 'The browser could not start receptionist audio playback. End and restart the test call.',
  };
}
