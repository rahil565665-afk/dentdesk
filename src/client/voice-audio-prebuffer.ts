export interface VoiceAudioPrebufferOptions {
  maxBufferSeconds?: number;
  onOverflow?: (droppedSeconds: number) => void;
}

/**
 * Captures microphone audio immediately when Start is clicked, before the
 * Vercel/Pipecat WebSocket is ready. The bounded PCM queue is drained and sent
 * to the authenticated Vercel runtime before the normal microphone stream starts.
 * No audio is persisted outside memory.
 */
export class VoiceAudioPrebuffer {
  private context: AudioContext | null = null;
  private microphoneStream: MediaStream | null = null;
  private destination: MediaStreamAudioDestinationNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private processor: ScriptProcessorNode | null = null;
  private queue: Float32Array[] = [];
  private queuedSamples = 0;
  private maxQueuedSamples = 0;
  private sampleRate = 48_000;
  private started = false;
  private streaming = false;
  private liveMode = false;
  private playbackActive = false;
  private stopped = false;
  private overflowSamples = 0;
  private speechActive = false;
  private trailingSilenceSamples = 0;
  private preRoll: Float32Array[] = [];
  private readonly maxBufferSeconds: number;
  private readonly onOverflow?: (droppedSeconds: number) => void;

  constructor(options: VoiceAudioPrebufferOptions = {}) {
    this.maxBufferSeconds = Math.max(2, Math.min(12, options.maxBufferSeconds ?? 8));
    this.onOverflow = options.onOverflow;
  }

  async start(signal?: AbortSignal): Promise<MediaStream> {
    if (this.started && this.destination) return this.destination.stream;
    if (this.stopped) throw new Error('The microphone prebuffer has already been stopped.');
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('This browser does not support microphone capture.');
    }

    // Start both operations from the original Start click so the AudioContext
    // can be unlocked while the browser is prompting for microphone access.
    const context = new AudioContext({ latencyHint: 'interactive' });
    this.context = context;
    this.sampleRate = context.sampleRate;
    this.maxQueuedSamples = Math.ceil(this.sampleRate * this.maxBufferSeconds);
    const resumePromise = context.resume();
    const mediaPromise = navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    });

    try {
      const stream = await mediaPromise;
      if (signal?.aborted || this.stopped) {
        stream.getTracks().forEach((track) => track.stop());
        throw new DOMException('Voice start was cancelled.', 'AbortError');
      }
      await resumePromise;
      if (signal?.aborted || this.stopped) {
        stream.getTracks().forEach((track) => track.stop());
        throw new DOMException('Voice start was cancelled.', 'AbortError');
      }

      this.microphoneStream = stream;
      this.destination = context.createMediaStreamDestination();
      this.source = context.createMediaStreamSource(stream);
      this.processor = context.createScriptProcessor(2048, 1, 1);
      this.processor.onaudioprocess = (event) => this.processAudio(event);
      this.source.connect(this.processor);
      // The processor output is routed to a non-audible MediaStreamDestination.
      // Before WebRTC starts it emits silence while collecting the PCM queue.
      this.processor.connect(this.destination);
      this.started = true;
      return this.destination.stream;
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  /**
   * Drain captured caller speech into little-endian mono PCM16 chunks.
   * The caller sends these chunks over the authenticated Vercel control
   * socket before enabling the normal Pipecat microphone stream.
   */
  drainPcm16Chunks(targetSampleRate = 16_000, chunkDurationMs = 100): Uint8Array[] {
    if (!this.started || this.stopped || this.sampleRate <= 0) return [];
    const blocks = [...this.queue];
    const totalSamples = blocks.reduce((sum, block) => sum + block.length, 0);
    this.queue = [];
    this.queuedSamples = 0;
    this.preRoll = [];
    this.speechActive = false;
    this.trailingSilenceSamples = 0;
    if (totalSamples === 0) return [];

    const source = new Float32Array(totalSamples);
    let writeOffset = 0;
    for (const block of blocks) {
      source.set(block, writeOffset);
      writeOffset += block.length;
    }

    const outputLength = Math.max(1, Math.floor(totalSamples * targetSampleRate / this.sampleRate));
    const pcm16 = new Uint8Array(outputLength * 2);
    const view = new DataView(pcm16.buffer);
    const scale = this.sampleRate / targetSampleRate;
    for (let i = 0; i < outputLength; i++) {
      const sourcePosition = i * scale;
      const leftIndex = Math.min(totalSamples - 1, Math.floor(sourcePosition));
      const rightIndex = Math.min(totalSamples - 1, leftIndex + 1);
      const fraction = sourcePosition - leftIndex;
      const left = source[leftIndex] ?? 0;
      const right = source[rightIndex] ?? left;
      const sample = Math.max(-1, Math.min(1, left + (right - left) * fraction));
      const pcmValue = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
      view.setInt16(i * 2, Math.round(pcmValue), true);
    }

    const samplesPerChunk = Math.max(160, Math.floor(targetSampleRate * chunkDurationMs / 1_000));
    const chunks: Uint8Array[] = [];
    for (let offset = 0; offset < outputLength; offset += samplesPerChunk) {
      const end = Math.min(outputLength, offset + samplesPerChunk);
      chunks.push(pcm16.slice(offset * 2, end * 2));
    }
    return chunks;
  }

  /** Start replaying buffered PCM into the WebRTC audio track. */
  startStreaming(): void {
    if (!this.started || !this.destination || this.stopped) {
      throw new Error('The microphone prebuffer is not ready.');
    }
    if (this.streaming) return;
    this.streaming = true;
    this.pumpBufferedAudio();
  }

  get bufferedSeconds(): number {
    return this.sampleRate > 0 ? this.queuedSamples / this.sampleRate : 0;
  }

  get droppedSeconds(): number {
    return this.sampleRate > 0 ? this.overflowSamples / this.sampleRate : 0;
  }

  private processAudio(event: AudioProcessingEvent): void {
    if (this.stopped) return;
    const input = event.inputBuffer.getChannelData(0);
    const output = event.outputBuffer.getChannelData(0);
    output.fill(0);

    if (this.liveMode) {
      output.set(input.subarray(0, output.length));
      return;
    }

    // Do not fill the prebuffer with seconds of silence while the caller waits
    // for the connection. Keep a short pre-roll and trailing-silence window
    // around detected speech, preserving phrase boundaries without replaying
    // long stretches of empty microphone audio.
    this.captureSpeech(input);
  }

  private captureSpeech(samples: Float32Array): void {
    let energy = 0;
    let peak = 0;
    for (let i = 0; i < samples.length; i++) {
      const value = samples[i] ?? 0;
      energy += value * value;
      peak = Math.max(peak, Math.abs(value));
    }
    const rms = Math.sqrt(energy / Math.max(1, samples.length));
    const hasSpeechEnergy = rms >= 0.0045 || peak >= 0.018;

    if (hasSpeechEnergy) {
      if (!this.speechActive) {
        for (const block of this.preRoll) this.enqueue(block);
        this.preRoll = [];
        this.speechActive = true;
      }
      this.trailingSilenceSamples = 0;
      this.enqueue(samples);
      return;
    }

    if (this.speechActive) {
      this.enqueue(samples);
      this.trailingSilenceSamples += samples.length;
      if (this.trailingSilenceSamples >= Math.floor(this.sampleRate * 0.55)) {
        this.speechActive = false;
        this.trailingSilenceSamples = 0;
        this.preRoll = [];
      }
      return;
    }

    this.preRoll.push(new Float32Array(samples));
    while (this.preRoll.length > 4) this.preRoll.shift();
  }

  private enqueue(samples: Float32Array): void {
    if (samples.length === 0) return;
    const copy = new Float32Array(samples);
    this.queue.push(copy);
    this.queuedSamples += copy.length;
    while (this.queuedSamples > this.maxQueuedSamples && this.queue.length > 1) {
      const dropped = this.queue.shift();
      if (!dropped) break;
      this.queuedSamples -= dropped.length;
      this.overflowSamples += dropped.length;
      this.onOverflow?.(dropped.length / this.sampleRate);
    }
  }

  private pumpBufferedAudio(): void {
    if (this.stopped || !this.streaming || this.playbackActive || !this.context || !this.destination) return;
    const next = this.queue.shift();
    if (!next) {
      this.queuedSamples = 0;
      this.liveMode = true;
      return;
    }

    this.queuedSamples = Math.max(0, this.queuedSamples - next.length);
    this.playbackActive = true;
    const audioBuffer = this.context.createBuffer(1, next.length, this.sampleRate);
    audioBuffer.getChannelData(0).set(next);
    const source = this.context.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(this.destination);
    source.onended = () => {
      source.disconnect();
      this.playbackActive = false;
      if (!this.stopped) this.pumpBufferedAudio();
    };
    source.start();
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.streaming = false;
    if (this.processor) {
      this.processor.onaudioprocess = null;
      this.processor.disconnect();
      this.processor = null;
    }
    this.source?.disconnect();
    this.source = null;
    this.microphoneStream?.getTracks().forEach((track) => track.stop());
    this.microphoneStream = null;
    this.destination?.stream.getTracks().forEach((track) => track.stop());
    this.destination = null;
    this.queue = [];
    this.preRoll = [];
    this.queuedSamples = 0;
    const context = this.context;
    this.context = null;
    if (context && context.state !== 'closed') {
      try {
        await context.close();
      } catch {
        // The browser may already have closed the audio context during teardown.
      }
    }
  }
}
