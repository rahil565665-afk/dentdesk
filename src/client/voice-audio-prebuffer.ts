export interface VoiceAudioPrebufferOptions {
  maxBufferSeconds?: number;
  onOverflow?: (droppedSeconds: number) => void;
}

/**
 * Captures microphone audio immediately when Start is clicked, before either
 * Vercel's control socket or Google's WebRTC leg is ready. The output MediaStream
 * replays the bounded pre-connection PCM queue in order, then switches to live
 * microphone audio. No audio is persisted outside memory.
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

    if (!this.streaming) {
      this.enqueue(input);
      return;
    }
    if (this.liveMode) {
      output.set(input.subarray(0, output.length));
      return;
    }

    // While pre-connection audio is replaying, queue new microphone blocks
    // behind it. Once the queue has caught up, forward live audio directly.
    this.enqueue(input);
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
    audioBuffer.copyToChannel(next, 0);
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
