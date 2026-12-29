export type GeminiLiveEvent = Record<string, unknown> & { event_type?: string };

export interface GeminiLiveWebRTCOptions {
  interactionId: string;
  authToken: string;
  mediaStream: MediaStream;
  audioElement: HTMLAudioElement;
  onEvent: (event: GeminiLiveEvent) => void;
  onState?: (state: 'connecting' | 'connected' | 'reconnecting' | 'disconnected') => void;
  onError?: (error: Error) => void;
}

const API_ORIGIN = 'https://generativelanguage.googleapis.com';
const API_VERSION = 'v1beta';
const DATA_CHANNEL_LABEL = 'events';
const CONNECTION_TIMEOUT_MS = 30_000;
const MAX_RECONNECTIONS = 4;

/**
 * Browser-side Gemini Live Interactions WebRTC transport.
 * Only the interaction-scoped ephemeral auth token is ever sent to Google.
 */
export class GeminiLiveWebRTCClient {
  private readonly options: GeminiLiveWebRTCOptions;
  private peer: RTCPeerConnection | null = null;
  private channel: RTCDataChannel | null = null;
  private remoteStream: MediaStream | null = null;
  private connectGeneration = 0;
  private reconnectCount = 0;
  private reconnectPromise: Promise<void> | null = null;
  private hasConnected = false;
  private closed = false;
  private completing = false;

  constructor(options: GeminiLiveWebRTCOptions) {
    this.options = options;
  }

  async connect(): Promise<void> {
    if (this.closed) throw new Error('The Gemini WebRTC client has been closed.');
    this.options.onState?.(this.reconnectCount ? 'reconnecting' : 'connecting');
    await this.establishConnection();
    this.options.onState?.('connected');
  }

  get isConnected(): boolean {
    return !this.closed && this.channel?.readyState === 'open' && this.peer?.connectionState === 'connected';
  }

  send(event: Record<string, unknown>): void {
    const channel = this.channel;
    if (!channel || channel.readyState !== 'open') {
      throw new Error('Gemini WebRTC event channel is not connected.');
    }
    channel.send(JSON.stringify(event));
  }

  /** Sends a discrete text turn using the Live Interactions input event format. */
  sendText(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    this.send({
      event_type: 'input',
      content: [{ type: 'text', text: trimmed }],
    });
  }

  async complete(): Promise<void> {
    if (this.closed || this.completing) return;
    this.completing = true;
    try {
      if (this.channel?.readyState === 'open') {
        this.send({ event_type: 'interaction.complete' });
      }
    } catch (error) {
      this.options.onError?.(error instanceof Error ? error : new Error('Could not complete the Gemini interaction.'));
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.connectGeneration += 1;
    this.teardownPeer();
    this.options.audioElement.pause();
    this.options.audioElement.srcObject = null;
    this.options.onState?.('disconnected');
  }

  private async establishConnection(): Promise<void> {
    const generation = ++this.connectGeneration;
    this.teardownPeer();

    const peer = new RTCPeerConnection({
      iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
    });
    this.peer = peer;
    this.remoteStream = new MediaStream();
    peer.addEventListener('track', (event) => {
      if (generation !== this.connectGeneration || this.closed) return;
      const tracks = event.streams?.[0]?.getTracks() ?? [event.track];
      for (const track of tracks) {
        if (!this.remoteStream?.getTracks().some((existing) => existing.id === track.id)) {
          this.remoteStream?.addTrack(track);
        }
      }
      if (this.remoteStream && this.options.audioElement.srcObject !== this.remoteStream) {
        this.options.audioElement.srcObject = this.remoteStream;
        void this.options.audioElement.play().catch((error: unknown) => {
          this.options.onError?.(error instanceof Error ? error : new Error('Browser audio playback was blocked.'));
        });
      }
    });

    for (const track of this.options.mediaStream.getAudioTracks()) {
      peer.addTrack(track, this.options.mediaStream);
    }
    // The model sends audio only; explicitly request a remote audio receiver.
    if (!this.options.mediaStream.getAudioTracks().length) {
      peer.addTransceiver('audio', { direction: 'recvonly' });
    }

    const channel = peer.createDataChannel(DATA_CHANNEL_LABEL);
    this.channel = channel;
    channel.onmessage = (event) => {
      if (generation !== this.connectGeneration || this.closed) return;
      let payload: unknown;
      try {
        payload = JSON.parse(String(event.data));
      } catch {
        this.options.onError?.(new Error('Gemini sent an invalid WebRTC event.'));
        return;
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
      const message = payload as GeminiLiveEvent;
      this.options.onEvent(message);
      if (message.event_type === 'interaction.requires_reconnection') {
        void this.reconnect(generation);
      } else if (
        message.event_type === 'interaction.completed'
        || message.event_type === 'interaction.canceled'
        || message.event_type === 'interaction.cancelled'
      ) {
        void this.close();
      }
    };
    channel.onerror = () => {
      if (generation === this.connectGeneration && !this.closed) {
        this.options.onError?.(new Error('Gemini WebRTC event channel failed.'));
      }
    };
    peer.addEventListener('connectionstatechange', () => {
      if (generation !== this.connectGeneration || this.closed) return;
      if (peer.connectionState === 'failed' || peer.iceConnectionState === 'failed') {
        this.options.onError?.(new Error('Gemini WebRTC connection failed.'));
        void this.reconnect(generation);
      }
    });

    const timeout = window.setTimeout(() => {
      if (generation === this.connectGeneration && channel.readyState !== 'open') {
        this.options.onError?.(new Error('Timed out while connecting the Gemini WebRTC event channel.'));
        void this.reconnect(generation);
      }
    }, CONNECTION_TIMEOUT_MS);
    channel.addEventListener('open', () => {
      this.hasConnected = true;
      window.clearTimeout(timeout);
    }, { once: true });
    channel.addEventListener('close', () => {
      window.clearTimeout(timeout);
      if (generation === this.connectGeneration && this.hasConnected && !this.closed && !this.completing) {
        void this.reconnect(generation);
      }
    }, { once: true });

    try {
      const offer = await peer.createOffer();
      await peer.setLocalDescription(offer);
      const localSdp = peer.localDescription?.sdp;
      if (!localSdp) throw new Error('The browser did not create a WebRTC offer.');

      const response = await fetch(
        `${API_ORIGIN}/${API_VERSION}/interactions/${encodeURIComponent(this.options.interactionId)}:webrtc`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': this.options.authToken,
          },
          body: JSON.stringify({ offer_sdp: localSdp }),
          signal: AbortSignal.timeout(CONNECTION_TIMEOUT_MS),
        },
      );
      if (!response.ok) {
        throw new Error(`Gemini WebRTC signaling failed (HTTP ${response.status}). Check the firm's Gemini Live API access.`);
      }
      const answer = await response.json() as { answer_sdp?: unknown };
      if (typeof answer.answer_sdp !== 'string' || !answer.answer_sdp) {
        throw new Error('Gemini returned an invalid WebRTC answer.');
      }
      if (generation !== this.connectGeneration || this.closed) return;
      await peer.setRemoteDescription({ type: 'answer', sdp: answer.answer_sdp });
      await this.waitForChannelOpen(channel, generation);
    } catch (error) {
      window.clearTimeout(timeout);
      if (generation === this.connectGeneration && !this.closed) {
        this.teardownPeer();
      }
      throw error instanceof Error ? error : new Error('Gemini WebRTC setup failed.');
    }
  }

  private async waitForChannelOpen(channel: RTCDataChannel, generation: number): Promise<void> {
    if (channel.readyState === 'open') return;
    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error('Timed out waiting for Gemini WebRTC data channel.')), CONNECTION_TIMEOUT_MS);
      const cleanup = () => window.clearTimeout(timer);
      channel.addEventListener('open', () => {
        cleanup();
        resolve();
      }, { once: true });
      channel.addEventListener('error', () => {
        cleanup();
        reject(new Error('Gemini WebRTC data channel failed to open.'));
      }, { once: true });
      channel.addEventListener('close', () => {
        cleanup();
        reject(new Error('Gemini WebRTC data channel closed during setup.'));
      }, { once: true });
      if (generation !== this.connectGeneration) {
        cleanup();
        reject(new Error('Gemini WebRTC setup was superseded.'));
      }
    });
  }

  private reconnect(generation: number): Promise<void> {
    if (this.closed || this.completing || generation !== this.connectGeneration || !this.hasConnected) {
      return Promise.resolve();
    }
    if (this.reconnectPromise) return this.reconnectPromise;

    this.reconnectPromise = (async () => {
      this.options.onState?.('reconnecting');
      while (!this.closed && !this.completing && this.reconnectCount < MAX_RECONNECTIONS) {
        this.reconnectCount += 1;
        // Avoid a tight negotiation loop during a transient network outage,
        // while keeping the first recovery attempt quick for live callers.
        const delayMs = Math.min(250 * (2 ** (this.reconnectCount - 1)), 2_000);
        await new Promise<void>((resolve) => window.setTimeout(resolve, delayMs));
        if (this.closed || this.completing) return;

        try {
          await this.establishConnection();
          if (!this.closed && !this.completing) this.options.onState?.('connected');
          return;
        } catch (error) {
          this.options.onError?.(error instanceof Error ? error : new Error('Gemini WebRTC reconnect failed.'));
        }
      }

      if (!this.closed && !this.completing) {
        this.options.onError?.(new Error('Gemini WebRTC could not reconnect after several attempts.'));
        await this.close();
      }
    })().finally(() => {
      this.reconnectPromise = null;
    });

    return this.reconnectPromise;
  }

  private teardownPeer(): void {
    const channel = this.channel;
    this.channel = null;
    if (channel && channel.readyState !== 'closed') {
      channel.onmessage = null;
      channel.onopen = null;
      channel.onclose = null;
      channel.onerror = null;
      channel.close();
    }
    const peer = this.peer;
    this.peer = null;
    if (peer) {
      peer.getSenders().forEach((sender) => {
        try { sender.replaceTrack(null); } catch { /* Connection teardown. */ }
      });
      peer.close();
    }
    this.remoteStream = null;
  }
}
