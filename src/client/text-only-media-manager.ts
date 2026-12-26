/**
 * MediaManager implementation for authenticated text-only Pipecat sessions.
 *
 * The WebSocket transport otherwise creates a DailyMediaManager by default.
 * Even with enableMic=false, Pipecat initializes that manager before sending
 * client-ready, which can invoke Daily/browser media setup and block a
 * text-only session. This manager satisfies the transport contract without
 * touching navigator, MediaDevices, AudioContext, or microphone permissions.
 */
export function createTextOnlyMediaManager() {
  return {
    setUserAudioCallback: (_callback: (data: ArrayBuffer) => void) => undefined,
    setClientOptions: (_options: unknown, _override?: boolean) => undefined,
    registerTrackCallbacks: (_onStarted?: unknown, _onStopped?: unknown) => undefined,
    initialize: async () => undefined,
    connect: async () => undefined,
    disconnect: async () => undefined,
    interruptBotAudio: async () => undefined,
    bufferBotAudio: (_data: ArrayBuffer | Int16Array, _id?: string) => undefined,
    getAllMics: async (): Promise<MediaDeviceInfo[]> => [],
    getAllCams: async (): Promise<MediaDeviceInfo[]> => [],
    getAllSpeakers: async (): Promise<MediaDeviceInfo[]> => [],
    updateMic: (_micId: string) => undefined,
    updateCam: (_camId: string) => undefined,
    updateSpeaker: (_speakerId: string) => undefined,
    selectedMic: {},
    selectedCam: {},
    selectedSpeaker: {},
    enableMic: (_enabled: boolean) => undefined,
    enableCam: (_enabled: boolean) => undefined,
    enableScreenShare: (_enabled: boolean) => undefined,
    isCamEnabled: false,
    isMicEnabled: false,
    isSharingScreen: false,
    tracks: () => ({ local: {} }),
    supportsScreenShare: false,
    mediaSupport: { mic: false, cam: false, screenShare: false },
  };
}
