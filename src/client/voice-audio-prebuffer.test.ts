import assert from 'node:assert/strict';
import { test } from 'node:test';
import { VoiceAudioPrebuffer } from './voice-audio-prebuffer.js';

interface FakeProcessor {
  onaudioprocess: ((event: AudioProcessingEvent) => void) | null;
  connect: () => void;
  disconnect: () => void;
}

function installAudioMocks() {
  let lastContext: FakeAudioContext | null = null;
  let trackStopped = false;

  class FakeAudioContext {
    sampleRate = 48_000;
    state: AudioContextState = 'running';
    destination = {};
    processor: FakeProcessor | null = null;

    resume(): Promise<void> {
      this.state = 'running';
      return Promise.resolve();
    }

    createMediaStreamSource() {
      return { connect: () => undefined, disconnect: () => undefined };
    }

    createScriptProcessor(): FakeProcessor {
      this.processor = {
        onaudioprocess: null,
        connect: () => undefined,
        disconnect: () => undefined,
      };
      return this.processor;
    }

    close(): Promise<void> {
      this.state = 'closed';
      return Promise.resolve();
    }

    constructor() {
      lastContext = this;
    }
  }

  const originalAudioContext = Object.getOwnPropertyDescriptor(globalThis, 'AudioContext');
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const stream = {
    getTracks: () => [{ stop: () => { trackStopped = true; } }],
  };

  Object.defineProperty(globalThis, 'AudioContext', {
    configurable: true,
    writable: true,
    value: FakeAudioContext as unknown as typeof AudioContext,
  });
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: async () => stream as unknown as MediaStream,
      },
    },
  });

  return {
    get context(): FakeAudioContext {
      assert.ok(lastContext);
      return lastContext;
    },
    get trackStopped(): boolean {
      return trackStopped;
    },
    restore() {
      if (originalAudioContext) Object.defineProperty(globalThis, 'AudioContext', originalAudioContext);
      else Reflect.deleteProperty(globalThis, 'AudioContext');
      if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
      else Reflect.deleteProperty(globalThis, 'navigator');
    },
  };
}

function emitAudioBlock(context: ReturnType<typeof installAudioMocks>['context'], amplitude: number) {
  assert.ok(context.processor?.onaudioprocess);
  const input = new Float32Array(2_048).fill(amplitude);
  const output = new Float32Array(2_048);
  context.processor.onaudioprocess({
    inputBuffer: { getChannelData: () => input },
    outputBuffer: { getChannelData: () => output },
  } as unknown as AudioProcessingEvent);
  assert.ok(output.every((sample) => sample === 0), 'prebuffer must never play microphone audio back');
}

function combine(chunks: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

test('prebuffer preserves speech with pre-roll and trailing silence as ordered 16 kHz PCM16 chunks', async () => {
  const mocks = installAudioMocks();
  const prebuffer = new VoiceAudioPrebuffer({ maxBufferSeconds: 8 });
  try {
    await prebuffer.start();
    for (let i = 0; i < 6; i++) emitAudioBlock(mocks.context, 0);
    emitAudioBlock(mocks.context, 0.03);
    emitAudioBlock(mocks.context, 0.03);
    for (let i = 0; i < 20; i++) emitAudioBlock(mocks.context, 0);

    const chunks = prebuffer.drainPcm16Chunks(16_000, 100);
    assert.ok(chunks.length > 0);
    assert.ok(chunks.every((chunk) => chunk.length > 0 && chunk.length <= 3_200 && chunk.length % 2 === 0));

    const pcm16 = combine(chunks);
    const samples = new DataView(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
    let containsSpeech = false;
    for (let offset = 0; offset < pcm16.length; offset += 2) {
      if (samples.getInt16(offset, true) !== 0) {
        containsSpeech = true;
        break;
      }
    }
    assert.equal(containsSpeech, true, 'speech captured before transport readiness must be present in the drained audio');
  } finally {
    await prebuffer.stop();
    mocks.restore();
  }
});

test('prebuffer can be drained once, continue capturing during microphone handoff, then drain the tail', async () => {
  const mocks = installAudioMocks();
  const prebuffer = new VoiceAudioPrebuffer({ maxBufferSeconds: 8 });
  try {
    await prebuffer.start();
    for (let i = 0; i < 2; i++) emitAudioBlock(mocks.context, 0.03);

    const initialChunks = prebuffer.drainPcm16Chunks(16_000, 100);
    assert.ok(initialChunks.length > 0, 'speech captured before the socket becomes ready should be drained first');
    assert.equal(prebuffer.bufferedSeconds, 0);

    // Model the short handoff interval while WavMediaManager obtains its own mic.
    for (let i = 0; i < 2; i++) emitAudioBlock(mocks.context, 0.025);
    assert.ok(prebuffer.bufferedSeconds > 0, 'capture must continue after the initial drain');

    const handoffChunks = prebuffer.drainPcm16Chunks(16_000, 100);
    assert.ok(handoffChunks.length > 0, 'speech spoken during microphone acquisition must be drainable');
    assert.equal(prebuffer.bufferedSeconds, 0);
  } finally {
    await prebuffer.stop();
    mocks.restore();
  }
});

test('prebuffer does not enqueue low-level silence or sub-threshold noise', async () => {
  const mocks = installAudioMocks();
  const prebuffer = new VoiceAudioPrebuffer({ maxBufferSeconds: 8 });
  try {
    await prebuffer.start();
    for (let i = 0; i < 8; i++) emitAudioBlock(mocks.context, 0.001);
    assert.equal(prebuffer.bufferedSeconds, 0);
    assert.deepEqual(prebuffer.drainPcm16Chunks(16_000, 100), []);
  } finally {
    await prebuffer.stop();
    mocks.restore();
  }
});

test('prebuffer remains bounded and reports dropped audio when speech exceeds its configured window', async () => {
  const mocks = installAudioMocks();
  let droppedSeconds = 0;
  const prebuffer = new VoiceAudioPrebuffer({
    maxBufferSeconds: 2,
    onOverflow: (seconds) => { droppedSeconds += seconds; },
  });
  try {
    await prebuffer.start();
    for (let i = 0; i < 120; i++) emitAudioBlock(mocks.context, 0.03);
    assert.ok(prebuffer.bufferedSeconds <= 2);
    assert.ok(droppedSeconds > 0);
    assert.ok(prebuffer.droppedSeconds > 0);
  } finally {
    await prebuffer.stop();
    mocks.restore();
  }
});

test('stop closes the capture context and releases the microphone track', async () => {
  const mocks = installAudioMocks();
  const prebuffer = new VoiceAudioPrebuffer();
  await prebuffer.start();
  const context = mocks.context;
  await prebuffer.stop();
  assert.equal(context.state, 'closed');
  assert.equal(mocks.trackStopped, true);
  mocks.restore();
});
