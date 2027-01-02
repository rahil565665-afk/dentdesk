import { useEffect, useRef, useState } from 'react';
import { PipecatClient, RTVIEvent } from '@pipecat-ai/client-js';
import { ProtobufFrameSerializer, WebSocketTransport, WavMediaManager } from '@pipecat-ai/websocket-transport';
import { createTextOnlyMediaManager } from './text-only-media-manager.js';
import { api } from './api.js';
import { parseTextTestScript } from './voice-debug.js';
import { AudioLines, Check, CircleStop, Headphones, Mic, MicOff, Phone, ShieldAlert, X } from 'lucide-react';
import type { Company, VoiceStatus } from './types.js';
import {
  buildVoiceResumeMessages,
  createTransportReadyMessageQueue,
  getMicrophoneRecoveryDelayMs,
  getNextIngressMicRecoveryAttempt,
  chooseMicrophoneDeviceId,
  getVoiceTokenRefreshDelayMs,
  VOICE_TOKEN_REFRESH_RETRY_MS,
  getVoiceAuthorizationError,
  getVoiceConnectError,
  getVoiceErrorDetails,
  hasVoiceHeartbeatExpired,
  isFreshVoiceHeartbeatAck,
  MAX_AUTOMATIC_VOICE_RECOVERIES,
  VOICE_HEARTBEAT_INTERVAL_MS,
  VOICE_HEARTBEAT_TIMEOUT_MS,
  VOICE_RESPONSE_WARNING_MS,
  shouldReportUnexpectedDisconnect,
  shouldRecoverFromHeartbeatTimeout,
  shouldRecoverFromFatalVoiceError,
  shouldReleaseMicrophoneAfterGreeting,
  shouldRetryVoiceTokenRefresh,
} from './voice-session.js';
import { getAudioPlaybackFailure } from './voice-audio.js';
import { VoiceAudioPrebuffer } from './voice-audio-prebuffer.js';
import { shouldRenderAssistantOutput } from './voice-transcript.js';

interface Transcript { role: 'assistant' | 'user' | 'system'; text: string; id?: string; }
interface Pending { approvalId: string; summary: string; }
interface VoiceTokenResponse { token: string; expiresInSeconds: number; }

class VoiceTokenHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'VoiceTokenHttpError';
  }
}
interface VoiceDiagnosticRow {
  id: string;
  event_type: string;
  details: Record<string, unknown>;
  created_at: string;
}

// Memory-only cache keeps sensitive intake text across SPA remounts without
// writing caller data to localStorage, sessionStorage, or another browser store.
const transcriptCache = new Map<string, Transcript[]>();

const TURN_RESPONSE_TIMEOUT_MS = VOICE_RESPONSE_WARNING_MS;
const VOICE_CONNECTION_ROLLOVER_MS = 240_000;

function BotAudioOutput({
  client,
  onPlaybackBlocked,
}: {
  client: PipecatClient | null;
  onPlaybackBlocked: (cause: unknown) => void;
}) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const onPlaybackBlockedRef = useRef(onPlaybackBlocked);
  onPlaybackBlockedRef.current = onPlaybackBlocked;

  // Meter readings are not a proof that the user can or cannot hear output.
  // Record only real browser playback and MediaStream track lifecycle events.
  const report = (event: string, details: Record<string, unknown> = {}) => {
    console.info('[CounselDesk voice audio]', {
      event,
      at: new Date().toISOString(),
      ...details,
    });
  };

  // Unlock this audio element during a trusted user gesture before a bot
  // track arrives. This avoids relying on autoplay after asynchronous setup.
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    const unlock = () => {
      void audio.play().catch(() => undefined);
    };
    document.addEventListener('pointerdown', unlock, true);
    document.addEventListener('touchend', unlock, true);
    document.addEventListener('keydown', unlock, true);
    return () => {
      document.removeEventListener('pointerdown', unlock, true);
      document.removeEventListener('touchend', unlock, true);
      document.removeEventListener('keydown', unlock, true);
    };
  }, []);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    let active = true;
    const trackCleanups = new Map<MediaStreamTrack, () => void>();

    const audioState = () => ({
      paused: audio.paused,
      muted: audio.muted,
      volume: audio.volume,
      readyState: audio.readyState,
      networkState: audio.networkState,
      mediaErrorCode: audio.error?.code ?? null,
    });

    const observeTrack = (track: MediaStreamTrack) => {
      if (trackCleanups.has(track)) return;
      const onMute = () => report('remote-track-muted', { kind: track.kind, readyState: track.readyState });
      const onUnmute = () => report('remote-track-unmuted', { kind: track.kind, readyState: track.readyState });
      const onEnded = () => report('remote-track-ended', { kind: track.kind, readyState: track.readyState });
      track.addEventListener('mute', onMute);
      track.addEventListener('unmute', onUnmute);
      track.addEventListener('ended', onEnded);
      trackCleanups.set(track, () => {
        track.removeEventListener('mute', onMute);
        track.removeEventListener('unmute', onUnmute);
        track.removeEventListener('ended', onEnded);
      });
    };

    const play = () => {
      if (!active || !audio.srcObject) return;
      try {
        const playback = audio.play();
        report('play-requested', audioState());
        void playback.then(() => {
          if (active) report('browser-playback-started', audioState());
        }).catch((cause: unknown) => {
          const failure = getAudioPlaybackFailure(cause);
          if (!failure) {
            report('playback-request-aborted', audioState());
            return;
          }
          report('browser-playback-rejected', {
            failure: failure.kind,
            errorName: failure.errorName,
            ...audioState(),
          });
          onPlaybackBlockedRef.current(cause);
        });
      } catch (cause) {
        const failure = getAudioPlaybackFailure(cause);
        if (failure) {
          report('browser-playback-threw', {
            failure: failure.kind,
            errorName: failure.errorName,
            ...audioState(),
          });
          onPlaybackBlockedRef.current(cause);
        }
      }
    };

    const attachTrack = (track: MediaStreamTrack) => {
      if (track.kind !== 'audio' || track.readyState === 'ended') return;
      const existing = audio.srcObject as MediaStream | null;
      if (existing?.getAudioTracks().some((current) => current.id === track.id)) return;
      observeTrack(track);
      audio.srcObject = new MediaStream([track]);
      audio.volume = 1;
      audio.muted = false;
      report('remote-audio-track-attached', {
        kind: track.kind,
        readyState: track.readyState,
        enabled: track.enabled,
        muted: track.muted,
      });
      play();
    };

    const onTrackStarted = (track: MediaStreamTrack, participant?: { local?: boolean }) => {
      if (participant?.local) return;
      attachTrack(track);
    };
    const onTrackStopped = (track: MediaStreamTrack, participant?: { local?: boolean }) => {
      if (participant?.local) return;
      const existing = audio.srcObject as MediaStream | null;
      if (existing?.getAudioTracks().some((current) => current.id === track.id)) {
        report('remote-audio-track-stopped', { kind: track.kind, readyState: track.readyState });
        audio.pause();
        audio.srcObject = null;
      }
    };
    const onPlaying = () => report('audio-element-playing', audioState());
    const onWaiting = () => report('audio-element-waiting', audioState());
    const onAudioError = () => {
      // Detaching a stream while ending a call must not be mistaken for an
      // active playback failure if the browser dispatches a late media event.
      if (!active || !audio.srcObject) return;
      report('audio-element-error', audioState());
      onPlaybackBlockedRef.current({ name: 'NotSupportedError' });
    };

    audio.addEventListener('canplay', play);
    audio.addEventListener('playing', onPlaying);
    audio.addEventListener('waiting', onWaiting);
    audio.addEventListener('error', onAudioError);
    if (client) {
      client.on(RTVIEvent.TrackStarted, onTrackStarted);
      client.on(RTVIEvent.TrackStopped, onTrackStopped);
      const existingBotAudio = client.tracks()?.bot?.audio;
      if (existingBotAudio) attachTrack(existingBotAudio);
    }

    return () => {
      active = false;
      audio.removeEventListener('canplay', play);
      audio.removeEventListener('playing', onPlaying);
      audio.removeEventListener('waiting', onWaiting);
      audio.removeEventListener('error', onAudioError);
      for (const cleanup of trackCleanups.values()) cleanup();
      trackCleanups.clear();
      if (client) {
        client.off(RTVIEvent.TrackStarted, onTrackStarted);
        client.off(RTVIEvent.TrackStopped, onTrackStopped);
      }
      audio.pause();
      audio.srcObject = null;
    };
  }, [client]);

  return <audio ref={audioRef} autoPlay playsInline aria-hidden="true" />;
}

function makeWebSocketUrl(agentUrl: string, tenantId: string, resume = false, textOnly = false, prewarm = false): string {
  const url = new URL(agentUrl, window.location.origin);
  if (url.origin !== window.location.origin || url.pathname !== '/api/voice') {
    throw new Error('The voice runtime must use this application’s Vercel deployment.');
  }
  if (url.protocol === 'https:') url.protocol = 'wss:';
  else if (url.protocol === 'http:') url.protocol = 'ws:';
  else throw new Error('The Vercel voice runtime URL must use HTTP or HTTPS.');
  if (url.searchParams.get('tenant_id') !== tenantId) url.searchParams.set('tenant_id', tenantId);
  if (resume) url.searchParams.set('resume', '1');
  else url.searchParams.delete('resume');
  if (textOnly) url.searchParams.set('text_only', '1');
  else url.searchParams.delete('text_only');
  if (prewarm) url.searchParams.set('prewarm', '1');
  else url.searchParams.delete('prewarm');
  return url.toString();
}
function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    const slice = bytes.subarray(offset, Math.min(bytes.length, offset + 0x8000));
    for (let i = 0; i < slice.length; i++) binary += String.fromCharCode(slice[i] ?? 0);
  }
  return btoa(binary);
}

export function VoiceTester({ tenant }: { tenant: Company }) {
  const [status, setStatus] = useState<VoiceStatus>('idle');
  const [transcript, setTranscriptState] = useState<Transcript[]>(() => transcriptCache.get(tenant.id) ?? []);
  const setTranscript = (update: Transcript[] | ((rows: Transcript[]) => Transcript[])) => {
    setTranscriptState((rows) => {
      const next = typeof update === 'function' ? update(rows) : update;
      transcriptCache.set(tenant.id, next);
      return next;
    });
  };
  const [pending, setPending] = useState<Pending | null>(null);
  const [error, setError] = useState('');
  const [microphoneIssue, setMicrophoneIssue] = useState('');
  const [textOnly, setTextOnly] = useState(false);
  const [prewarming, setPrewarming] = useState(true);
  const [prewarmReady, setPrewarmReady] = useState(false);
  const [textDraft, setTextDraft] = useState('');
  const [textScriptDraft, setTextScriptDraft] = useState('I want to book a consultation.\nCan you check what consultation slots are available next week? Please do not book anything.');
  const [sendingText, setSendingText] = useState(false);
  const [textSmokeRunning, setTextSmokeRunning] = useState(false);
  const [textScriptRunning, setTextScriptRunning] = useState(false);
  const [diagnostics, setDiagnostics] = useState<VoiceDiagnosticRow[]>([]);
  const [diagnosticsLoading, setDiagnosticsLoading] = useState(false);
  const [diagnosticsError, setDiagnosticsError] = useState('');
  const [sttStatus, setSttStatus] = useState<{ provider: string; state: string; errorCode: string | null } | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [audioClient, setAudioClient] = useState<PipecatClient | null>(null);
  const clientRef = useRef<PipecatClient | null>(null);
  const voicePrebufferRef = useRef<VoiceAudioPrebuffer | null>(null);
  const activatePrewarmedSessionRef = useRef<(() => Promise<void>) | null>(null);
  const prewarmStartRequestedRef = useRef(false);
  const prewarmServerReadyRef = useRef(false);
  const prewarmTransportReadyRef = useRef(false);
  const prewarmRetryTimerRef = useRef<number | null>(null);
  const prewarmRetryCountRef = useRef(0);
  const shouldRewarmAfterCallRef = useRef(false);
  const heartbeatRef = useRef<number | null>(null);
  const recoveryTimerRef = useRef<number | null>(null);
  const rolloverTimerRef = useRef<number | null>(null);
  const resumeAckTimerRef = useRef<number | null>(null);
  const reconnectRequestedRef = useRef(false);
  const recoveryAttemptsRef = useRef(0);
  const lastHeartbeatAckRef = useRef(0);
  const lastVoiceActivityRef = useRef(Date.now());
  const heartbeatSequenceRef = useRef(0);
  const lastHeartbeatAckSequenceRef = useRef(0);
  const voiceSessionIdRef = useRef<string | null>(null);
  const speechFailoverNoticeRef = useRef(false);
  const approvalInFlightRef = useRef(false);
  const speechOutputUnavailableRef = useRef(false);
  const pendingGeminiSpeechTextRef = useRef<string[]>([]);
  const pendingRef = useRef<Pending | null>(pending);
  const callLogIdRef = useRef<string | null>(null);
  const voicePhaseRef = useRef<VoiceStatus>('idle');
  const botSpeakingRef = useRef(false);
  const lastBotStoppedSpeakingAtRef = useRef(0);
  const callerInterruptingRef = useRef(false);
  const interruptedAssistantSpeechRef = useRef(false);
  const conversationRef = useRef<Transcript[]>(transcript);
  conversationRef.current = transcript;
  pendingRef.current = pending;
  const runAbortRef = useRef<AbortController | null>(null);
  const startingRef = useRef(false);
  const startGenerationRef = useRef(0);
  const transcriptRef = useRef<HTMLDivElement | null>(null);
  const userDraftRef = useRef(false);
  const lastUserEventRef = useRef<{ text: string; final: boolean; timestamp: string; receivedAt: number } | null>(null);
  const outputSegmentRef = useRef<number | string | null>(null);
  const assistantOutputSeenRef = useRef<Set<string>>(new Set());
  const microphoneStartRequestedRef = useRef(false);
  const microphoneReadyRef = useRef(false);
  const textOnlyRef = useRef(false);
  const serverReadyRef = useRef(false);
  const transportConnectedRef = useRef(false);
  const pendingFunctionCallIdsRef = useRef<Set<string>>(new Set());
  const textScriptRef = useRef<{
    running: boolean;
    messages: string[];
    index: number;
    awaitingAssistantResponse: boolean;
    timeout: number | null;
  }>({ running: false, messages: [], index: -1, awaitingAssistantResponse: false, timeout: null });
  const textSmokeRef = useRef<{
    running: boolean;
    step: number;
    toolRequired: boolean;
    toolSeen: boolean;
    toolSucceeded: boolean;
    toolErrorCode: string | null;
    awaitingAssistantResponse: boolean;
    timeout: number | null;
  }>({
    running: false,
    step: 0,
    toolRequired: false,
    toolSeen: false,
    toolSucceeded: false,
    toolErrorCode: null,
    awaitingAssistantResponse: false,
    timeout: null,
  });
  const endCallTimerRef = useRef<number | null>(null);
  const turnResponseTimerRef = useRef<number | null>(null);
  const voiceTokenRef = useRef<{ token: string; expiresAt: number } | null>(null);
  const microphoneRecoveryActionRef = useRef<(() => void) | null>(null);
  const voiceTokenPromiseRef = useRef<Promise<VoiceTokenResponse> | null>(null);
  const voiceAuthorizationExpiredRef = useRef(false);
  const llmRetryInProgressRef = useRef(false);

  useEffect(() => {
    let active = true;
    setDiagnosticsLoading(true);
    void api.voiceDiagnostics(tenant.id, 100)
      .then(({ events }) => {
        if (active) {
          setDiagnostics(events);
          setDiagnosticsError('');
        }
      })
      .catch((cause: unknown) => {
        if (active) setDiagnosticsError(cause instanceof Error ? cause.message : 'Could not load the firm diagnostic log.');
      })
      .finally(() => {
        if (active) setDiagnosticsLoading(false);
      });
    return () => { active = false; };
  }, [tenant.id]);

  async function refreshDiagnostics() {
    setDiagnosticsLoading(true);
    try {
      const result = await api.voiceDiagnostics(tenant.id, 100);
      setDiagnostics(result.events);
      setDiagnosticsError('');
    } catch (cause) {
      setDiagnosticsError(cause instanceof Error ? cause.message : 'Could not load the firm diagnostic log.');
    } finally {
      setDiagnosticsLoading(false);
    }
  }

  useEffect(() => {
    const onWindowError = () => {
      recordClientDiagnostic('browser_uncaught_error', 'error', { fatal: true });
    };
    const onUnhandledRejection = () => {
      // Persist only a stable error category; rejection messages can contain
      // caller text, provider responses or sensitive request data.
      recordClientDiagnostic('browser_unhandled_rejection', 'warning', { fatal: false });
    };
    window.addEventListener('error', onWindowError);
    window.addEventListener('unhandledrejection', onUnhandledRejection);
    return () => {
      window.removeEventListener('error', onWindowError);
      window.removeEventListener('unhandledrejection', onUnhandledRejection);
    };
  }, [tenant.id]);

  function recordClientDiagnostic(
    code: string,
    severity: 'warning' | 'error' = 'error',
    options: { fatal?: boolean; count?: number; provider?: 'gemini' | 'cartesia' | 'calcom' | 'transport' | 'unknown' } = {},
  ) {
    const sessionId = voiceSessionIdRef.current ?? crypto.randomUUID().replaceAll('-', '').slice(0, 16);
    void api.recordVoiceDiagnostic(tenant.id, {
      sessionId,
      at: new Date().toISOString(),
      stage: 'client_runtime_error',
      severity,
      code: /^[a-z0-9_]{1,64}$/i.test(code) ? code.toLowerCase() : 'client_test_error',
      provider: options.provider ?? 'unknown',
      processor: 'BrowserVoiceClient',
      fatal: options.fatal ?? false,
      count: options.count,
      textOnly: textOnlyRef.current,
    }).then(() => {
      void refreshDiagnostics();
    }).catch((cause: unknown) => {
      const errorName = cause && typeof cause === 'object' && 'name' in cause ? String(cause.name) : 'UnknownError';
      console.warn('[CounselDesk voice diagnostics]', { event: 'client-diagnostic-persistence-failed', errorName });
      setDiagnosticsError('A test error occurred, but its audit record could not be saved. Check the firm Supabase connection.');
    });
  }

  async function fetchVoiceToken(signal: AbortSignal): Promise<VoiceTokenResponse> {
    const startedAt = performance.now();
    console.info('[CounselDesk voice startup]', {
      stage: 'voice-token-request-started',
      at: new Date().toISOString(),
    });
    const requestController = new AbortController();
    let timedOut = false;
    const abortFromCaller = () => requestController.abort();
    if (signal.aborted) requestController.abort();
    else signal.addEventListener('abort', abortFromCaller, { once: true });
    const timeout = window.setTimeout(() => {
      timedOut = true;
      requestController.abort();
    }, 8_000);
    try {
      const response = await fetch(`/api/tenants/${encodeURIComponent(tenant.id)}/voice-token`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
        signal: requestController.signal,
      });
      const payload = await response.json().catch(() => null) as (VoiceTokenResponse & { error?: string; message?: string }) | null;
      if (timedOut) {
        throw new Error('Voice authorization took longer than 8 seconds. Check the dashboard connection and retry.');
      }
      console.info('[CounselDesk voice startup]', {
        stage: 'voice-token-response-received',
        status: response.status,
        elapsedMs: Math.round(performance.now() - startedAt),
        at: new Date().toISOString(),
      });
      if (!response.ok) throw new VoiceTokenHttpError(response.status, getVoiceAuthorizationError(response.status, payload));
      if (!payload || typeof payload.token !== 'string' || !payload.token || !Number.isFinite(payload.expiresInSeconds)) {
        throw new Error('The voice authorization response was invalid. Reload the dashboard and try again.');
      }
      const tokenData: VoiceTokenResponse = { token: payload.token, expiresInSeconds: payload.expiresInSeconds };
      voiceTokenRef.current = {
        token: tokenData.token,
        expiresAt: Date.now() + Math.max(0, tokenData.expiresInSeconds) * 1000,
      };
      voiceAuthorizationExpiredRef.current = false;
      return tokenData;
    } catch (cause) {
      if (timedOut) {
        throw new Error('Voice authorization took longer than 8 seconds. Check the dashboard connection and retry.');
      }
      throw cause;
    } finally {
      window.clearTimeout(timeout);
      signal.removeEventListener('abort', abortFromCaller);
    }
  }

  function getVoiceToken(signal: AbortSignal): Promise<VoiceTokenResponse> {
    const cached = voiceTokenRef.current;
    if (cached && cached.expiresAt > Date.now() + 20_000) {
      return Promise.resolve({
        token: cached.token,
        expiresInSeconds: Math.floor((cached.expiresAt - Date.now()) / 1000),
      });
    }
    if (!voiceTokenPromiseRef.current) {
      const request = fetchVoiceToken(signal);
      voiceTokenPromiseRef.current = request;
      void request.finally(() => {
        if (voiceTokenPromiseRef.current === request) voiceTokenPromiseRef.current = null;
      }).catch(() => {});
    }
    return voiceTokenPromiseRef.current;
  }

  useEffect(() => { transcriptRef.current?.scrollTo({ top: transcriptRef.current.scrollHeight, behavior: 'smooth' }); }, [transcript]);
  // Warm the shared Python function as soon as the voice screen is opened.
  // This is non-blocking; Start no longer waits on an extra health request.
  useEffect(() => {
    const healthController = new AbortController();
    const tokenController = new AbortController();
    let cancelled = false;
    let refreshTimer: number | null = null;
    let healthReady = false;
    let tokenReady = false;
    prewarmStartRequestedRef.current = false;
    const maybeStartPrewarm = () => {
      if (
        cancelled
        || !healthReady
        || !tokenReady
        || prewarmStartRequestedRef.current
        || clientRef.current
        || startingRef.current
      ) return;
      prewarmStartRequestedRef.current = true;
      setPrewarming(true);
      void start({ prewarm: true });
    };
    const timeout = window.setTimeout(() => healthController.abort(), 10_000);
    // Warm the actual Python voice function and establish an authenticated,
    // idle Pipecat session while this screen is open. No mic is opened yet.
    const healthStartedAt = performance.now();
    void fetch('/api/voice', {
      method: 'GET',
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
      signal: healthController.signal,
    }).then((response) => {
      console.info('[CounselDesk voice startup]', {
        stage: 'runtime-health-warmup-complete',
        status: response.status,
        elapsedMs: Math.round(performance.now() - healthStartedAt),
        at: new Date().toISOString(),
      });
      if (!response.ok) throw new Error(`Voice runtime warm-up failed (HTTP ${response.status})`);
      healthReady = true;
      maybeStartPrewarm();
    }).catch(() => {
      if (!cancelled) {
        setPrewarming(false);
        setError('The voice runtime could not be prepared in the background. You can still start a fresh voice test.');
      }
    }).finally(() => window.clearTimeout(timeout));

    const scheduleRefresh = (delayMs: number) => {
      if (cancelled) return;
      if (refreshTimer !== null) window.clearTimeout(refreshTimer);
      refreshTimer = window.setTimeout(() => {
        refreshTimer = null;
        void fetchVoiceToken(tokenController.signal)
          .then(() => {
            const expiresAt = voiceTokenRef.current?.expiresAt ?? Date.now() + 60_000;
            scheduleRefresh(getVoiceTokenRefreshDelayMs(expiresAt));
          })
          .catch((cause: unknown) => {
            if (cause instanceof VoiceTokenHttpError && !shouldRetryVoiceTokenRefresh(cause.status)) {
              voiceAuthorizationExpiredRef.current = true;
              console.warn('[CounselDesk voice authorization]', {
                event: 'dashboard-session-expired',
                status: cause.status,
                at: new Date().toISOString(),
              });
              setError(cause.message);
              return;
            }
            scheduleRefresh(VOICE_TOKEN_REFRESH_RETRY_MS);
          });
      }, Math.max(1_000, delayMs));
    };

    // The short-lived token remains in memory only. Keep renewing it while the
    // dashboard is open, 30 seconds before expiry, with a slow retry on errors.
    void getVoiceToken(tokenController.signal).then(() => {
      const expiresAt = voiceTokenRef.current?.expiresAt ?? Date.now() + 60_000;
      scheduleRefresh(getVoiceTokenRefreshDelayMs(expiresAt));
      tokenReady = true;
      maybeStartPrewarm();
    }).catch((cause: unknown) => {
      setPrewarming(false);
      if (cause instanceof VoiceTokenHttpError && !shouldRetryVoiceTokenRefresh(cause.status)) {
        voiceAuthorizationExpiredRef.current = true;
        setError(cause.message);
        return;
      }
      scheduleRefresh(VOICE_TOKEN_REFRESH_RETRY_MS);
    });

    return () => {
      cancelled = true;
      if (refreshTimer !== null) window.clearTimeout(refreshTimer);
      if (prewarmRetryTimerRef.current !== null) window.clearTimeout(prewarmRetryTimerRef.current);
      prewarmRetryTimerRef.current = null;
      window.clearTimeout(timeout);
      healthController.abort();
      tokenController.abort();
    };
  }, [tenant.id]);

  useEffect(() => {
    if (status === 'idle' || status === 'disconnected' || status === 'error') return;
    const timer = window.setInterval(() => setElapsed((value) => value + 1), 1000);
    return () => window.clearInterval(timer);
  }, [status]);
  useEffect(() => () => {
    runAbortRef.current?.abort();
    if (heartbeatRef.current !== null) window.clearInterval(heartbeatRef.current);
    if (endCallTimerRef.current !== null) window.clearTimeout(endCallTimerRef.current);
    if (turnResponseTimerRef.current !== null) window.clearTimeout(turnResponseTimerRef.current);
    if (recoveryTimerRef.current !== null) window.clearTimeout(recoveryTimerRef.current);
    if (rolloverTimerRef.current !== null) window.clearTimeout(rolloverTimerRef.current);
    if (resumeAckTimerRef.current !== null) window.clearTimeout(resumeAckTimerRef.current);
    const client = clientRef.current;
    clientRef.current = null;
    const prebuffer = voicePrebufferRef.current;
    voicePrebufferRef.current = null;
    if (prebuffer) void prebuffer.stop();
    if (client) void client.disconnect().catch(() => {});
  }, []);

  function appendTranscript(item: Transcript) {
    const nextRows = [...conversationRef.current, item];
    conversationRef.current = nextRows;
    setTranscript(nextRows);
  }

  function stopTextScript(message: string, failed = false) {
    const script = textScriptRef.current;
    if (script.timeout !== null) window.clearTimeout(script.timeout);
    const completedTurns = Math.max(0, script.index + 1);
    textScriptRef.current = { running: false, messages: [], index: -1, awaitingAssistantResponse: false, timeout: null };
    setTextScriptRunning(false);
    appendTranscript({ role: 'system', text: message });
    if (failed) {
      setError(message);
      recordClientDiagnostic('text_script_failed', 'error', { fatal: false, count: completedTurns });
    }
    voicePhaseRef.current = 'listening';
    setStatus('listening');
  }

  function advanceTextScript() {
    const script = textScriptRef.current;
    if (!script.running) return;
    if (script.timeout !== null) window.clearTimeout(script.timeout);
    script.timeout = null;
    const nextIndex = script.index + 1;
    if (nextIndex >= script.messages.length) {
      stopTextScript(`Custom text test passed: all ${script.messages.length} caller turns received a completed assistant response.`);
      return;
    }
    const client = clientRef.current;
    if (!client || !textOnlyRef.current || !serverReadyRef.current) {
      stopTextScript('Custom text test stopped because the text-only receptionist session disconnected.', true);
      return;
    }
    script.index = nextIndex;
    script.awaitingAssistantResponse = true;
    const message = script.messages[nextIndex]!;
    appendTranscript({ role: 'system', text: `Custom test turn ${nextIndex + 1}/${script.messages.length}.` });
    appendTranscript({ role: 'user', text: message });
    script.timeout = window.setTimeout(() => {
      stopTextScript(`Custom text test timed out waiting for the assistant response on turn ${nextIndex + 1}.`, true);
    }, 45_000);
    voicePhaseRef.current = 'processing';
    setStatus('processing');
    try {
      client.sendClientMessage('repair.text.input', {
        inputId: crypto.randomUUID(),
        text: message,
      });
    } catch {
      stopTextScript(`Custom text test could not send caller turn ${nextIndex + 1}.`, true);
    }
  }

  function runCustomTextScript() {
    if (!textOnlyRef.current || !serverReadyRef.current || !clientRef.current
      || textScriptRef.current.running || textSmokeRef.current.running
      || pendingFunctionCallIdsRef.current.size > 0 || sendingText) return;
    const parsed = parseTextTestScript(textScriptDraft);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    setError('');
    textScriptRef.current = { running: true, messages: parsed.messages, index: -1, awaitingAssistantResponse: false, timeout: null };
    setTextScriptRunning(true);
    advanceTextScript();
  }

  function handleUserTranscript(data: { text: string; final: boolean; timestamp?: string }, sessionClient: PipecatClient | null) {
    // Text-only caller turns are appended synchronously by sendTextMessage /
    // advanceTextSmoke. Ignore the later server echo to avoid duplicate or
    // out-of-order caller messages after the assistant has already answered.
    if (textOnlyRef.current) return;
    lastVoiceActivityRef.current = Date.now();
    const text = data.text?.trim() ?? '';
    if (!text) return;
    const timestamp = data.timestamp ?? '';
    const now = Date.now();
    const previous = lastUserEventRef.current;
    if (previous && previous.text === text && previous.final === data.final
      && ((timestamp && previous.timestamp === timestamp) || now - previous.receivedAt < 1_500)) return;
    lastUserEventRef.current = { text, final: data.final, timestamp, receivedAt: now };
    if (data.final) {
      clearTurnResponseTimer();
      turnResponseTimerRef.current = window.setTimeout(() => {
        turnResponseTimerRef.current = null;
        if (clientRef.current !== sessionClient) return;
        console.warn('[CounselDesk voice turns]', {
          event: 'assistant-response-watchdog-fired',
          sessionId: voiceSessionIdRef.current ?? 'unavailable',
          timeoutMs: TURN_RESPONSE_TIMEOUT_MS,
          phase: voicePhaseRef.current,
          approvalPending: Boolean(pendingRef.current),
          at: new Date().toISOString(),
        });
        // This is a UI watchdog only. The server may still be generating or
        // completing a tool call, so never mark the microphone as ready for a
        // new user turn or encourage the caller to repeat a request here.
        setError('The receptionist is still processing your request. Please keep the microphone open and wait for the reply; repeating the request now could create a duplicate action.');
      }, TURN_RESPONSE_TIMEOUT_MS);
    }
    const replaceDraft = userDraftRef.current;
    userDraftRef.current = !data.final;
    const currentRows = conversationRef.current;
    const last = currentRows[currentRows.length - 1];
    const nextRows = replaceDraft && last?.role === 'user'
      ? [...currentRows.slice(0, -1), { role: 'user' as const, text }]
      : [...currentRows, { role: 'user' as const, text }];
    conversationRef.current = nextRows;
    setTranscript(nextRows);
  }

  const textSmokePrompts = [
    "I want to book a consultation.",
    "Before giving my details, can you check what consultation slots are available next week? Please do not book anything.",
    "Please check those available consultation slots again. Do not book anything.",
  ];

  function stopTextSmoke(message: string, failed = false) {
    const smoke = textSmokeRef.current;
    if (smoke.timeout !== null) window.clearTimeout(smoke.timeout);
    textSmokeRef.current = {
      running: false,
      step: smoke.step,
      toolRequired: false,
      toolSeen: false,
      toolSucceeded: false,
      toolErrorCode: null,
      awaitingAssistantResponse: false,
      timeout: null,
    };
    appendTranscript({ role: "system", text: message });
    setTextSmokeRunning(false);
    if (failed) {
      setError(message);
      recordClientDiagnostic('text_smoke_failed', 'error', { fatal: false, count: Math.max(0, smoke.step + 1) });
    }
    voicePhaseRef.current = "listening";
    setStatus("listening");
  }

  function advanceTextSmoke() {
    const smoke = textSmokeRef.current;
    if (!smoke.running) return;
    if (smoke.timeout !== null) window.clearTimeout(smoke.timeout);
    const nextStep = smoke.step + 1;
    if (nextStep >= textSmokePrompts.length) {
      stopTextSmoke("Text-only smoke test passed: direct booking intent, next-week availability, and a repeated availability check all received assistant responses. No booking or calendar change was requested.");
      return;
    }
    smoke.step = nextStep;
    smoke.toolRequired = nextStep > 0;
    smoke.toolSeen = false;
    smoke.toolSucceeded = false;
    smoke.toolErrorCode = null;
    smoke.awaitingAssistantResponse = true;
    const client = clientRef.current;
    if (!client || !textOnlyRef.current) {
      stopTextSmoke("Text-only smoke test stopped because the receptionist connection ended.", true);
      return;
    }
    const stepLabel = nextStep === 0 ? "direct booking intent" : nextStep === 1 ? "next-week calendar lookup" : "repeat calendar lookup";
    appendTranscript({
      role: "system",
      text: "Smoke test step " + (nextStep + 1) + "/" + textSmokePrompts.length + ": " + stepLabel + ".",
    });
    smoke.timeout = window.setTimeout(() => {
      stopTextSmoke(
        smoke.toolRequired && !smoke.toolSeen
          ? "Smoke test step " + (nextStep + 1) + " timed out before the calendar tool reported a result."
          : smoke.toolRequired && !smoke.toolSucceeded
            ? "Smoke test step " + (nextStep + 1) + " failed because the calendar lookup was not verified (" + (smoke.toolErrorCode ?? "calendar_unverified") + ")."
            : "Smoke test step " + (nextStep + 1) + " timed out while waiting for the assistant response.",
        true,
      );
    }, 30_000);
    setStatus("processing");
    // Render the caller turn before sending it. The server's RTVI user-input
    // echo can arrive after the assistant response, so the UI must not depend
    // on that asynchronous echo for transcript ordering.
    appendTranscript({ role: "user", text: textSmokePrompts[nextStep] });
    client.sendClientMessage("repair.text.smoke.step.started", {
      step: nextStep + 1,
      label: stepLabel,
    });
    console.info("[CounselDesk text smoke]", {
      event: "step-sent",
      sessionId: voiceSessionIdRef.current ?? "unavailable",
      step: nextStep + 1,
      at: new Date().toISOString(),
    });
    const inputId = crypto.randomUUID();
    try {
      client.sendClientMessage("repair.text.input", {
        inputId,
        text: textSmokePrompts[nextStep],
      });
    } catch {
      stopTextSmoke("Smoke test step " + (nextStep + 1) + " could not queue its typed caller message.", true);
    }
  }

  function runTextSmokeTest() {
    if (!textOnlyRef.current || !serverReadyRef.current || !clientRef.current
      || textSmokeRef.current.running || textScriptRef.current.running
      || pendingFunctionCallIdsRef.current.size > 0) return;
    textSmokeRef.current = {
      running: true,
      step: -1,
      toolRequired: false,
      toolSeen: false,
      toolSucceeded: false,
      toolErrorCode: null,
      awaitingAssistantResponse: false,
      timeout: null,
    };
    setError("");
    setTextSmokeRunning(true);
    advanceTextSmoke();
  }

  async function sendTextMessage() {
    const client = clientRef.current;
    const content = textDraft.trim();
    if (!client || !textOnlyRef.current || !serverReadyRef.current || pendingFunctionCallIdsRef.current.size > 0 || !content || sendingText || textSmokeRef.current.running || textScriptRef.current.running) return;
    setSendingText(true);
    setTextDraft("");
    setError("");
    appendTranscript({ role: "user", text: content });
    try {
      client.sendClientMessage("repair.text.input", {
        inputId: crypto.randomUUID(),
        text: content,
      });
      voicePhaseRef.current = "processing";
      setStatus("processing");
    } catch {
      setTranscript((rows) => {
        const last = rows[rows.length - 1];
        return last?.role === "user" && last.text === content ? rows.slice(0, -1) : rows;
      });
      setTextDraft(content);
      setError("The typed message could not be sent. Check the text-only session and try again.");
      recordClientDiagnostic('text_input_send_failed', 'error', { fatal: false });
    } finally {
      setSendingText(false);
    }
  }

  function appendUnavailableGeminiText() {
    const text = pendingGeminiSpeechTextRef.current.join('').trim();
    pendingGeminiSpeechTextRef.current = [];
    if (!text) return;
    setTranscript((rows) => {
      const last = rows[rows.length - 1];
      if (last?.role === 'assistant') {
        const alreadySeparated = last.text.endsWith(' ') || last.text.endsWith('\n') || last.text.endsWith('\t');
        const startsWithPunctuation = ',.;:!?)]'.includes(text[0] ?? '');
        const separator = last.text && !alreadySeparated && !startsWithPunctuation ? ' ' : '';
        return [...rows.slice(0, -1), { role: 'assistant', text: last.text + separator + text }];
      }
      return [...rows, { role: 'assistant', text }];
    });
  }

  function consumeGeminiSpeechText(spokenText: string) {
    if (!spokenText.trim() || pendingGeminiSpeechTextRef.current.length === 0) return;
    const pendingText = pendingGeminiSpeechTextRef.current.join('');
    const index = pendingText.indexOf(spokenText);
    if (index >= 0) {
      const remaining = pendingText.slice(index + spokenText.length);
      pendingGeminiSpeechTextRef.current = remaining ? [remaining] : [];
      return;
    }
    const normalizedPending = pendingText.split(/\s+/).filter(Boolean).join(' ');
    const normalizedSpoken = spokenText.split(/\s+/).filter(Boolean).join(' ');
    if (normalizedPending === normalizedSpoken) pendingGeminiSpeechTextRef.current = [];
  }

  function clearTurnResponseTimer() {
    if (turnResponseTimerRef.current !== null) window.clearTimeout(turnResponseTimerRef.current);
    turnResponseTimerRef.current = null;
  }

  async function start(options: { resume?: boolean; textOnly?: boolean; prewarm?: boolean } = {}) {
    if (startingRef.current || clientRef.current) return;
    if (prewarmRetryTimerRef.current !== null) window.clearTimeout(prewarmRetryTimerRef.current);
    prewarmRetryTimerRef.current = null;
    const selectedTextOnly = options.textOnly ?? textOnlyRef.current;
    const prewarmSession = options.prewarm === true && !selectedTextOnly;
    let prewarmActivated = false;
    activatePrewarmedSessionRef.current = null;
    prewarmServerReadyRef.current = false;
    prewarmTransportReadyRef.current = false;
    setPrewarming(prewarmSession);
    setPrewarmReady(false);
    textOnlyRef.current = selectedTextOnly;
    setTextOnly(selectedTextOnly);
    setTextSmokeRunning(false);
    if (textSmokeRef.current.timeout !== null) window.clearTimeout(textSmokeRef.current.timeout);
    textSmokeRef.current = { running: false, step: 0, toolRequired: false, toolSeen: false, toolSucceeded: false, toolErrorCode: null, awaitingAssistantResponse: false, timeout: null };
    if (textScriptRef.current.timeout !== null) window.clearTimeout(textScriptRef.current.timeout);
    textScriptRef.current = { running: false, messages: [], index: -1, awaitingAssistantResponse: false, timeout: null };
    setTextScriptRunning(false);
    pendingFunctionCallIdsRef.current.clear();
    const runId = ++startGenerationRef.current;
    const resumeMessages = options.resume
      ? buildVoiceResumeMessages(
        userDraftRef.current && conversationRef.current[conversationRef.current.length - 1]?.role === 'user'
          ? conversationRef.current.slice(0, -1)
          : conversationRef.current,
      )
      : [];
    const resumeSession = options.resume === true && resumeMessages.length > 0;
    const greetingGateRequired = !selectedTextOnly && !resumeSession;
    const repeatInterruptedAssistantSpeech = resumeSession
      && interruptedAssistantSpeechRef.current
      && !selectedTextOnly;
    clearTurnResponseTimer();
    if (recoveryTimerRef.current !== null) window.clearTimeout(recoveryTimerRef.current);
    recoveryTimerRef.current = null;
    if (rolloverTimerRef.current !== null) window.clearTimeout(rolloverTimerRef.current);
    rolloverTimerRef.current = null;
    if (resumeAckTimerRef.current !== null) window.clearTimeout(resumeAckTimerRef.current);
    resumeAckTimerRef.current = null;
    reconnectRequestedRef.current = false;
    voiceSessionIdRef.current = null;
    speechFailoverNoticeRef.current = false;
    approvalInFlightRef.current = false;
    speechOutputUnavailableRef.current = false;
    serverReadyRef.current = false;
    transportConnectedRef.current = false;
    setSttStatus(null);
    setError('');
    if (!resumeSession) {
      setTranscript([]);
      conversationRef.current = [];
      setElapsed(0);
      callLogIdRef.current = null;
      recoveryAttemptsRef.current = 0;
    }
    setPending(null);
    pendingRef.current = null;
    voicePhaseRef.current = prewarmSession ? 'idle' : 'connecting';
    setStatus(prewarmSession ? 'idle' : 'connecting');
    botSpeakingRef.current = false;
    callerInterruptingRef.current = false;
    userDraftRef.current = false;
    lastUserEventRef.current = null;
    outputSegmentRef.current = null;
    assistantOutputSeenRef.current.clear();
    microphoneStartRequestedRef.current = false;
    microphoneReadyRef.current = false;
    setMicrophoneIssue('');
    if (endCallTimerRef.current !== null) window.clearTimeout(endCallTimerRef.current);
    endCallTimerRef.current = null;
    if (!tenant.agentUrl?.trim()) {
      setPrewarming(false);
      setError('The shared Vercel voice runtime URL is missing for this firm. Reload the firm workspace and try again.');
      setStatus('error');
      return;
    }
    if (!prewarmSession) prewarmStartRequestedRef.current = true;
    startingRef.current = true;
    const runController = new AbortController();
    let prewarmClient: PipecatClient | null = null;
    let prewarmGreetingGuardTimer: number | null = null;
    let prewarmRefreshTimer: number | null = null;
    const clearPrewarmRefreshTimer = () => {
      if (prewarmRefreshTimer !== null) window.clearTimeout(prewarmRefreshTimer);
      prewarmRefreshTimer = null;
    };
    const schedulePrewarmRefresh = () => {
      if (!prewarmSession || prewarmActivated || runController.signal.aborted) return;
      clearPrewarmRefreshTimer();
      // Refresh before the server expires an unused prewarm at 90 seconds.
      prewarmRefreshTimer = window.setTimeout(() => {
        prewarmRefreshTimer = null;
        const currentClient = prewarmClient;
        if (
          prewarmActivated
          || runController.signal.aborted
          || !currentClient
          || currentClient !== clientRef.current
        ) return;
        console.info('[CounselDesk voice startup]', {
          stage: 'idle-prewarm-proactive-refresh',
          at: new Date().toISOString(),
        });
        void currentClient.disconnect().catch(() => {});
      }, 65_000);
    };
    runController.signal.addEventListener('abort', () => {
      if (prewarmGreetingGuardTimer !== null) window.clearTimeout(prewarmGreetingGuardTimer);
      prewarmGreetingGuardTimer = null;
      clearPrewarmRefreshTimer();
    }, { once: true });
    let microphoneRecoveryAttempts = 0;
    let microphoneRecoveryTimer: number | null = null;
    let ingressMicRestartAttempts = 0;
    let microphoneReacquireInProgress = false;
    let microphoneReacquireGuardTimer: number | null = null;
    let intentionalEnd = false;
    let sessionFailed = false;
    let websocketConnectAttempted = false;
    runAbortRef.current = runController;
    try {
      const websocketUrl = makeWebSocketUrl(tenant.agentUrl.trim(), tenant.id, resumeSession, selectedTextOnly, prewarmSession);
      const startupStartedAt = performance.now();
      let clientForStartupMetrics: PipecatClient | null = null;
      const startupMetricQueue = createTransportReadyMessageQueue((metric: { stage: string; elapsedMs: number }) => {
        if (!clientForStartupMetrics) return;
        try {
          clientForStartupMetrics.sendClientMessage('repair.client.startup.metric', metric);
        } catch (cause) {
          // Telemetry is best-effort. A metric must never fail an otherwise healthy voice session.
          const errorName = cause && typeof cause === 'object' && 'name' in cause
            ? String(cause.name)
            : 'UnknownError';
          console.warn('[CounselDesk voice startup]', {
            stage: 'startup-metric-send-failed',
            metricStage: metric.stage,
            errorName,
            at: new Date().toISOString(),
          });
        }
      });
      const recordStartupMetric = (stage: string) => {
        const metric = { stage, elapsedMs: Math.max(0, Math.round(performance.now() - startupStartedAt)) };
        console.info('[CounselDesk voice startup]', { ...metric, at: new Date().toISOString() });
        startupMetricQueue.enqueue(metric);
      };
      console.info('[CounselDesk voice startup]', { stage: 'start-requested', mode: selectedTextOnly ? 'text-only' : 'voice', at: new Date().toISOString() });
      const logStartup = (stage: string) => {
        console.info('[CounselDesk voice startup]', {
          stage,
          elapsedMs: Math.round(performance.now() - startupStartedAt),
          at: new Date().toISOString(),
        });
      };
      let firstAssistantOutputLogged = false;
      let firstAssistantTextLogged = false;
      let firstAssistantSpeechLogged = false;

      // Create and initialize the media manager directly from the Start gesture.
      // This opens/resumes the browser AudioContext before network awaits, avoiding
      // autoplay policies that can otherwise leave incoming TTS silent.
      let requestMicrophoneStart: (() => void) | null = null;
      let scheduleMicrophoneRecovery: (() => void) | null = null;
      let reacquireMicrophoneInput: ((reason: string, attempt: number) => Promise<void>) | null = null;
      let restartMicrophoneForIngressStall: (() => void) | null = null;
      let maybeStartMicrophoneAfterGreeting: (() => void) | null = null;
      let prewarmGreetingDispatched = false;
      let prewarmGreetingPlaybackStopped = false;
      let prewarmGreetingMicReleased = false;
      let browserAudioReady = false;
      let voiceTransportConnected = false;
      let prebufferStartPromise: Promise<void> | null = null;
      let startupPrebufferFlushed = selectedTextOnly || prewarmSession;
      let startupPrebufferFinished = selectedTextOnly || prewarmSession;
      let startupPrebufferNextSequence = 0;
      let finishStartupPrebuffer: (() => void) | null = null;
      const browserMediaManager = selectedTextOnly
        ? createTextOnlyMediaManager()
        : new WavMediaManager(512, 16_000);

      // Capture the caller as soon as Start is clicked. The short speech-focused
      // PCM buffer is sent through the authenticated Vercel socket after connect,
      // then the regular Pipecat microphone stream takes over.
      if (!selectedTextOnly && !prewarmSession && !greetingGateRequired) {
        const prebuffer = new VoiceAudioPrebuffer({
          maxBufferSeconds: 8,
          onOverflow: (droppedSeconds) => {
            console.warn('[CounselDesk voice startup]', {
              event: 'microphone-prebuffer-overflow',
              droppedSeconds: Math.round(droppedSeconds * 100) / 100,
              at: new Date().toISOString(),
            });
          },
        });
        voicePrebufferRef.current = prebuffer;
        prebufferStartPromise = prebuffer.start(runController.signal);
        void prebufferStartPromise.then(() => {
          if (voicePrebufferRef.current !== prebuffer || runController.signal.aborted) return;
          recordStartupMetric('microphone_prebuffer_ready');
        }).catch((cause: unknown) => {
          if (runController.signal.aborted) return;
          const name = cause && typeof cause === 'object' && 'name' in cause ? String(cause.name) : 'UnknownError';
          console.warn('[CounselDesk voice startup]', { stage: 'microphone-prebuffer-failed', errorName: name });
          setMicrophoneIssue(cause instanceof Error ? cause.message : 'The microphone could not be started.');
        });
      }
      const client = new PipecatClient({
        transport: new WebSocketTransport({
          serializer: new ProtobufFrameSerializer(),
          recorderSampleRate: 16000,
          playerSampleRate: 24000,
          mediaManager: browserMediaManager as never,
        }),
        // Connect the WebSocket and start the bot's audio player without waiting
        // for microphone permission; enable the mic from onConnected afterwards.
        enableMic: false,
        enableCam: false,
        callbacks: {
          onTransportStateChanged: (transportState) => {
            console.info('[CounselDesk voice transport]', { event: 'state-changed', state: transportState, elapsedMs: Math.round(performance.now() - startupStartedAt), at: new Date().toISOString() });
            if (prewarmSession) return;
            if (transportState === 'connecting' || transportState === 'connected' || transportState === 'authenticating') setStatus('connecting');
            else if (transportState === 'ready') {
              // WebSocket ready only means the transport can send RTVI messages.
              // Typed input must remain disabled until the server confirms bot-ready.
              const ready = selectedTextOnly ? serverReadyRef.current : microphoneReadyRef.current;
              voicePhaseRef.current = ready ? 'listening' : 'connecting';
              setStatus(ready ? 'listening' : 'connecting');
            }
          },
          onConnected: () => {
            transportConnectedRef.current = true;
            voiceTransportConnected = true;
            logStartup('websocket-connected');
            // The socket is open, but Pipecat may still be completing its ready handshake.
            // Keep diagnostics queued until await client.connect() has resolved.
            recordStartupMetric('websocket_connected');
            if (prewarmSession) return;
            if (selectedTextOnly) {
              voicePhaseRef.current = 'connecting';
              setStatus('connecting');
              console.info('[CounselDesk voice devices]', { event: 'microphone-not-requested-text-mode', at: new Date().toISOString() });
              return;
            }
            setStatus('connecting');
            startMicrophoneCapture();
          },
          onDisconnected: () => {
            if (prewarmGreetingGuardTimer !== null) window.clearTimeout(prewarmGreetingGuardTimer);
            prewarmGreetingGuardTimer = null;
            if (clientRef.current === client) microphoneRecoveryActionRef.current = null;
            // Ignore a late disconnect callback from a prior call after a new call has started.
            if (clientRef.current !== client) return;
            clearPrewarmRefreshTimer();
            console.warn('[CounselDesk voice transport]', {
              event: 'transport-disconnected',
              sessionId: voiceSessionIdRef.current ?? 'unavailable',
              sessionAgeMs: Math.round(performance.now() - startupStartedAt),
              phase: voicePhaseRef.current,
              recoveryAttempt: recoveryAttemptsRef.current,
              approvalPending: Boolean(pendingRef.current) || approvalInFlightRef.current,
              lastHeartbeatAckAgeMs: Math.max(0, Date.now() - lastHeartbeatAckRef.current),
              lastHeartbeatAckSequence: lastHeartbeatAckSequenceRef.current,
              lastHeartbeatSentSequence: heartbeatSequenceRef.current,
              lastVoiceActivityAgeMs: Math.max(0, Date.now() - lastVoiceActivityRef.current),
              at: new Date().toISOString(),
            });
            if (microphoneRecoveryTimer !== null) window.clearTimeout(microphoneRecoveryTimer);
            microphoneRecoveryTimer = null;
            if (microphoneReacquireGuardTimer !== null) window.clearTimeout(microphoneReacquireGuardTimer);
            microphoneReacquireGuardTimer = null;
            microphoneReacquireInProgress = false;
            if (heartbeatRef.current !== null) window.clearInterval(heartbeatRef.current);
            heartbeatRef.current = null;
            if (rolloverTimerRef.current !== null) window.clearTimeout(rolloverTimerRef.current);
            rolloverTimerRef.current = null;
            if (resumeAckTimerRef.current !== null) window.clearTimeout(resumeAckTimerRef.current);
            resumeAckTimerRef.current = null;
            clientRef.current = null;
            const stoppedPrebuffer = voicePrebufferRef.current;
            voicePrebufferRef.current = null;
            if (stoppedPrebuffer) void stoppedPrebuffer.stop();
            microphoneReadyRef.current = false;
            serverReadyRef.current = false;
            setAudioClient(null);
            const wasIntentionalEnd = intentionalEnd;
            intentionalEnd = false;
            if (!wasIntentionalEnd
              && !runController.signal.aborted
              && !sessionFailed
              && !pendingRef.current
              && !approvalInFlightRef.current
              && !selectedTextOnly
              && botSpeakingRef.current
              && !callerInterruptingRef.current) {
              interruptedAssistantSpeechRef.current = true;
              console.warn('[CounselDesk voice transcript]', {
                event: 'assistant-speech-interrupted-by-transport',
                sessionId: voiceSessionIdRef.current ?? 'unavailable',
                at: new Date().toISOString(),
              });
            }
            if (endCallTimerRef.current !== null) window.clearTimeout(endCallTimerRef.current);
            endCallTimerRef.current = null;
            clearTurnResponseTimer();
            if (prewarmSession && !prewarmActivated && !wasIntentionalEnd && !sessionFailed && !runController.signal.aborted) {
              runController.abort();
              if (runAbortRef.current === runController) runAbortRef.current = null;
              if (clientRef.current === client) clientRef.current = null;
              startingRef.current = false;
              activatePrewarmedSessionRef.current = null;
              prewarmServerReadyRef.current = false;
              prewarmTransportReadyRef.current = false;
              setAudioClient(null);
              serverReadyRef.current = false;
              transportConnectedRef.current = false;
              if (heartbeatRef.current !== null) window.clearInterval(heartbeatRef.current);
              heartbeatRef.current = null;
              if (rolloverTimerRef.current !== null) window.clearTimeout(rolloverTimerRef.current);
              rolloverTimerRef.current = null;
              setPrewarmReady(false);
              voicePhaseRef.current = 'idle';
              setStatus('idle');
              if (prewarmRetryCountRef.current < 2) {
                prewarmRetryCountRef.current += 1;
                setPrewarming(true);
                setError('');
                const retryDelayMs = 250 * prewarmRetryCountRef.current;
                console.info('[CounselDesk voice startup]', {
                  stage: 'idle-prewarm-refresh-scheduled',
                  attempt: prewarmRetryCountRef.current,
                  delayMs: retryDelayMs,
                  at: new Date().toISOString(),
                });
                prewarmRetryTimerRef.current = window.setTimeout(() => {
                  prewarmRetryTimerRef.current = null;
                  if (!clientRef.current && !startingRef.current && !runAbortRef.current) {
                    void start({ prewarm: true });
                  }
                }, retryDelayMs);
              } else {
                setPrewarming(false);
                setError('The background voice session could not be refreshed. Start the voice test to reconnect.');
              }
              return;
            }
            const shouldRecover = reconnectRequestedRef.current
              || shouldReportUnexpectedDisconnect(wasIntentionalEnd, runController.signal.aborted, sessionFailed);
            const canRecover = shouldRecover && !runController.signal.aborted && !sessionFailed;
            if (shouldRecover) {
              recordClientDiagnostic('voice_transport_disconnected', 'warning', { provider: 'transport' });
            }
            reconnectRequestedRef.current = false;
            if (canRecover && voiceAuthorizationExpiredRef.current) {
              setError('Your dashboard sign-in has expired. The current voice connection cannot be reconnected; sign in again before starting another call.');
              voicePhaseRef.current = 'error';
              setStatus('error');
              return;
            }
            if (canRecover) {
              // A transport disconnect is definitive: abandon the previous start/connect
              // promise so it cannot hold the start lock during a long WebSocket close.
              // The generation guard below prevents its eventual finally block from
              // clearing the lock belonging to the replacement session.
              runController.abort();
              if (runAbortRef.current === runController) runAbortRef.current = null;
              if (startGenerationRef.current === runId) startingRef.current = false;
              // Recover from drops during listening, caller processing, or assistant
              // speech. The resumed session restores bounded text context only.
              // A pending approval is deliberately a hard stop: never replay it.
              if (pendingRef.current || approvalInFlightRef.current) {
                setError(approvalInFlightRef.current
                  ? 'The connection ended while a calendar action was processing. It was not replayed. Check the firm calendar/activity before attempting another booking.'
                  : 'The connection ended while caller approval was pending. No action was replayed. Review the firm activity, then start a new test call.');
                voicePhaseRef.current = 'error';
                setStatus('error');
                setPending(null);
                pendingRef.current = null;
                approvalInFlightRef.current = false;
                return;
              }
              if (recoveryAttemptsRef.current < MAX_AUTOMATIC_VOICE_RECOVERIES) {
                recoveryAttemptsRef.current += 1;
                const attempt = recoveryAttemptsRef.current;
                const delayMs = Math.min(1_000 * attempt, 4_000);
                console.warn('[CounselDesk voice transport]', {
                  event: 'recovery-scheduled',
                  attempt,
                  maxAttempts: MAX_AUTOMATIC_VOICE_RECOVERIES,
                  delayMs,
                  at: new Date().toISOString(),
                });
                setError('The voice connection was interrupted. Reconnecting and restoring the conversation…');
                voicePhaseRef.current = 'connecting';
                setStatus('connecting');
                recoveryTimerRef.current = window.setTimeout(() => {
                  recoveryTimerRef.current = null;
                  const canStart = !runAbortRef.current?.signal.aborted && !clientRef.current && !startingRef.current;
                  console.info('[CounselDesk voice transport]', {
                    event: 'recovery-attempt-started',
                    attempt,
                    canStart,
                    at: new Date().toISOString(),
                  });
                  if (canStart) void start({ resume: true, textOnly: textOnlyRef.current });
                }, delayMs);
                return;
              }
              setError(`The voice connection could not be restored after ${MAX_AUTOMATIC_VOICE_RECOVERIES} attempts. Your transcript is still visible; start a new call to continue.`);
              voicePhaseRef.current = 'error';
              setStatus('error');
              setPending(null);
              pendingRef.current = null;
              return;
            }
            setPending(null);
            pendingRef.current = null;
            voicePhaseRef.current = 'disconnected';
            setStatus((current) => current === 'error' ? 'error' : 'disconnected');
            if (shouldReportUnexpectedDisconnect(wasIntentionalEnd, runController.signal.aborted, sessionFailed)) {
              setError('The voice connection ended unexpectedly. Your transcript is still visible; start a new call to continue.');
            }
          },
          onBotReady: () => {
            clearTurnResponseTimer();
            if (resumeSession) {
              voicePhaseRef.current = 'connecting';
              setStatus('connecting');
              setError('Restoring the previous conversation…');
              if (resumeAckTimerRef.current !== null) window.clearTimeout(resumeAckTimerRef.current);
              resumeAckTimerRef.current = window.setTimeout(() => {
                resumeAckTimerRef.current = null;
                if (clientRef.current !== client) return;
                sessionFailed = true;
                setError('The new voice session connected, but the previous conversation could not be restored. Start a new call to continue.');
                voicePhaseRef.current = 'error';
                setStatus('error');
                if (heartbeatRef.current !== null) window.clearInterval(heartbeatRef.current);
                heartbeatRef.current = null;
                if (rolloverTimerRef.current !== null) window.clearTimeout(rolloverTimerRef.current);
                rolloverTimerRef.current = null;
                clientRef.current = null;
                setAudioClient(null);
                void client.disconnect().catch(() => {});
              }, 15_000);
              client.sendClientMessage('repair.session.resume', {
                messages: resumeMessages,
                callLogId: callLogIdRef.current,
                repeatInterruptedAssistantSpeech,
              });
              return;
            }
            recoveryAttemptsRef.current = 0;
            serverReadyRef.current = true;
            logStartup('bot-ready');
            recordStartupMetric('bot_ready');
            if (prewarmSession) {
              voicePhaseRef.current = 'idle';
              setStatus('idle');
              return;
            }
            const ready = selectedTextOnly || microphoneReadyRef.current;
            voicePhaseRef.current = ready ? 'listening' : 'connecting';
            setError('');
            setStatus(ready ? 'listening' : 'connecting');
          },
          onError: (message) => {
            // A generic follow-up ErrorFrame can arrive after the server has
            // already identified this turn as a Gemini TTS failure. Keep that
            // direction sticky so a later generic message cannot overwrite the
            // actionable output status or misclassify it as another provider.
            const failure = getVoiceErrorDetails(
              message,
              speechOutputUnavailableRef.current ? 'output' : undefined,
            );
            // Do not log the raw provider payload: it may contain caller text,
            // contact details, signed URLs, or credentials.
            const diagnosticAt = new Date().toISOString();
            const diagnosticSessionId = voiceSessionIdRef.current;
            console.warn('[CounselDesk voice transport]', {
              event: 'rtvi-error',
              sessionId: diagnosticSessionId ?? 'unavailable',
              kind: failure.kind,
              code: failure.code,
              fatal: failure.fatal,
              transportLikeMessage: failure.retryable,
              at: diagnosticAt,
            });
            if (diagnosticSessionId) {
              const diagnosticProvider = failure.kind === 'model' || failure.kind === 'speech' ? 'gemini'
                : failure.kind === 'transport' ? 'transport' : 'unknown';
              const diagnosticEvent = {
                sessionId: diagnosticSessionId,
                at: diagnosticAt,
                stage: 'client_runtime_error',
                severity: failure.fatal ? 'error' : 'warning',
                code: failure.code,
                provider: diagnosticProvider,
                processor: 'BrowserVoiceClient',
                fatal: failure.fatal,
                durationMs: Math.max(0, Math.min(300_000, Math.round(performance.now() - startupStartedAt))),
                count: pendingFunctionCallIdsRef.current.size,
                textOnly: selectedTextOnly,
              };
              // Use the authenticated same-origin API as a second channel. This
              // still persists the diagnosis when the WebSocket has just failed.
              void fetch(`/api/tenants/${encodeURIComponent(tenant.id)}/voice-diagnostics`, {
                method: 'POST',
                credentials: 'same-origin',
                headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
                body: JSON.stringify({ events: [diagnosticEvent] }),
                keepalive: true,
              }).then((response) => {
                if (!response.ok) {
                  console.warn('[CounselDesk voice diagnostics]', {
                    event: 'http-diagnostic-upload-rejected',
                    sessionId: diagnosticSessionId,
                    status: response.status,
                  });
                  return;
                }
                console.info('[CounselDesk voice diagnostics]', {
                  event: 'http-diagnostic-uploaded',
                  sessionId: diagnosticSessionId,
                  code: failure.code,
                  at: diagnosticAt,
                });
              }).catch((cause: unknown) => {
                const errorName = cause && typeof cause === 'object' && 'name' in cause ? String(cause.name) : 'UnknownError';
                console.warn('[CounselDesk voice diagnostics]', {
                  event: 'http-diagnostic-upload-failed',
                  sessionId: diagnosticSessionId,
                  errorName,
                  at: diagnosticAt,
                });
              });
            }
            if (clientRef.current === client) {
              try {
                client.sendClientMessage("repair.client.runtime.error", {
                  code: failure.code,
                  fatal: failure.fatal,
                  smokeStep: textSmokeRef.current.running ? textSmokeRef.current.step + 1 : 0,
                  pendingFunctionCalls: pendingFunctionCallIdsRef.current.size,
                  phase: voicePhaseRef.current,
                  elapsedMs: Math.max(0, Math.min(300_000, Math.round(performance.now() - startupStartedAt))),
                });
              } catch {
                // The transport may already be closed. Never block safe error handling.
              }
            }
            // Gemini speech-provider failures are independent of the browser
            // transport. Preserve any unspoken model text in the transcript only;
            // never substitute browser-native speech or another voice provider.
            if (!failure.fatal && failure.kind === 'speech') {
              if (failure.speechDirection === 'output') {
                speechOutputUnavailableRef.current = true;
                appendUnavailableGeminiText();
              } else if (failure.speechDirection === 'input') {
                setSttStatus({ provider: 'gemini', state: 'error', errorCode: failure.code });
              }
              console.warn('[CounselDesk voice provider]', {
                event: failure.speechDirection === 'output'
                  ? 'nonfatal-gemini-tts-error-session-preserved'
                  : failure.speechDirection === 'input'
                    ? 'nonfatal-gemini-stt-error-session-preserved'
                    : 'nonfatal-gemini-speech-error-session-preserved',
                sessionId: diagnosticSessionId ?? 'unavailable',
                code: failure.code,
                direction: failure.speechDirection,
                at: diagnosticAt,
              });
              setError(failure.message);
              return;
            }
            setError(failure.message);
            if (failure.fatal && selectedTextOnly && textScriptRef.current.running) {
              stopTextScript('Custom text test stopped because the voice runtime reported a fatal session error.', true);
            }
            if (failure.fatal && selectedTextOnly && textSmokeRef.current.running) {
              const smoke = textSmokeRef.current;
              if (smoke.timeout !== null) window.clearTimeout(smoke.timeout);
              textSmokeRef.current = {
                running: false,
                step: smoke.step,
                toolRequired: false,
                toolSeen: false,
                toolSucceeded: false,
                toolErrorCode: null,
                awaitingAssistantResponse: false,
                timeout: null,
              };
              pendingFunctionCallIdsRef.current.clear();
              setTextSmokeRunning(false);
              appendTranscript({
                role: 'system',
                text: 'Smoke test stopped because the voice runtime reported a fatal session error.',
              });
            }
            clearTurnResponseTimer();
            if (endCallTimerRef.current !== null) window.clearTimeout(endCallTimerRef.current);
            endCallTimerRef.current = null;
            if (failure.fatal && (pendingRef.current || approvalInFlightRef.current)) {
              sessionFailed = true;
              setError('The connection failed while caller approval was pending. No action was replayed; review the firm activity before starting another call.');
              voicePhaseRef.current = 'error';
              setStatus('error');
              setPending(null);
              pendingRef.current = null;
              approvalInFlightRef.current = false;
              if (heartbeatRef.current !== null) window.clearInterval(heartbeatRef.current);
              heartbeatRef.current = null;
              if (rolloverTimerRef.current !== null) window.clearTimeout(rolloverTimerRef.current);
              rolloverTimerRef.current = null;
              if (resumeAckTimerRef.current !== null) window.clearTimeout(resumeAckTimerRef.current);
              resumeAckTimerRef.current = null;
              if (clientRef.current === client) clientRef.current = null;
              setAudioClient(null);
              void client.disconnect().catch(() => {});
            } else if (shouldRecoverFromFatalVoiceError(failure.fatal, false, failure.code) && !selectedTextOnly) {
              // The failed Pipecat worker cannot resume, but the browser can
              // establish a fresh worker and restore bounded caller/assistant
              // text. Keep the client ref until onDisconnected runs so the
              // existing guarded reconnect path performs exactly one recovery.
              reconnectRequestedRef.current = true;
              setError('The voice service ended this session. Reconnecting and restoring the conversation…');
              voicePhaseRef.current = 'connecting';
              setStatus('connecting');
              if (heartbeatRef.current !== null) window.clearInterval(heartbeatRef.current);
              heartbeatRef.current = null;
              if (rolloverTimerRef.current !== null) window.clearTimeout(rolloverTimerRef.current);
              rolloverTimerRef.current = null;
              if (resumeAckTimerRef.current !== null) window.clearTimeout(resumeAckTimerRef.current);
              resumeAckTimerRef.current = null;
              void client.disconnect().catch(() => {});
            } else if (failure.fatal) {
              sessionFailed = true;
              setPending(null);
              pendingRef.current = null;
              if (heartbeatRef.current !== null) window.clearInterval(heartbeatRef.current);
              heartbeatRef.current = null;
              if (rolloverTimerRef.current !== null) window.clearTimeout(rolloverTimerRef.current);
              rolloverTimerRef.current = null;
              if (resumeAckTimerRef.current !== null) window.clearTimeout(resumeAckTimerRef.current);
              resumeAckTimerRef.current = null;
              voicePhaseRef.current = 'error';
              setStatus('error');
              if (clientRef.current === client) clientRef.current = null;
              setAudioClient(null);
              void client.disconnect().catch(() => {});
            } else {
              // Provider/network errors with fatal=false do not prove the browser
              // WebSocket is dead. Keep microphone, audio and heartbeat alive.
              // Only onDisconnected (or the heartbeat watchdog) starts recovery.
              const ready = microphoneReadyRef.current;
              voicePhaseRef.current = ready ? 'listening' : 'connecting';
              setStatus(ready ? 'listening' : 'connecting');
            }
          },
          // Render only the canonical RTVI UserInput stream. The legacy
          // UserTranscript event is a separate, deprecated message and duplicates
          // the same Cartesia turn in current Pipecat clients.
          onUserInput: (data) => handleUserTranscript(data, client),
          onTrackStarted: (track, participant) => {
            if (clientRef.current !== client || runController.signal.aborted) return;
            if (!participant?.local || track.kind !== 'audio') return;
            // Drain the mic captured during transport/microphone handoff before
            // WavMediaManager starts its live recorder on this same callback path.
            finishStartupPrebuffer?.();
            microphoneReadyRef.current = true;
            microphoneRecoveryAttempts = 0;
            ingressMicRestartAttempts = 0;
            microphoneReacquireInProgress = false;
            if (microphoneReacquireGuardTimer !== null) window.clearTimeout(microphoneReacquireGuardTimer);
            microphoneReacquireGuardTimer = null;
            if (microphoneRecoveryTimer !== null) window.clearTimeout(microphoneRecoveryTimer);
            microphoneRecoveryTimer = null;
            setMicrophoneIssue('');
            recordStartupMetric('microphone_track_started');
            console.info('[CounselDesk voice devices]', { event: 'microphone-track-started', readyState: track.readyState, elapsedMs: Math.round(performance.now() - startupStartedAt), at: new Date().toISOString() });
            if (clientRef.current === client && serverReadyRef.current && voicePhaseRef.current === 'connecting' && !botSpeakingRef.current) {
              voicePhaseRef.current = 'listening';
              setStatus('listening');
            }
          },
          onTrackStopped: (track, participant) => {
            if (clientRef.current !== client || runController.signal.aborted) return;
            if (!participant?.local || track.kind !== 'audio') return;
            microphoneReadyRef.current = false;
            if (clientRef.current === client && !runController.signal.aborted) {
              setMicrophoneIssue('The microphone input stopped. Reconnecting the microphone input…');
              if (!microphoneReacquireInProgress) scheduleMicrophoneRecovery?.();
              if (voicePhaseRef.current === 'listening') {
                voicePhaseRef.current = 'connecting';
                setStatus('connecting');
              }
            }
            console.warn('[CounselDesk voice devices]', {
              event: 'microphone-track-stopped',
              readyState: track.readyState,
              enabled: track.enabled,
              muted: track.muted,
              microphoneRecoveryAttempts,
              ingressMicRestartAttempts,
              at: new Date().toISOString(),
            });
            if (clientRef.current === client && !runController.signal.aborted) {
              recordClientDiagnostic('microphone_track_stopped', 'warning', { provider: 'transport' });
            }
          },
          onDeviceError: (deviceError) => {
            if (clientRef.current !== client || runController.signal.aborted) return;
            if (deviceError.devices?.includes('mic')) {
              microphoneReadyRef.current = false;
              const message = deviceError.message || 'Microphone access failed. Allow microphone permission in your browser, select a working microphone, then try again.';
              setMicrophoneIssue(message);
              console.warn('[CounselDesk voice devices]', {
                event: 'microphone-device-error',
                errorType: deviceError.type,
                at: new Date().toISOString(),
              });
              recordClientDiagnostic('microphone_device_error', 'warning', { provider: 'transport' });
              // Do not disconnect the receptionist: callers may still hear the
              // greeting and the assistant output even if input permission fails.
            }
          },
          onBotLlmStarted: () => {
            lastVoiceActivityRef.current = Date.now();
            // Generation-start is not a successful reply. Keep the retry flag
            // until the first actual text/output frame arrives.
            logStartup('assistant-llm-started');
            if (selectedTextOnly) {
              appendTranscript({ role: 'assistant', text: '' });
              voicePhaseRef.current = 'processing';
              setStatus('processing');
            }
            assistantOutputSeenRef.current.clear();
            outputSegmentRef.current = null;
            console.debug('[CounselDesk voice transcript]', {
              event: 'assistant-response-started',
              sessionId: voiceSessionIdRef.current ?? 'unavailable',
              phase: voicePhaseRef.current,
              at: new Date().toISOString(),
            });
          },
          onBotLlmText: (data) => {
            if (!data.text?.trim()) return;
            llmRetryInProgressRef.current = false;
            if (!firstAssistantTextLogged) {
              firstAssistantTextLogged = true;
              logStartup('first-assistant-llm-text');
            }
            if (!selectedTextOnly) {
              // Keep the unspoken model text briefly so a Gemini speech-output
              // failure can preserve it in the transcript without local TTS.
              pendingGeminiSpeechTextRef.current.push(data.text);
              return;
            }
            const text = data.text;
            setTranscript((rows) => {
              const last = rows[rows.length - 1];
              if (last?.role === 'assistant') {
                return [...rows.slice(0, -1), { role: 'assistant', text: last.text + text }];
              }
              return [...rows, { role: 'assistant', text }];
            });
          },
          onLLMFunctionCallInProgress: (data) => {
            if (clientRef.current !== client || typeof data.tool_call_id !== 'string') return;
            pendingFunctionCallIdsRef.current.add(data.tool_call_id);
            console.info('[CounselDesk text smoke]', {
              event: 'llm-function-call-in-progress',
              sessionId: voiceSessionIdRef.current ?? 'unavailable',
              pendingFunctionCalls: pendingFunctionCallIdsRef.current.size,
              at: new Date().toISOString(),
            });
          },
          onLLMFunctionCallStopped: (data) => {
            if (clientRef.current !== client || typeof data.tool_call_id !== 'string') return;
            pendingFunctionCallIdsRef.current.delete(data.tool_call_id);
            console.info('[CounselDesk text smoke]', {
              event: 'llm-function-call-stopped',
              sessionId: voiceSessionIdRef.current ?? 'unavailable',
              pendingFunctionCalls: pendingFunctionCallIdsRef.current.size,
              at: new Date().toISOString(),
            });
          },
          onBotLlmStopped: () => {
            if (!selectedTextOnly) return;
            if (llmRetryInProgressRef.current) {
              setTranscript((rows) => {
                const last = rows[rows.length - 1];
                return last?.role === 'assistant' && !last.text.trim() ? rows.slice(0, -1) : rows;
              });
              return;
            }
            setTranscript((rows) => {
              const last = rows[rows.length - 1];
              return last?.role === 'assistant' && !last.text.trim() ? rows.slice(0, -1) : rows;
            });
            if (textSmokeRef.current.running) {
              const smoke = textSmokeRef.current;
              // Pipecat emits bot-llm-stopped when the model finishes issuing
              // a function call, before that call and its follow-up answer end.
              if (pendingFunctionCallIdsRef.current.size > 0 || !smoke.awaitingAssistantResponse) {
                console.info('[CounselDesk text smoke]', {
                  event: 'assistant-response-ended-with-tool-pending',
                  sessionId: voiceSessionIdRef.current ?? 'unavailable',
                  pendingFunctionCalls: pendingFunctionCallIdsRef.current.size,
                  step: smoke.step + 1,
                  at: new Date().toISOString(),
                });
                return;
              }
              smoke.awaitingAssistantResponse = false;
              if (smoke.toolRequired && !smoke.toolSeen) {
                stopTextSmoke(
                  "Smoke test step " + (smoke.step + 1) + " failed because the assistant did not complete a verified calendar lookup.",
                  true,
                );
              } else if (smoke.toolSeen && !smoke.toolSucceeded) {
                stopTextSmoke(
                  "Smoke test step " + (smoke.step + 1) + " failed because the calendar lookup was not verified (" + (smoke.toolErrorCode ?? "calendar_unverified") + ").",
                  true,
                );
              } else {
                advanceTextSmoke();
              }
            } else if (textScriptRef.current.running) {
              const script = textScriptRef.current;
              if (pendingFunctionCallIdsRef.current.size > 0 || !script.awaitingAssistantResponse) return;
              script.awaitingAssistantResponse = false;
              if (script.timeout !== null) window.clearTimeout(script.timeout);
              script.timeout = window.setTimeout(advanceTextScript, 150);
            } else if (pendingFunctionCallIdsRef.current.size === 0 && !sessionFailed && voicePhaseRef.current !== 'error') {
              voicePhaseRef.current = 'listening';
              setStatus('listening');
            }
          },
          onBotOutput: (data) => {
            lastVoiceActivityRef.current = Date.now();
            if (selectedTextOnly) return;
            llmRetryInProgressRef.current = false;
            if (!data.text?.trim()) return;
            consumeGeminiSpeechText(data.text);
            if (speechOutputUnavailableRef.current) return;
            const segmentId = data.segment_id ?? null;
            const outputType = data.output_type ?? 'unknown';
            const spokenStatus = data.spoken_status ?? 'unknown';
            if (!shouldRenderAssistantOutput(assistantOutputSeenRef.current, data.text)) {
              console.debug('[CounselDesk voice transcript]', {
                event: 'duplicate-assistant-output-suppressed',
                segmentId,
                outputType,
                spokenStatus,
                textLength: data.text.length,
                at: new Date().toISOString(),
              });
              return;
            }
            console.debug('[CounselDesk voice transcript]', {
              event: 'assistant-output-rendered',
              segmentId,
              outputType,
              spokenStatus,
              textLength: data.text.length,
              at: new Date().toISOString(),
            });
            if (!firstAssistantOutputLogged) {
              firstAssistantOutputLogged = true;
              logStartup('first-assistant-output');
            }
            clearTurnResponseTimer();
            setError('');
            const sameSegment = segmentId === null || segmentId === outputSegmentRef.current;
            outputSegmentRef.current = segmentId;
            setTranscript((rows) => {
              const last = rows[rows.length - 1];
              if (sameSegment && last?.role === 'assistant') {
                return [...rows.slice(0, -1), { role: 'assistant', text: data.text }];
              }
              return [...rows, { role: 'assistant', text: data.text }];
            });
          },
          onUserStartedSpeaking: () => {
            lastVoiceActivityRef.current = Date.now();
            // A caller can change their mind during the goodbye. Cancel any pending close.
            if (intentionalEnd) {
              intentionalEnd = false;
              if (endCallTimerRef.current !== null) window.clearTimeout(endCallTimerRef.current);
              endCallTimerRef.current = null;
            }
            setError('');
            console.info('[CounselDesk voice turns]', {
              event: 'caller-started-speaking',
              sessionId: voiceSessionIdRef.current ?? 'unavailable',
              phase: voicePhaseRef.current,
              at: new Date().toISOString(),
            });
            assistantOutputSeenRef.current.clear();
            outputSegmentRef.current = null;
            voicePhaseRef.current = 'processing';
            if (botSpeakingRef.current) callerInterruptingRef.current = true;
            setStatus('processing');
          },
          onBotStartedSpeaking: () => {
            lastVoiceActivityRef.current = Date.now();
            clearTurnResponseTimer();
            // Gemini audio has resumed; clear its provider error and any
            // unspoken text retained from the preceding failed Gemini turn.
            speechOutputUnavailableRef.current = false;
            pendingGeminiSpeechTextRef.current = [];
            setError('');
            if (!firstAssistantSpeechLogged) {
              firstAssistantSpeechLogged = true;
              logStartup('first-assistant-speech');
              recordStartupMetric('first_assistant_speech');
            }
            botSpeakingRef.current = true;
            callerInterruptingRef.current = false;
            voicePhaseRef.current = 'speaking';
            setStatus('speaking');
          },
          onBotStoppedSpeaking: () => {
            lastVoiceActivityRef.current = Date.now();
            lastBotStoppedSpeakingAtRef.current = Date.now();
            botSpeakingRef.current = false;
            interruptedAssistantSpeechRef.current = false;
            if (greetingGateRequired && !prewarmGreetingMicReleased) {
              prewarmGreetingPlaybackStopped = true;
              maybeStartMicrophoneAfterGreeting?.();
            }
            if (callerInterruptingRef.current) {
              voicePhaseRef.current = 'processing';
              setStatus('processing');
            } else {
              const ready = microphoneReadyRef.current;
              voicePhaseRef.current = ready ? 'listening' : 'connecting';
              setStatus(ready ? 'listening' : 'connecting');
            }
            if (intentionalEnd) {
              if (endCallTimerRef.current !== null) window.clearTimeout(endCallTimerRef.current);
              endCallTimerRef.current = null;
              stop();
              return;
            }
          },
          onServerMessage: (data: unknown) => {
            if (!data || typeof data !== 'object') return;
            const rawMessageType = (data as { type?: unknown }).type;
            if (rawMessageType !== 'repair.active.ack') lastVoiceActivityRef.current = Date.now();
            const message = data as {
              type?: unknown;
              action?: unknown;
              message?: unknown;
              text?: unknown;
              sequence?: unknown;
              messageCount?: unknown;
              callLogId?: unknown;
              approvalId?: unknown;
              operation?: unknown;
              summary?: unknown;
              reason?: unknown;
              accepted?: unknown;
              requestRecorded?: unknown;
              staffNotified?: unknown;
              phoneTransferred?: unknown;
              calendarBooked?: unknown;
              existingBooking?: unknown;
              dashboardSaved?: unknown;
              sessionId?: unknown;
              inputId?: unknown;
              code?: unknown;
              stage?: unknown;
              fatal?: unknown;
              processor?: unknown;
              processorUsable?: unknown;
              processorKind?: unknown;
              recoverableByFallback?: unknown;
              speechInputUnavailable?: unknown;
              speechOutputUnavailable?: unknown;
              calendarConfigured?: unknown;
              registeredTools?: unknown;
              calendarConfigurationError?: unknown;
              provider?: unknown;
              state?: unknown;
              textOnly?: unknown;
              greeting?: unknown;
              sttState?: unknown;
              audio_frame_count?: unknown;
              nonempty_audio_frame_count?: unknown;
              toolName?: unknown;
              toolCallId?: unknown;
              status?: unknown;
              durationMs?: unknown;
              errorCode?: unknown;
              ageMs?: unknown;
              attempt?: unknown;
              slotCount?: unknown;
              date_bucket_count?: unknown;
              invalid_date_bucket_count?: unknown;
              non_array_bucket_count?: unknown;
              provider_slot_count?: unknown;
              parsed_slot_count?: unknown;
              missing_start_count?: unknown;
              non_object_slot_count?: unknown;
              missing_end_count?: unknown;
              invalid_datetime_count?: unknown;
              rejected_past_count?: unknown;
              rejected_range_count?: unknown;
              rejected_working_hours_count?: unknown;
              enabled_working_days?: unknown;
            };

            if (message.type === 'repair.llm.recovery') {
              const recoveryMessage = typeof message.message === 'string' ? message.message : '';
              if (message.action === 'retry') {
                llmRetryInProgressRef.current = true;
                setError('The assistant encountered a temporary generation issue and is retrying this response.');
                appendTranscript({ role: 'system', text: 'The assistant is retrying the current response.' });
                if (textSmokeRef.current.running) {
                  textSmokeRef.current.awaitingAssistantResponse = true;
                }
              } else if (message.action === 'fallback') {
                llmRetryInProgressRef.current = false;
                clearTurnResponseTimer();
                if (recoveryMessage) {
                  // In audio mode the spoken fallback will arrive through
                  // onBotOutput; append directly only in text-only mode.
                  if (selectedTextOnly) appendTranscript({ role: 'assistant', text: recoveryMessage });
                  setError(recoveryMessage);
                }
                if (textSmokeRef.current.running) {
                  stopTextSmoke('The assistant could not complete this call turn after a guarded retry. Review the transcript and run the scenario again.', true);
                }
              }
            }
            if (message.type === 'repair.text.input.accepted') {
              console.info('[CounselDesk voice diagnostics]', {
                event: 'text-input-accepted',
                sessionId: typeof message.sessionId === 'string' ? message.sessionId : voiceSessionIdRef.current ?? 'unavailable',
                inputId: typeof message.inputId === 'string' ? message.inputId : 'unavailable',
                at: new Date().toISOString(),
              });
            }
            if (message.type === 'repair.text.input.rejected') {
              const code = typeof message.code === 'string' && /^[a-z0-9_]{1,64}$/i.test(message.code) ? message.code : 'text_input_rejected';
              recordClientDiagnostic(code, 'error', { fatal: false });
              console.error('[CounselDesk voice diagnostics]', {
                event: 'text-input-rejected',
                inputId: typeof message.inputId === 'string' ? message.inputId : 'unavailable',
                code,
                at: new Date().toISOString(),
              });
              if (textSmokeRef.current.running) {
                stopTextSmoke("Smoke test input was rejected by the voice runtime (" + code + ").", true);
              } else if (textScriptRef.current.running) {
                stopTextScript("Custom text test input was rejected by the voice runtime (" + code + ").", true);
              } else {
                setError("The voice runtime rejected the typed message (" + code + ").");
              }
            }
            if (message.type === 'repair.runtime.diagnostic') {
              const code = typeof message.code === 'string' && /^[a-z0-9_]{1,64}$/i.test(message.code) ? message.code : 'voice_runtime_error';
              const stage = typeof message.stage === 'string' && /^[a-z0-9_.-]{1,64}$/i.test(message.stage) ? message.stage : 'unknown_stage';
              const processor = typeof message.processor === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(message.processor) ? message.processor : null;
              const diagnosticProvider = message.provider === 'gemini'
                ? 'gemini'
                : message.provider === 'transport' ? 'transport' : 'unknown';
              recordClientDiagnostic(code, message.fatal === true ? 'error' : 'warning', {
                fatal: message.fatal === true,
                provider: diagnosticProvider,
              });
              console.warn('[CounselDesk voice diagnostics]', {
                event: 'server-runtime-error',
                sessionId: voiceSessionIdRef.current ?? 'unavailable',
                stage,
                code,
                provider: diagnosticProvider,
                fatal: message.fatal === true,
                processor,
                processorUsable: typeof message.processorUsable === 'boolean' ? message.processorUsable : null,
                at: new Date().toISOString(),
              });
              const processorUsable = message.processorUsable === false ? false
                : typeof message.processorUsable === 'boolean' ? message.processorUsable : null;
              const unifiedGeminiLiveSpeechUnavailable = (
                message.processorKind === 'llm'
                && message.speechInputUnavailable === true
                && message.speechOutputUnavailable === true
                && message.fatal !== true
              );
              const speechInputUnavailable = (
                (message.speechInputUnavailable === true && message.processorKind === 'stt')
                || unifiedGeminiLiveSpeechUnavailable
              ) && message.fatal !== true;
              const speechOutputUnavailable = (
                (message.speechOutputUnavailable === true && message.processorKind === 'tts')
                || unifiedGeminiLiveSpeechUnavailable
              ) && message.fatal !== true;
              if (speechInputUnavailable || speechOutputUnavailable) {
                if (speechOutputUnavailable) {
                  speechOutputUnavailableRef.current = true;
                  appendUnavailableGeminiText();
                }
                // STT/TTS provider failure is not a browser-transport failure.
                // Keep the websocket alive and show one stable status message.
                const speechMessage = unifiedGeminiLiveSpeechUnavailable
                  ? 'Gemini Live speech is temporarily unavailable. The call remains connected, but spoken replies are paused until Gemini recovers.'
                  : speechOutputUnavailable
                    ? 'Gemini speech output is temporarily unavailable. The call remains connected, but spoken replies are paused until Gemini recovers.'
                    : 'Gemini speech recognition is temporarily unavailable. The call remains connected.';
                setError(speechMessage);
                if (speechInputUnavailable) {
                  setSttStatus({ provider: 'gemini', state: 'error', errorCode: code });
                }
                console.warn('[CounselDesk voice diagnostics]', {
                  event: speechInputUnavailable
                    ? 'speech-input-unavailable-session-preserved'
                    : 'speech-output-unavailable-session-preserved',
                  sessionId: voiceSessionIdRef.current ?? 'unavailable',
                  code,
                  processor,
                  at: new Date().toISOString(),
                });
              } else if (processorUsable === false) {
                clearTurnResponseTimer();
                if (endCallTimerRef.current !== null) window.clearTimeout(endCallTimerRef.current);
                endCallTimerRef.current = null;
                if (heartbeatRef.current !== null) window.clearInterval(heartbeatRef.current);
                heartbeatRef.current = null;
                if (rolloverTimerRef.current !== null) window.clearTimeout(rolloverTimerRef.current);
                rolloverTimerRef.current = null;
                if (resumeAckTimerRef.current !== null) window.clearTimeout(resumeAckTimerRef.current);
                resumeAckTimerRef.current = null;
                if (selectedTextOnly) {
                  sessionFailed = true;
                  if (textSmokeRef.current.running) {
                    stopTextSmoke("Smoke test stopped because the voice runtime marked a processor unavailable (" + code + ").", true);
                  }
                  if (textScriptRef.current.running) {
                    stopTextScript("Custom text test stopped because the voice runtime marked a processor unavailable (" + code + ").", true);
                  }
                  voicePhaseRef.current = 'error';
                  setStatus('error');
                  if (clientRef.current === client) clientRef.current = null;
                  setAudioClient(null);
                  void client.disconnect().catch(() => {});
                } else if (pendingRef.current || approvalInFlightRef.current) {
                  sessionFailed = true;
                  setError(approvalInFlightRef.current
                    ? 'The voice processor failed while a calendar action was processing. It was not replayed; check the calendar before trying again.'
                    : 'The voice processor failed while caller approval was pending. No action was replayed; review the firm activity before starting another call.');
                  voicePhaseRef.current = 'error';
                  setStatus('error');
                  setPending(null);
                  pendingRef.current = null;
                  approvalInFlightRef.current = false;
                  if (clientRef.current === client) clientRef.current = null;
                  setAudioClient(null);
                  void client.disconnect().catch(() => {});
                } else if (shouldRecoverFromFatalVoiceError(true, false, code)) {
                  reconnectRequestedRef.current = true;
                  setError('A voice processor became unavailable. Reconnecting and restoring the conversation…');
                  voicePhaseRef.current = 'connecting';
                  setStatus('connecting');
                  void client.disconnect().catch(() => {});
                } else {
                  sessionFailed = true;
                  setError("Voice runtime diagnostic: " + code + " (" + stage + ").");
                  voicePhaseRef.current = 'error';
                  setStatus('error');
                  if (clientRef.current === client) clientRef.current = null;
                  setAudioClient(null);
                  void client.disconnect().catch(() => {});
                }
              } else {
                setError("Voice runtime diagnostic: " + code + " (" + stage + ").");
              }
            }
            if (message.type === 'repair.tts.failover') {
              const provider = typeof message.provider === 'string' ? message.provider : 'backup';
              if (!speechFailoverNoticeRef.current) {
                speechFailoverNoticeRef.current = true;
                appendTranscript({ role: 'system', text: 'The speech provider changed during this call. Gemini voice is active and the call remains connected.' });
              }
              setError('');
              console.warn('[CounselDesk voice TTS]', {
                event: 'speech-provider-failover',
                provider,
                reason: typeof message.reason === 'string' ? message.reason : 'provider_error',
                at: new Date().toISOString(),
              });
            }
            if (message.type === 'repair.audio.ingress.stalled') {
              if (!selectedTextOnly) {
                console.warn('[CounselDesk voice devices]', {
                  event: 'server-audio-ingress-stalled',
                  ageMs: typeof message.ageMs === 'number' ? message.ageMs : null,
                  attempt: typeof message.attempt === 'number' ? message.attempt : null,
                  at: new Date().toISOString(),
                });
                restartMicrophoneForIngressStall?.();
              }
            }
            if (message.type === 'repair.audio.ingress.restored') {
              microphoneReacquireInProgress = false;
              ingressMicRestartAttempts = 0;
              microphoneReadyRef.current = true;
              if (microphoneReacquireGuardTimer !== null) window.clearTimeout(microphoneReacquireGuardTimer);
              microphoneReacquireGuardTimer = null;
              setMicrophoneIssue('');
              if (voicePhaseRef.current === 'connecting' && !botSpeakingRef.current) {
                voicePhaseRef.current = 'listening';
                setStatus('listening');
              }
              console.info('[CounselDesk voice devices]', {
                event: 'server-audio-ingress-restored',
                at: new Date().toISOString(),
              });
            }
            if (message.type === 'repair.stt.failover') {
              const provider = typeof message.provider === 'string' ? message.provider : 'gemini';
              const reason = typeof message.reason === 'string' ? message.reason : 'provider_error';
              const nextStatus = { provider, state: 'connected', errorCode: null };
              setSttStatus(nextStatus);
              if (!speechFailoverNoticeRef.current) {
                speechFailoverNoticeRef.current = true;
                appendTranscript({ role: 'system', text: 'The speech provider changed during this call. Gemini voice is active and the call remains connected.' });
              }
              setError('');
              console.warn('[CounselDesk voice STT]', {
                event: 'speech-recognition-failover',
                provider,
                reason,
                at: new Date().toISOString(),
              });
            }
            if (message.type === 'repair.stt.status') {
              const nextStatus = {
                provider: typeof message.provider === 'string' ? message.provider : 'unknown',
                state: typeof message.state === 'string' ? message.state : 'unknown',
                errorCode: typeof message.errorCode === 'string' ? message.errorCode : null,
              };
              setSttStatus(nextStatus);
              console.info('[CounselDesk voice STT]', {
                event: 'provider-status',
                ...nextStatus,
                textOnly: message.textOnly === true,
                at: new Date().toISOString(),
              });
            }
            if (message.type === 'repair.text.mode.ready') {
              serverReadyRef.current = true;
              const greeting = typeof message.greeting === 'string' ? message.greeting : '';
              if (greeting) {
                setTranscript((rows) => rows.some((item) => item.role === 'assistant' && item.text === greeting)
                  ? rows
                  : [...rows, { role: 'assistant', text: greeting }]);
              }
              voicePhaseRef.current = 'listening';
              setStatus('listening');
              setError('');
              logStartup('text-only-session-ready');
            }
            if (message.type === 'repair.session.diagnostics') {
              voiceSessionIdRef.current = typeof message.sessionId === 'string' ? message.sessionId : null;
              console.info('[CounselDesk voice diagnostics]', {
                event: 'session-ready',
                sessionId: voiceSessionIdRef.current ?? 'unavailable',
                calendarConfigured: message.calendarConfigured === true,
                calendarConfigurationError: typeof message.calendarConfigurationError === 'string'
                  ? message.calendarConfigurationError
                  : null,
                registeredTools: Array.isArray(message.registeredTools)
                  ? message.registeredTools.filter((item): item is string => typeof item === 'string').slice(0, 12)
                  : [],
                at: new Date().toISOString(),
              });
            }
            if (message.type === 'repair.tool.diagnostic') {
              if (selectedTextOnly && message.toolName === 'open_consultation_slots') {
                client.sendClientMessage("repair.tool.diagnostic.ack", {
                  toolCallId: typeof message.toolCallId === 'string' ? message.toolCallId : 'unavailable',
                  status: message.status === 'succeeded' ? 'succeeded' : 'failed',
                  step: textSmokeRef.current.running ? textSmokeRef.current.step + 1 : 0,
                });
                console.info("[CounselDesk text smoke]", {
                  event: "calendar-diagnostic-received",
                  sessionId: typeof message.sessionId === 'string' ? message.sessionId : 'unavailable',
                  step: textSmokeRef.current.running ? textSmokeRef.current.step + 1 : 0,
                  status: message.status === 'succeeded' ? 'succeeded' : 'failed',
                  at: new Date().toISOString(),
                });
              }
              if (selectedTextOnly && textSmokeRef.current.running) {
                const smoke = textSmokeRef.current;
                const status = typeof message.status === 'string' ? message.status : 'unknown';
                smoke.toolSeen = true;
                if (status === 'succeeded') {
                  smoke.toolSucceeded = true;
                  smoke.toolErrorCode = null;
                } else if (!smoke.toolSucceeded) {
                  smoke.toolErrorCode = typeof message.errorCode === 'string'
                    ? message.errorCode
                    : 'calendar_unverified';
                }
              }
              console.info('[CounselDesk voice diagnostics]', {
                event: 'tool-result',
                sessionId: typeof message.sessionId === 'string' ? message.sessionId : 'unavailable',
                toolName: typeof message.toolName === 'string' ? message.toolName : 'unknown',
                toolCallId: typeof message.toolCallId === 'string' ? message.toolCallId : 'unavailable',
                status: typeof message.status === 'string' ? message.status : 'unknown',
                durationMs: typeof message.durationMs === 'number' ? message.durationMs : null,
                errorCode: typeof message.errorCode === 'string' ? message.errorCode : null,
                slotCount: typeof message.slotCount === 'number' ? message.slotCount : null,
                dateBucketCount: typeof message.date_bucket_count === 'number' ? message.date_bucket_count : null,
                invalidDateBucketCount: typeof message.invalid_date_bucket_count === 'number' ? message.invalid_date_bucket_count : null,
                nonArrayBucketCount: typeof message.non_array_bucket_count === 'number' ? message.non_array_bucket_count : null,
                providerSlotCount: typeof message.provider_slot_count === 'number' ? message.provider_slot_count : null,
                parsedSlotCount: typeof message.parsed_slot_count === 'number' ? message.parsed_slot_count : null,
                missingStartCount: typeof message.missing_start_count === 'number' ? message.missing_start_count : null,
                missingEndCount: typeof message.missing_end_count === 'number' ? message.missing_end_count : null,
                nonObjectSlotCount: typeof message.non_object_slot_count === 'number' ? message.non_object_slot_count : null,
                invalidDateTimeCount: typeof message.invalid_datetime_count === 'number' ? message.invalid_datetime_count : null,
                rejectedPastCount: typeof message.rejected_past_count === 'number' ? message.rejected_past_count : null,
                rejectedRangeCount: typeof message.rejected_range_count === 'number' ? message.rejected_range_count : null,
                rejectedWorkingHoursCount: typeof message.rejected_working_hours_count === 'number' ? message.rejected_working_hours_count : null,
                enabledWorkingDays: typeof message.enabled_working_days === 'number' ? message.enabled_working_days : null,
                at: new Date().toISOString(),
              });
            }
            if (message.type === 'repair.active.ack') {
              const sequence = typeof message.sequence === 'number' ? message.sequence : null;
              const accepted = sequence !== null && isFreshVoiceHeartbeatAck(
                lastHeartbeatAckSequenceRef.current,
                sequence,
                heartbeatSequenceRef.current,
              );
              if (accepted && sequence !== null) {
                lastHeartbeatAckSequenceRef.current = sequence;
                lastHeartbeatAckRef.current = Date.now();
              }
              console.debug('[CounselDesk voice transport]', {
                event: accepted ? 'heartbeat-acknowledged' : 'heartbeat-ack-ignored',
                sessionId: typeof message.sessionId === 'string' ? message.sessionId : 'unavailable',
                sequence,
                lastAcceptedSequence: lastHeartbeatAckSequenceRef.current,
                lastSentSequence: heartbeatSequenceRef.current,
                at: new Date().toISOString(),
              });
            }
            if (message.type === 'repair.call.log' && typeof message.callLogId === 'string'
              && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(message.callLogId)) {
              callLogIdRef.current = message.callLogId;
            }
            if (message.type === 'repair.session.prewarm.ready') {
              prewarmRetryCountRef.current = 0;
              prewarmServerReadyRef.current = true;
              if (prewarmTransportReadyRef.current) {
                schedulePrewarmRefresh();
                setPrewarming(false);
                setPrewarmReady(true);
                setError('');
                voicePhaseRef.current = 'idle';
                setStatus('idle');
              }
            }
            if (message.type === 'repair.session.started') {
              setPrewarming(false);
              setPrewarmReady(false);
              voicePhaseRef.current = 'connecting';
              setStatus('connecting');
            }
            if (message.type === 'repair.session.greeting.dispatched') {
              if (greetingGateRequired && !prewarmGreetingMicReleased) {
                prewarmGreetingDispatched = true;
                maybeStartMicrophoneAfterGreeting?.();
              }
            }
            if (message.type === 'repair.session.resumed') {
              if (resumeAckTimerRef.current !== null) window.clearTimeout(resumeAckTimerRef.current);
              resumeAckTimerRef.current = null;
              recoveryAttemptsRef.current = 0;
              interruptedAssistantSpeechRef.current = false;
              setError('');
              const ready = selectedTextOnly || microphoneReadyRef.current;
              serverReadyRef.current = true;
              voicePhaseRef.current = ready ? 'listening' : 'connecting';
              setStatus(ready ? 'listening' : 'connecting');
              appendTranscript({ role: 'system', text: 'Connection restored. The previous conversation has been resumed.' });
            }
            if (message.type === 'repair.session.resume.failed') {
              if (resumeAckTimerRef.current !== null) window.clearTimeout(resumeAckTimerRef.current);
              resumeAckTimerRef.current = null;
              sessionFailed = true;
              setError('The connection was restored, but the previous conversation could not be recovered. Start a new call to continue.');
              voicePhaseRef.current = 'error';
              setStatus('error');
              if (heartbeatRef.current !== null) window.clearInterval(heartbeatRef.current);
              heartbeatRef.current = null;
              if (rolloverTimerRef.current !== null) window.clearTimeout(rolloverTimerRef.current);
              rolloverTimerRef.current = null;
              if (clientRef.current === client) clientRef.current = null;
              setAudioClient(null);
              void client.disconnect().catch(() => {});
            }
            if (message.type === 'repair.transcription.empty') {
              clearTurnResponseTimer();
              const ready = selectedTextOnly || microphoneReadyRef.current;
              voicePhaseRef.current = ready ? 'listening' : 'connecting';
              setStatus(ready ? 'listening' : 'connecting');
              const feedback = 'I couldn’t make out clear speech. I’m still connected. Please repeat once the receptionist finishes; if this continues, check the microphone input and speech provider status.';
              setError(feedback);
              appendTranscript({ role: 'system', text: feedback });
              console.warn('[CounselDesk voice STT]', {
                event: 'empty-final-transcription',
                sttState: typeof message.sttState === 'string' ? message.sttState : 'unknown',
                audioFrameCount: typeof message.audio_frame_count === 'number' ? message.audio_frame_count : null,
                nonemptyAudioFrames: typeof message.nonempty_audio_frame_count === 'number' ? message.nonempty_audio_frame_count : null,
                provider: typeof message.provider === 'string' ? message.provider : 'unknown',
                at: new Date().toISOString(),
              });
            }
            if (message.type === 'repair.approval.request' && typeof message.approvalId === 'string' && typeof message.operation === 'string' && message.summary && typeof message.summary === 'object') {
              if (pendingRef.current || approvalInFlightRef.current) {
                try {
                  client.sendClientMessage('repair.approval.response', { approvalId: message.approvalId, approved: false });
                } catch {
                  // If the socket is already closed, never try to replay the action.
                }
                appendTranscript({ role: 'system', text: 'A duplicate approval request was blocked. The existing action must finish before another calendar change can be requested.' });
                return;
              }
              const details = message.summary as Record<string, unknown>;
              const readable = Object.entries(details).map(([key, value]) => `${key.replaceAll(/([A-Z])/g, ' $1').replaceAll('_', ' ')}: ${String(value)}`).join('\n');
              const nextPending = { approvalId: message.approvalId, summary: `${message.operation.replaceAll('_', ' ')}\n${readable}` };
              pendingRef.current = nextPending;
              setPending(nextPending);
            }
            if (message.type === 'repair.approval.received') {
              approvalInFlightRef.current = message.accepted === true;
              appendTranscript({ role: 'system', text: message.accepted === true ? 'Approval received. Processing the booking request…' : 'The approval could not be matched to an active request. No booking was submitted.' });
            }
            if (message.type === 'repair.approval.expired' && typeof message.approvalId === 'string') {
              setPending((current) => {
                const next = current?.approvalId === message.approvalId ? null : current;
                pendingRef.current = next;
                return next;
              });
              approvalInFlightRef.current = false;
              appendTranscript({
                role: 'system',
                text: message.reason === 'caller_withdrew_consent'
                  ? 'The caller withdrew consent. The approval was cancelled and no calendar change was made.'
                  : 'The consultation approval request expired. No calendar change was made.',
              });
            }
            if (message.type === 'repair.booking.result') {
              approvalInFlightRef.current = false;
              const bookingErrorCode = typeof message.errorCode === 'string' ? message.errorCode : '';
              const bookingFailureMessage = bookingErrorCode === 'calendar_slot_unavailable'
                ? 'Cal.com did not return that exact time as a current opening. Nothing was sent to create a booking. Choose one of the newly returned times.'
                : bookingErrorCode === 'booking_caller_confirmation_required'
                  || bookingErrorCode === 'booking_consent_withdrawn'
                  || bookingErrorCode === 'booking_consent_changed'
                  ? 'The final spoken booking confirmation was not recognized or was changed. Nothing was sent to Cal.com. Please ask the caller to confirm the exact appointment again.'
                  : bookingErrorCode === 'calendar_required_hidden_field'
                  ? 'Cal.com has a required hidden field that the caller cannot provide. Nothing was submitted. The firm must correct the event-type configuration; this test does not notify staff or schedule a callback.'
                  : bookingErrorCode === 'calendar_required_fields_missing'
                    || bookingErrorCode === 'calendar_booking_fields_invalid'
                      ? 'The calendar requires additional booking details. Nothing was submitted; collect the missing information before trying again.'
                      : bookingErrorCode === 'calendar_validation_error'
                        || bookingErrorCode === 'calendar_attendee_phone_invalid'
                        ? 'Cal.com rejected the booking details. Nothing was booked; correct the indicated details before retrying.'
                        : bookingErrorCode === 'calendar_internal_error'
                          || bookingErrorCode === 'calendar_booking_result_incomplete'
                          || bookingErrorCode === 'booking_attempt_already_processed'
                          || bookingErrorCode === 'booking_action_already_in_progress'
                          ? 'The booking result is not confirmed. Do not retry the same request; a staff member must verify the Cal.com calendar first.'
                          : 'The booking was not confirmed. No appointment is marked as booked; check the reported error and the live calendar before retrying.';
              appendTranscript({
                role: 'system',
                text: message.calendarBooked === true && message.existingBooking === true
                  ? 'The calendar already contains this consultation. No duplicate appointment was created.'
                  : message.calendarBooked === true && message.dashboardSaved === true
                    ? "Consultation confirmed by the calendar provider and saved in the firm's dashboard."
                    : message.calendarBooked === true
                      ? 'Consultation calendar booking confirmed, but saving its dashboard record failed. Firm staff must verify it.'
                      : bookingFailureMessage,
              });
            }
            if (message.type === 'repair.call.end') {
              intentionalEnd = true;
              shouldRewarmAfterCallRef.current = true;
              // Stop caller capture immediately; leave speaker playback alive for
              // the farewell. Disconnect as soon as the final audio stops.
              try {
                void Promise.resolve(browserMediaManager.enableMic(false)).catch(() => {});
              } catch {
                // The transport disconnect below remains the final mic cleanup.
              }
              if (endCallTimerRef.current !== null) window.clearTimeout(endCallTimerRef.current);
              const goodbyeJustFinished = !botSpeakingRef.current
                && Date.now() - lastBotStoppedSpeakingAtRef.current < 1_000;
              if (goodbyeJustFinished) {
                endCallTimerRef.current = null;
                stop();
                return;
              }
              // The close signal can race ahead of the audio-start callback.
              // Keep playback alive, while the microphone is already disabled.
              // Bound a missing playback-stop callback without leaving a live mic.
              endCallTimerRef.current = window.setTimeout(() => {
                if (!intentionalEnd) return;
                endCallTimerRef.current = null;
                stop();
              }, 8_000);
            }
            if (message.type === 'repair.escalation.requested') {
              setStatus('transfer_requested');
              const reason = typeof message.reason === 'string' ? ` Reason: ${message.reason}` : '';
              setError(message.requestRecorded === true
                ? `A handoff request was saved in this firm's call activity.${reason} No staff member was notified and this browser test cannot transfer the call to a phone line.`
                : `The handoff request could not be confirmed as saved.${reason} No staff member was notified and this browser test cannot transfer the call to a phone line.`);
            }
          },
        },
      });
      prewarmClient = client;
      clientForStartupMetrics = client;
      clientRef.current = client;
      setAudioClient(client);
      voicePhaseRef.current = prewarmSession ? 'idle' : 'connecting';
      setStatus(prewarmSession ? 'idle' : 'connecting');
      llmRetryInProgressRef.current = false;

      const startMicrophoneCapture = () => {
        if (!browserAudioReady || !voiceTransportConnected || !startupPrebufferFlushed) return;
        if (greetingGateRequired && !prewarmGreetingMicReleased) return;
        if (microphoneStartRequestedRef.current || runController.signal.aborted || clientRef.current !== client) return;
        microphoneStartRequestedRef.current = true;
        requestMicrophoneStart?.();
      };

      if (prewarmSession) {
        activatePrewarmedSessionRef.current = async () => {
          if (
            prewarmActivated
            || !prewarmServerReadyRef.current
            || !prewarmTransportReadyRef.current
            || runController.signal.aborted
            || clientRef.current !== client
          ) return;
          prewarmActivated = true;
          clearPrewarmRefreshTimer();
          setPrewarmReady(false);
          setPrewarming(false);
          setError('');
          voicePhaseRef.current = 'connecting';
          setStatus('connecting');
          try {
            // Unlock the output player from this trusted click, but do not open or
            // buffer the microphone yet. The caller must not overtake the greeting.
            const playerWarmup = client.initDevices();
            await playerWarmup;
            if (runController.signal.aborted || clientRef.current !== client) return;
            browserAudioReady = true;
            startupPrebufferFlushed = false;
            startupPrebufferFinished = false;
            recordStartupMetric('browser_audio_player_ready');
            client.sendClientMessage('repair.session.start', {});
            recordStartupMetric('prewarm_activated');
            prewarmGreetingGuardTimer = window.setTimeout(() => {
              prewarmGreetingGuardTimer = null;
              if (
                runController.signal.aborted
                || clientRef.current !== client
                || prewarmGreetingMicReleased
              ) return;
              sessionFailed = true;
              setError('The opening greeting did not finish playing. Your microphone has not been activated. End this test call and start a new one.');
              voicePhaseRef.current = 'error';
              setStatus('error');
              void client.disconnect().catch(() => {});
            }, 30_000);
          } catch (cause) {
            const errorName = cause && typeof cause === 'object' && 'name' in cause ? String(cause.name) : 'UnknownError';
            console.warn('[CounselDesk voice startup]', { stage: 'prewarm-activation-failed', errorName });
            setError(cause instanceof Error ? cause.message : 'Could not activate the prepared voice session.');
            setPrewarmReady(false);
            voicePhaseRef.current = 'error';
            setStatus('error');
            void client.disconnect().catch(() => {});
          }
        };
      }

      const sendStartupPrebufferChunks = (prebuffer: VoiceAudioPrebuffer, stage: string) => {
        const bufferedSeconds = prebuffer.bufferedSeconds;
        const chunks = prebuffer.drainPcm16Chunks(16_000, 100);
        for (const chunk of chunks) {
          if (runController.signal.aborted || clientRef.current !== client) return 0;
          // The server accepts at most 100 ordered startup chunks (10 seconds
          // at 100 ms/chunk), including both the initial flush and handoff tail.
          if (startupPrebufferNextSequence >= 100) {
            console.warn('[CounselDesk voice startup]', {
              stage: 'microphone-prebuffer-frame-limit',
              bufferedSeconds,
              at: new Date().toISOString(),
            });
            break;
          }
          client.sendClientMessage('repair.audio.prebuffer.chunk', {
            sequence: startupPrebufferNextSequence,
            pcm16Base64: bytesToBase64(chunk),
          });
          startupPrebufferNextSequence += 1;
        }
        console.info('[CounselDesk voice startup]', {
          stage,
          frames: chunks.length,
          totalFrames: startupPrebufferNextSequence,
          bufferedSeconds,
          at: new Date().toISOString(),
        });
        return chunks.length;
      };

      // The temporary capture stays active after the first queue is sent. Finish
      // only when WavMediaManager reports its replacement local mic track; that
      // callback runs before the recorder starts emitting live frames.
      finishStartupPrebuffer = () => {
        if (startupPrebufferFinished || selectedTextOnly) return;
        startupPrebufferFinished = true;
        const prebuffer = voicePrebufferRef.current;
        try {
          if (prebuffer) sendStartupPrebufferChunks(prebuffer, 'microphone-prebuffer-handoff-flushed');
          if (!runController.signal.aborted && clientRef.current === client) {
            client.sendClientMessage('repair.audio.prebuffer.finished', {
              frameCount: startupPrebufferNextSequence,
              sampleRate: 16_000,
            });
            recordStartupMetric('microphone_prebuffer_flushed');
          }
        } catch (cause) {
          const errorName = cause && typeof cause === 'object' && 'name' in cause ? String(cause.name) : 'UnknownError';
          console.warn('[CounselDesk voice startup]', { stage: 'microphone-prebuffer-handoff-failed', errorName });
        } finally {
          const ownedPrebuffer = voicePrebufferRef.current;
          voicePrebufferRef.current = null;
          if (ownedPrebuffer) void ownedPrebuffer.stop();
        }
      };

      const flushStartupPrebuffer = async () => {
        if (startupPrebufferFlushed || selectedTextOnly) return;
        const prebuffer = voicePrebufferRef.current;
        try {
          if (prebuffer && prebufferStartPromise) {
            await prebufferStartPromise;
            if (runController.signal.aborted || clientRef.current !== client) return;
            sendStartupPrebufferChunks(prebuffer, 'microphone-prebuffer-initial-flushed');
          }
        } catch (cause) {
          const errorName = cause && typeof cause === 'object' && 'name' in cause ? String(cause.name) : 'UnknownError';
          console.warn('[CounselDesk voice startup]', { stage: 'microphone-prebuffer-flush-failed', errorName });
        } finally {
          // Do not stop the temporary capture here. It bridges the gap while the
          // regular WavMediaManager microphone obtains its own browser track.
          startupPrebufferFlushed = true;
        }
        startMicrophoneCapture();
      };

      maybeStartMicrophoneAfterGreeting = () => {
        if (
          !greetingGateRequired
          || !shouldReleaseMicrophoneAfterGreeting(
            prewarmGreetingDispatched,
            prewarmGreetingPlaybackStopped,
            prewarmGreetingMicReleased,
          )
          || runController.signal.aborted
          || clientRef.current !== client
        ) return;
        prewarmGreetingMicReleased = true;
        if (prewarmGreetingGuardTimer !== null) window.clearTimeout(prewarmGreetingGuardTimer);
        startupPrebufferFlushed = false;
        startupPrebufferFinished = false;
        prewarmGreetingGuardTimer = null;
        const prebuffer = new VoiceAudioPrebuffer({
          maxBufferSeconds: 8,
          onOverflow: (droppedSeconds) => {
            console.warn('[CounselDesk voice startup]', {
              event: 'microphone-prebuffer-overflow',
              droppedSeconds: Math.round(droppedSeconds * 100) / 100,
              at: new Date().toISOString(),
            });
          },
        });
        voicePrebufferRef.current = prebuffer;
        prebufferStartPromise = prebuffer.start(runController.signal);
        recordStartupMetric('opening-greeting-completed');
        void prebufferStartPromise.then(async () => {
          if (runController.signal.aborted || clientRef.current !== client) return;
          await flushStartupPrebuffer();
        }).catch((cause: unknown) => {
          if (runController.signal.aborted) return;
          const errorName = cause && typeof cause === 'object' && 'name' in cause ? String(cause.name) : 'UnknownError';
          console.warn('[CounselDesk voice startup]', {
            stage: 'microphone-prebuffer-after-greeting-failed',
            errorName,
            at: new Date().toISOString(),
          });
          sessionFailed = true;
          setError(cause instanceof Error ? cause.message : 'The microphone could not be started after the opening greeting.');
          setMicrophoneIssue('The microphone could not be started after the opening greeting. Restart the test call after checking browser microphone permission.');
          voicePhaseRef.current = 'error';
          setStatus('error');
          void client.disconnect().catch(() => {});
        });
      };

      requestMicrophoneStart = () => {
        if (runController.signal.aborted || clientRef.current !== client) return;
        try {
          const operation = browserMediaManager.enableMic(true);
          console.info('[CounselDesk voice devices]', {
            event: 'microphone-enable-requested',
            attempt: microphoneRecoveryAttempts + 1,
            elapsedMs: Math.round(performance.now() - startupStartedAt),
            at: new Date().toISOString(),
          });
          void Promise.resolve(operation).catch((cause: unknown) => {
            const errorName = cause && typeof cause === 'object' && 'name' in cause ? String(cause.name) : 'UnknownError';
            console.warn('[CounselDesk voice devices]', { event: 'microphone-enable-rejected', errorName, attempt: microphoneRecoveryAttempts + 1 });
            scheduleMicrophoneRecovery?.();
          });
        } catch (cause) {
          const errorName = cause && typeof cause === 'object' && 'name' in cause ? String(cause.name) : 'UnknownError';
          console.warn('[CounselDesk voice devices]', { event: 'microphone-enable-threw', errorName, attempt: microphoneRecoveryAttempts + 1 });
          scheduleMicrophoneRecovery?.();
        }
      };
      reacquireMicrophoneInput = async (reason: string, attempt: number) => {
        if (runController.signal.aborted || clientRef.current !== client || microphoneReacquireInProgress) return;
        microphoneReacquireInProgress = true;
        setMicrophoneIssue('The microphone audio stopped reaching the receptionist. Re-acquiring the input device…');
        console.warn('[CounselDesk voice devices]', {
          event: 'microphone-device-reacquisition-started',
          reason,
          attempt,
          at: new Date().toISOString(),
        });
        try {
          let devices: MediaDeviceInfo[] = [];
          try {
            devices = await browserMediaManager.getAllMics();
          } catch (cause) {
            const errorName = cause && typeof cause === 'object' && 'name' in cause ? String(cause.name) : 'UnknownError';
            console.warn('[CounselDesk voice devices]', { event: 'microphone-enumeration-failed', errorName, attempt });
          }
          const selectedMic = browserMediaManager.selectedMic;
          const preferredDeviceId = selectedMic && typeof (selectedMic as MediaDeviceInfo).deviceId === 'string'
            ? (selectedMic as MediaDeviceInfo).deviceId
            : null;
          const deviceId = chooseMicrophoneDeviceId(devices, preferredDeviceId, attempt);
          // WavMediaManager performs real asynchronous getUserMedia track
          // teardown/reacquisition. Await each step instead of issuing the
          // Pipecat client's void wrappers and guessing with a fixed 450ms delay.
          await browserMediaManager.enableMic(false);
          try {
            await browserMediaManager.updateMic(deviceId);
          } catch (cause) {
            const errorName = cause && typeof cause === 'object' && 'name' in cause ? String(cause.name) : 'UnknownError';
            console.warn('[CounselDesk voice devices]', { event: 'microphone-device-switch-failed', errorName, attempt });
          }
          if (runController.signal.aborted || clientRef.current !== client) {
            microphoneReacquireInProgress = false;
            return;
          }
          await browserMediaManager.enableMic(true);
          console.info('[CounselDesk voice devices]', {
            event: 'microphone-device-reacquisition-requested',
            reason,
            attempt,
            at: new Date().toISOString(),
          });
        } catch (cause) {
          const errorName = cause && typeof cause === 'object' && 'name' in cause ? String(cause.name) : 'UnknownError';
          console.warn('[CounselDesk voice devices]', { event: 'microphone-device-reacquisition-failed', errorName, attempt });
          setMicrophoneIssue('The microphone could not be re-acquired. Checking the input again…');
        }
        if (microphoneReacquireGuardTimer !== null) window.clearTimeout(microphoneReacquireGuardTimer);
        microphoneReacquireGuardTimer = window.setTimeout(() => {
          microphoneReacquireGuardTimer = null;
          microphoneReacquireInProgress = false;
        }, 3_000);
      };
      restartMicrophoneForIngressStall = () => {
        if (selectedTextOnly || runController.signal.aborted || clientRef.current !== client || microphoneReacquireInProgress) return;
        const nextAttempt = getNextIngressMicRecoveryAttempt(ingressMicRestartAttempts);
        if (nextAttempt === null) {
          // A stalled microphone does not prove that the WebSocket or Gemini
          // session is unhealthy. Keep the call and transcript alive so a
          // transient device issue cannot destroy the whole conversation.
          const message = 'Microphone audio is still not reaching the receptionist after three recovery attempts. The voice connection is still open. Retry the microphone or end and restart the test call.';
          setMicrophoneIssue(message);
          microphoneReadyRef.current = false;
          voicePhaseRef.current = 'connecting';
          setStatus('connecting');
          console.warn('[CounselDesk voice devices]', {
            event: 'microphone-recovery-exhausted-session-preserved',
            sessionId: voiceSessionIdRef.current ?? 'unavailable',
            attempts: ingressMicRestartAttempts,
            at: new Date().toISOString(),
          });
          return;
        }
        ingressMicRestartAttempts = nextAttempt;
        microphoneReadyRef.current = false;
        if (!botSpeakingRef.current) {
          voicePhaseRef.current = 'connecting';
          setStatus('connecting');
        }
        void reacquireMicrophoneInput?.('server-audio-ingress-stalled', ingressMicRestartAttempts);
      };
      microphoneRecoveryActionRef.current = () => {
        if (selectedTextOnly || runController.signal.aborted || clientRef.current !== client) return;
        if (microphoneReacquireGuardTimer !== null) window.clearTimeout(microphoneReacquireGuardTimer);
        microphoneReacquireGuardTimer = null;
        microphoneReacquireInProgress = false;
        ingressMicRestartAttempts = 0;
        setError('');
        setMicrophoneIssue('Retrying microphone input…');
        restartMicrophoneForIngressStall?.();
      };
      scheduleMicrophoneRecovery = () => {
        if (microphoneRecoveryTimer !== null || runController.signal.aborted || clientRef.current !== client) return;
        if (microphoneRecoveryAttempts >= 3) {
          setMicrophoneIssue('The microphone could not be reconnected after three attempts. Checking for a usable input device…');
          return;
        }
        const delayMs = getMicrophoneRecoveryDelayMs(microphoneRecoveryAttempts);
        if (delayMs === null) {
          setMicrophoneIssue('The microphone could not be reconnected after three attempts. Checking for a usable input device…');
          return;
        }
        microphoneRecoveryAttempts += 1;
        console.warn('[CounselDesk voice devices]', { event: 'microphone-recovery-scheduled', attempt: microphoneRecoveryAttempts, delayMs, at: new Date().toISOString() });
        microphoneRecoveryTimer = window.setTimeout(() => {
          microphoneRecoveryTimer = null;
          void reacquireMicrophoneInput?.('microphone-track-stopped', microphoneRecoveryAttempts);
        }, delayMs);
      };

      if (!selectedTextOnly && !prewarmSession) {
        // Unlock the Pipecat audio player immediately from the Start gesture.
        // Microphone streaming starts as soon as both player and transport are ready.
        const playerWarmup = client.initDevices();
        void playerWarmup.then(() => {
          browserAudioReady = true;
          logStartup('browser-audio-player-ready');
          startMicrophoneCapture();
        }).catch((cause: unknown) => {
          const errorName = cause && typeof cause === 'object' && 'name' in cause ? String(cause.name) : 'UnknownError';
          console.error('[CounselDesk voice startup]', { stage: 'browser-audio-player-failed', errorName });
        });
      } else {
        logStartup('text-only-media-initialization-skipped');
      }

      // Authorization is prefetched while this screen is open. Never block the
      // caller on an unrelated health request: its only job is to keep the Python
      // worker warm and it already runs independently in the background.
      const tokenData = await getVoiceToken(runController.signal);
      logStartup('voice-token-ready');
      recordStartupMetric('token_ready');
      if (runController.signal.aborted || clientRef.current !== client || sessionFailed) {
        if (clientRef.current === client) clientRef.current = null;
        await client.disconnect().catch(() => {});
        return;
      }
      websocketConnectAttempted = true;
      logStartup('websocket-connect-started');
      recordStartupMetric('websocket_connect_started');
      if (rolloverTimerRef.current !== null) window.clearTimeout(rolloverTimerRef.current);
      const maybeRollover = () => {
        rolloverTimerRef.current = null;
        if (clientRef.current !== client) return;
        if (pendingRef.current || approvalInFlightRef.current) {
          setError(approvalInFlightRef.current
            ? 'This browser connection is approaching its hosting time limit while a calendar action is processing. The connection will not be refreshed until its outcome is known.'
            : 'This browser connection is approaching its hosting time limit while an approval is pending. Complete or decline the approval; do not rely on the connection remaining open.');
          return;
        }
        // Never cut off a caller or interrupt an assistant/tool turn for a planned
        // rollover. Retry the check until the conversation reaches a safe boundary.
        if (voicePhaseRef.current !== 'listening') {
          rolloverTimerRef.current = window.setTimeout(maybeRollover, 5_000);
          return;
        }
        reconnectRequestedRef.current = true;
        setError('Refreshing the voice connection before the hosting time limit; your conversation will be restored…');
        // Keep the phase at the safe listening boundary until onDisconnected
        // decides whether this planned rollover can be resumed.
        setStatus('connecting');
        void client.disconnect().catch(() => {});
      };
      if (!selectedTextOnly) rolloverTimerRef.current = window.setTimeout(maybeRollover, VOICE_CONNECTION_ROLLOVER_MS);
      lastHeartbeatAckRef.current = Date.now();
      if (greetingGateRequired && !prewarmSession) {
        prewarmGreetingGuardTimer = window.setTimeout(() => {
          prewarmGreetingGuardTimer = null;
          if (
            runController.signal.aborted
            || clientRef.current !== client
            || prewarmGreetingMicReleased
          ) return;
          sessionFailed = true;
          setError('The opening greeting did not finish playing. Your microphone has not been activated. End this test call and start a new one.');
          voicePhaseRef.current = 'error';
          setStatus('error');
          void client.disconnect().catch(() => {});
        }, 30_000);
      }
      await client.connect({ wsUrl: websocketUrl, token: tokenData.token });
      if (!runController.signal.aborted && clientRef.current === client && !sessionFailed) {
        // Pipecat only permits sendClientMessage after connect() has resolved.
        startupMetricQueue.markReady();
        if (prewarmSession) {
          prewarmTransportReadyRef.current = true;
          if (prewarmServerReadyRef.current) {
            schedulePrewarmRefresh();
            setPrewarming(false);
            setPrewarmReady(true);
            setError('');
            voicePhaseRef.current = 'idle';
            setStatus('idle');
          }
        }
      }
      await flushStartupPrebuffer();
      logStartup('assistant-connection-ready');
      if (runController.signal.aborted || clientRef.current !== client || sessionFailed) {
        if (clientRef.current === client) clientRef.current = null;
        await client.disconnect().catch(() => {});
      } else if (clientRef.current === client && !selectedTextOnly) {
        heartbeatRef.current = window.setInterval(() => {
          if (clientRef.current !== client) return;
          const heartbeatNow = Date.now();
          const heartbeatExpired = hasVoiceHeartbeatExpired(lastHeartbeatAckRef.current, heartbeatNow);
          if (shouldRecoverFromHeartbeatTimeout(
            lastHeartbeatAckRef.current,
            lastVoiceActivityRef.current,
            heartbeatNow,
          )) {
            reconnectRequestedRef.current = true;
            console.warn('[CounselDesk voice transport]', {
              event: 'heartbeat-ack-timeout',
              sessionId: voiceSessionIdRef.current ?? 'unavailable',
              lastAckAgeMs: heartbeatNow - lastHeartbeatAckRef.current,
              lastVoiceActivityAgeMs: heartbeatNow - lastVoiceActivityRef.current,
              lastAcceptedSequence: lastHeartbeatAckSequenceRef.current,
              lastSentSequence: heartbeatSequenceRef.current,
              timeoutMs: VOICE_HEARTBEAT_TIMEOUT_MS,
              at: new Date().toISOString(),
            });
            setError('The voice server stopped responding. Reconnecting and restoring the conversation…');
            setStatus('connecting');
            if (heartbeatRef.current !== null) window.clearInterval(heartbeatRef.current);
            heartbeatRef.current = null;
            void client.disconnect().catch(() => {});
            return;
          }
          if (heartbeatExpired) {
            console.debug('[CounselDesk voice transport]', {
              event: 'heartbeat-stale-but-voice-active',
              sessionId: voiceSessionIdRef.current ?? 'unavailable',
              lastAckAgeMs: heartbeatNow - lastHeartbeatAckRef.current,
              lastVoiceActivityAgeMs: heartbeatNow - lastVoiceActivityRef.current,
              lastAcceptedSequence: lastHeartbeatAckSequenceRef.current,
              lastSentSequence: heartbeatSequenceRef.current,
            });
          }
          try {
            const sequence = ++heartbeatSequenceRef.current;
            client.sendClientMessage('repair.active.heartbeat', { at: Date.now(), sequence });
            console.debug('[CounselDesk voice transport]', {
              event: 'heartbeat-sent',
              sequence,
              lastAckAgeMs: Date.now() - lastHeartbeatAckRef.current,
              at: new Date().toISOString(),
            });
          } catch (cause) {
            const errorName = cause && typeof cause === 'object' && 'name' in cause
              ? String(cause.name)
              : 'UnknownError';
            console.warn('[CounselDesk voice transport]', {
              event: 'heartbeat-send-failed',
              errorName,
              at: new Date().toISOString(),
            });
            reconnectRequestedRef.current = true;
            setStatus('connecting');
            void client.disconnect().catch(() => {});
          }
        }, VOICE_HEARTBEAT_INTERVAL_MS);
      }
    } catch (cause) {
      if (!runController.signal.aborted) {
        sessionFailed = true;
        const connectError = websocketConnectAttempted ? getVoiceConnectError(cause) : null;
        setError(connectError ?? (cause instanceof Error ? cause.message : 'Could not start the voice test. Please try again.'));
        setPrewarming(false);
        setPrewarmReady(false);
        recordClientDiagnostic('voice_start_failed', 'error', { fatal: true, provider: 'transport' });
        voicePhaseRef.current = 'error';
        setStatus('error');
        if (heartbeatRef.current !== null) window.clearInterval(heartbeatRef.current);
        heartbeatRef.current = null;
        if (rolloverTimerRef.current !== null) window.clearTimeout(rolloverTimerRef.current);
        rolloverTimerRef.current = null;
        if (resumeAckTimerRef.current !== null) window.clearTimeout(resumeAckTimerRef.current);
        resumeAckTimerRef.current = null;
        const client = clientRef.current;
        clientRef.current = null;
        setAudioClient(null);
        if (client) await client.disconnect().catch(() => {});
      }
    } finally {
      if (startGenerationRef.current === runId) {
        if (runAbortRef.current === runController) runAbortRef.current = null;
        startingRef.current = false;
      }
    }
  }

  function stop() {
    const shouldRewarmAfterCall = shouldRewarmAfterCallRef.current;
    shouldRewarmAfterCallRef.current = false;
    if (textSmokeRef.current.timeout !== null) window.clearTimeout(textSmokeRef.current.timeout);
    textSmokeRef.current = { running: false, step: 0, toolRequired: false, toolSeen: false, toolSucceeded: false, toolErrorCode: null, awaitingAssistantResponse: false, timeout: null };
    if (textScriptRef.current.timeout !== null) window.clearTimeout(textScriptRef.current.timeout);
    textScriptRef.current = { running: false, messages: [], index: -1, awaitingAssistantResponse: false, timeout: null };
    setTextScriptRunning(false);
    setTextSmokeRunning(false);
    startGenerationRef.current += 1;
    startingRef.current = false;
    if (prewarmRetryTimerRef.current !== null) window.clearTimeout(prewarmRetryTimerRef.current);
    prewarmRetryTimerRef.current = null;
    runAbortRef.current?.abort();
    runAbortRef.current = null;
    activatePrewarmedSessionRef.current = null;
    prewarmStartRequestedRef.current = false;
    prewarmServerReadyRef.current = false;
    prewarmTransportReadyRef.current = false;
    setPrewarming(false);
    setPrewarmReady(false);
    if (heartbeatRef.current !== null) window.clearInterval(heartbeatRef.current);
    heartbeatRef.current = null;
    if (endCallTimerRef.current !== null) window.clearTimeout(endCallTimerRef.current);
    endCallTimerRef.current = null;
    clearTurnResponseTimer();
    if (recoveryTimerRef.current !== null) window.clearTimeout(recoveryTimerRef.current);
    recoveryTimerRef.current = null;
    if (rolloverTimerRef.current !== null) window.clearTimeout(rolloverTimerRef.current);
    rolloverTimerRef.current = null;
    if (resumeAckTimerRef.current !== null) window.clearTimeout(resumeAckTimerRef.current);
    resumeAckTimerRef.current = null;
    reconnectRequestedRef.current = false;
    const client = clientRef.current;
    clientRef.current = null;
    microphoneRecoveryActionRef.current = null;
    const prebuffer = voicePrebufferRef.current;
    voicePrebufferRef.current = null;
    if (prebuffer) void prebuffer.stop();
    pendingFunctionCallIdsRef.current.clear();
    setAudioClient(null);
    if (client) void client.disconnect().catch(() => {});
    textOnlyRef.current = false;
    setTextOnly(false);
    serverReadyRef.current = false;
    transportConnectedRef.current = false;
    voicePhaseRef.current = 'disconnected';
    setStatus('disconnected');
    setPending(null);
    pendingRef.current = null;
    approvalInFlightRef.current = false;
    if (shouldRewarmAfterCall && !textOnly) {
      prewarmRetryCountRef.current = 0;
      setPrewarming(true);
      setPrewarmReady(false);
      setError('');
      prewarmRetryTimerRef.current = window.setTimeout(() => {
        prewarmRetryTimerRef.current = null;
        if (!clientRef.current && !startingRef.current && !runAbortRef.current) {
          void start({ prewarm: true });
        }
      }, 250);
    }
  }

  function decide(approved: boolean) {
    if (pending) {
      approvalInFlightRef.current = approved;
      clientRef.current?.sendClientMessage('repair.approval.response', { approvalId: pending.approvalId, approved });
      if (approved) appendTranscript({ role: 'system', text: 'Approval submitted. Waiting for the booking result…' });
    }
    if (!approved) appendTranscript({ role: 'system', text: 'Consultation action was not approved. No change was made.' });
    setPending(null);
    pendingRef.current = null;
  }

  const live = !['idle', 'disconnected', 'error'].includes(status);
  const statusLabel: Record<VoiceStatus, string> = {
    idle: 'Ready to test', waking: 'Waking agent…', connecting: 'Connecting to assistant', listening: 'Listening', processing: 'Processing request', speaking: 'Assistant speaking', transfer_requested: 'Handoff requested', disconnected: 'Call ended', error: 'Connection needs attention',
  };
  const displayStatusLabel = status === 'connecting' && serverReadyRef.current && !textOnly && !microphoneReadyRef.current
    ? 'Connected · starting microphone'
    : textOnly && status === 'listening'
      ? 'Ready for typed input'
      : statusLabel[status];
  const minutes = String(Math.floor(elapsed / 60)).padStart(2, '0');
  const seconds = String(elapsed % 60).padStart(2, '0');
  const visibleError = microphoneIssue || error || (!tenant.agentUrl?.trim() ? 'The shared Vercel voice runtime URL is missing.' : '');

  return <>
    <BotAudioOutput
      client={textOnly ? null : audioClient}
      onPlaybackBlocked={(cause) => {
        const failure = getAudioPlaybackFailure(cause);
        if (failure) setError(failure.message);
      }}
    />
    <div className="voice-layout">
    <section className="voice-stage panel">
      <div className="voice-stage-top"><div><div className="eyebrow">LIVE BROWSER SESSION</div><h2>{tenant.name}</h2></div><span className={`call-state ${live ? 'live' : 'done'}`}><i />{displayStatusLabel}</span></div>
      <div className={`voice-circle ${status}`}><div className="voice-circle-inner"><div className="voice-ring ring-one" /><div className="voice-ring ring-two" />{status === 'error' ? <ShieldAlert size={27} /> : status === 'disconnected' ? <MicOff size={25} /> : <AudioLines size={28} />}</div></div>
      <div className="voice-timer">{minutes}:{seconds}</div>
      <p className="voice-caption">{textOnly
        ? 'Typed-message mode is connected to the real firm receptionist. No microphone or browser audio is requested.'
        : prewarming
          ? 'Preparing the voice session in the background. Your microphone stays off until you start.'
          : prewarmReady
            ? 'The voice session is ready. Your microphone stays off until you start.'
            : status === 'idle'
          ? 'Your microphone is off until you begin a voice test.'
          : status === 'waking'
            ? 'Checking the shared voice runtime.'
            : status === 'listening'
              ? 'Briefly describe the legal help you are seeking. Do not share confidential matter details before conflict screening.'
              : status === 'speaking'
                ? 'Listen to the response, or speak to interrupt.'
                : status === 'transfer_requested'
                  ? 'A handoff event has been recorded for firm staff. No phone transfer occurred.'
                  : status === 'disconnected'
                    ? 'The test session has ended.'
                    : displayStatusLabel + '…'}</p>
      {visibleError && <div className="alert error voice-error">{visibleError}</div>}
      {live && elapsed >= 240 && <div className="alert voice-error">This browser connection is being refreshed before its hosting time limit. CounselDesk will restore the visible conversation automatically unless an approval is pending.</div>}
      <div className="voice-controls">
        {live && !textOnly && microphoneIssue && (
          <button
            className="button secondary"
            onClick={() => microphoneRecoveryActionRef.current?.()}
            disabled={!microphoneRecoveryActionRef.current}
          >
            Retry microphone
          </button>
        )}
        {live ? (
          <button className="button danger" onClick={stop}><CircleStop size={17} /> End test call</button>
        ) : (
          <>
            <button
              className="button primary"
              disabled={prewarming}
              onClick={() => {
                if (prewarmReady && activatePrewarmedSessionRef.current) {
                  void activatePrewarmedSessionRef.current();
                } else {
                  void start({ textOnly: false });
                }
              }}
            ><Phone size={16} /> {prewarming ? 'Preparing voice…' : 'Start voice test'}</button>
            <button className="button secondary" onClick={() => void start({ textOnly: true })}>Start text-only test</button>
          </>
        )}
      </div>
      <div className="audio-privacy"><ShieldAlert size={14} /> {textOnly ? 'No microphone permission or audio stream is used in this session.' : 'Voice audio streams live and is not recorded.'}</div>
    </section>
    <section className="transcript-panel panel">
      <div className="panel-head"><div><div className="eyebrow">CONVERSATION</div><h2>Live transcript</h2></div><span className="mini-badge">{textOnly ? 'TEXT-ONLY TEST' : 'VOICE TEST'}</span></div>
      <div className="transcript-list" ref={transcriptRef}>{transcript.length ? transcript.map((item, index) => <div className={`transcript-line ${item.role}`} key={index}><span>{item.role === 'assistant' ? 'ASSISTANT' : item.role === 'user' ? 'CALLER' : 'SYSTEM'}</span><p>{item.text}</p></div>) : <div className="transcript-empty"><Headphones size={22} /><p>Start a test call to see the conversation here.</p></div>}</div>
      {live && textOnly && (
        <div className="text-test-controls">
          <label className="field-label">Send a caller message</label>
          <textarea
            className="textarea"
            rows={2}
            value={textDraft}
            onChange={(event) => setTextDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault();
                void sendTextMessage();
              }
            }}
            placeholder="Type what a caller would say…"
            disabled={!serverReadyRef.current || pendingFunctionCallIdsRef.current.size > 0 || sendingText || textSmokeRunning || textScriptRunning}
          />
          <div className="voice-controls">
            <button className="button primary" onClick={() => void sendTextMessage()} disabled={!serverReadyRef.current || pendingFunctionCallIdsRef.current.size > 0 || !textDraft.trim() || sendingText || textSmokeRunning || textScriptRunning}>
              {sendingText ? 'Sending…' : 'Send message'}
            </button>
            <button className="button secondary" onClick={runTextSmokeTest} disabled={!serverReadyRef.current || pendingFunctionCallIdsRef.current.size > 0 || textSmokeRunning || textScriptRunning || sendingText}>
              {textSmokeRunning ? 'Running smoke test…' : 'Run 3-step text smoke test'}
            </button>
          </div>
          <label className="field-label">Custom test script <small>One caller message per line · up to 20 turns · 4,000 characters each</small></label>
          <textarea
            className="textarea"
            rows={4}
            value={textScriptDraft}
            onChange={(event) => setTextScriptDraft(event.target.value)}
            placeholder={'I want to book a consultation.\nCan you check next week? Do not book anything.'}
            disabled={!serverReadyRef.current || pendingFunctionCallIdsRef.current.size > 0 || textSmokeRunning || textScriptRunning || sendingText}
          />
          <div className="voice-controls">
            <button className="button secondary" onClick={runCustomTextScript} disabled={!serverReadyRef.current || pendingFunctionCallIdsRef.current.size > 0 || textSmokeRunning || textScriptRunning || sendingText}>
              {textScriptRunning ? 'Running custom script…' : 'Run custom text script'}
            </button>
          </div>
        </div>
      )}
      {live && sttStatus && (
        <div className="inline-notice">
          Speech recognition: {sttStatus.provider} · {sttStatus.state}
          {sttStatus.errorCode ? ' · ' + sttStatus.errorCode : ''}
          {textOnly ? ' · Audio input disabled in this test' : ''}
        </div>
      )}
      <div className="transcript-footer"><Mic size={14} /> {live ? (textOnly ? 'Typed text · No microphone requested' : microphoneReadyRef.current ? 'Microphone connected · Browser audio' : 'Assistant connected · Microphone starting') : 'No active microphone'}<span className={live ? 'status-dot mint' : 'status-dot'} /></div>
    </section>
    {pending && <div className="modal-backdrop"><section className="modal-card confirm-modal" role="dialog" aria-modal="true" aria-labelledby="consultation-confirmation-title"><div className="confirm-icon"><ShieldAlert size={20} /></div><div className="eyebrow">CALLER APPROVAL REQUIRED</div><h2 id="consultation-confirmation-title">Confirm consultation action</h2><p>{pending.summary}</p><div className="confirm-warning">Nothing will be changed until you approve this action.</div><div className="modal-actions"><button className="button ghost" onClick={() => decide(false)}><X size={15} /> Don’t proceed</button><button className="button primary" onClick={() => decide(true)}><Check size={15} /> Approve action</button></div></section></div>}
    </div>
    <section className="panel voice-diagnostic-panel">
      <div className="panel-head">
        <div>
          <div className="eyebrow">HUMAN TEST AUDIT LOG</div>
          <h2>Recent voice diagnostics</h2>
          <p>Content-free error and lifecycle records from browser tests and the firm voice runtime. Caller messages, credentials and provider payloads are not displayed here.</p>
        </div>
        <button className="button secondary" onClick={() => void refreshDiagnostics()} disabled={diagnosticsLoading}>
          {diagnosticsLoading ? 'Refreshing…' : 'Refresh log'}
        </button>
      </div>
      {diagnosticsError && <div className="alert warning">{diagnosticsError}</div>}
      {diagnostics.length > 0 ? (
        <div className="readiness-list">
          {diagnostics.slice(0, 30).map((event) => {
            const testResults = Array.isArray(event.details.results)
              ? event.details.results.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
              : [];
            const testSummary = testResults.map((item) => {
              const id = typeof item.id === 'string' ? item.id : 'check';
              const result = typeof item.status === 'string' ? item.status : 'unknown';
              return `${id}: ${result}`;
            }).join(' · ');
            const hasTestFailure = testResults.some((item) => item.status === 'failed');
            const severity = typeof event.details.severity === 'string'
              ? event.details.severity
              : hasTestFailure ? 'error' : 'info';
            const code = typeof event.details.code === 'string'
              ? event.details.code
              : event.event_type === 'integration_test_run' ? 'provider_test_run' : 'no_code';
            const provider = typeof event.details.provider === 'string' ? event.details.provider : 'unknown';
            const stage = event.event_type.replace(/^voice\./, '');
            return <div className="readiness-row diagnostic-event" key={event.id}>
              <span className="provider-name">
                <strong>{stage}</strong>
                <small>{testSummary ? `${testSummary} · ` : ''}{code} · {provider} · {new Date(event.created_at).toLocaleString()}</small>
              </span>
              <span className={`readiness-state ${severity === 'error' ? 'failed' : severity === 'warning' ? 'warning' : ''}`}>
                <i />{severity}
              </span>
            </div>;
          })}
        </div>
      ) : (
        <div className="panel empty-activity">
          {diagnosticsLoading ? 'Loading diagnostic history…' : 'No voice diagnostics have been saved for this firm yet.'}
        </div>
      )}
    </section>
  </>;
}
