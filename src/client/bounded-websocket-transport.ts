import { WebSocketTransport } from '@pipecat-ai/websocket-transport';

const SAMPLE_RATE = 16_000;
const BYTES_PER_SAMPLE = 2;
const MAX_PRE_READY_BUFFER_SECONDS = 8;
const MAX_PRE_READY_BUFFER_BYTES = SAMPLE_RATE * BYTES_PER_SAMPLE * MAX_PRE_READY_BUFFER_SECONDS;

/**
 * WebSocketTransport with a bounded, in-memory PCM queue for the browser's
 * startup window. WavMediaManager starts from the Start gesture while the
 * authenticated Vercel connection and Pipecat RTVI handshake are still being
 * established. Audio is sent to the server in order as soon as the client is
 * ready; old frames are discarded only if the eight-second safety bound is
 * exceeded.
 */
export class BoundedWebSocketTransport extends WebSocketTransport {
  private readonly pendingAudio: ArrayBuffer[] = [];
  private pendingAudioBytes = 0;
  private flushingPendingAudio = false;
  private droppedAudioBytes = 0;

  override handleUserAudioStream(data: ArrayBuffer): void {
    if (this.state !== 'ready' || this.flushingPendingAudio) {
      this.enqueuePendingAudio(data);
      return;
    }

    super.handleUserAudioStream(data);
  }

  override sendReadyMessage(): void {
    super.sendReadyMessage();
    if (this.pendingAudio.length && !this.flushingPendingAudio) {
      this.flushingPendingAudio = true;
      void this.flushPendingAudio();
    }
  }

  private enqueuePendingAudio(data: ArrayBuffer): void {
    if (!data.byteLength) return;
    // Recorder buffers are not mutated by the transport, but copy them so the
    // queue is independent of any reusable browser AudioBuffer storage.
    const frame = data.slice(0);
    this.pendingAudio.push(frame);
    this.pendingAudioBytes += frame.byteLength;

    while (
      this.pendingAudioBytes > MAX_PRE_READY_BUFFER_BYTES
      && this.pendingAudio.length > 1
    ) {
      const dropped = this.pendingAudio.shift();
      if (!dropped) break;
      this.pendingAudioBytes -= dropped.byteLength;
      this.droppedAudioBytes += dropped.byteLength;
    }

    if (this.droppedAudioBytes >= MAX_PRE_READY_BUFFER_BYTES) {
      const droppedSeconds = this.droppedAudioBytes / (SAMPLE_RATE * BYTES_PER_SAMPLE);
      console.warn('[CounselDesk audio buffer]', {
        event: 'pre-ready-audio-overflow',
        droppedSeconds: Math.round(droppedSeconds * 100) / 100,
      });
      this.droppedAudioBytes = 0;
    }
  }

  private async flushPendingAudio(): Promise<void> {
    try {
      while (this.pendingAudio.length) {
        const frame = this.pendingAudio.shift();
        if (!frame) continue;
        this.pendingAudioBytes = Math.max(0, this.pendingAudioBytes - frame.byteLength);
        // Await each send to preserve the original microphone-frame order.
        await this._sendAudioInput(frame);
      }
    } finally {
      this.flushingPendingAudio = false;
      // New microphone frames may have arrived while the last send was pending.
      if (this.pendingAudio.length && this.state === 'ready') {
        this.flushingPendingAudio = true;
        void this.flushPendingAudio();
      }
    }
  }
}
