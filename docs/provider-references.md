# Provider references

These are the upstream provider references used by the CounselDesk voice agent. Confirm model availability, quotas, regional support and account permissions in the provider consoles before production use.

## Gemini

- Live API: https://ai.google.dev/gemini-api/docs/live-api
- Audio and transcription capabilities: https://ai.google.dev/gemini-api/docs/live-api/capabilities
- Function calling: https://ai.google.dev/gemini-api/docs/live-api/tools

Gemini 3.8 Flash is the default conversation-reasoning model in both voice modes. In **Gemini voice mode**, Pipecat's `GeminiSTTService` uses `gemini-3.5-transcribe-live` with an `en-US` language hint and `VERBATIM` transcription, while `GeminiTTSService` uses `gemini-3.8-flash-lite-tts` for speech output. `VERBATIM` is chosen to keep each caller turn stable rather than allowing SMART-mode cumulative rewrites. The Gemini API key is required for every firm because it powers the conversation model.

## Cartesia

- Speech-to-text (Ink): https://docs.cartesia.ai/use-the-api/stt/overview
- Turn-based streaming STT: https://docs.cartesia.ai/use-the-api/stt/turns
- Text-to-speech (Sonic): https://docs.cartesia.ai/use-the-api/tts/overview
- Streaming TTS WebSocket: https://docs.cartesia.ai/api-reference/tts/websocket

In **Cartesia voice mode**, Pipecat's `CartesiaTurnsSTTService` uses Ink-2 for streaming speech recognition and turn detection, while `CartesiaTTSService` uses Sonic for speech output. This mode requires a Cartesia API key and a firm voice ID. Cartesia's current Ink-2 API lists English, French, Hindi, Japanese and Spanish support; however, this application's pinned Pipecat adapter currently tags Ink-2 transcripts as English and Cartesia TTS defaults to English. The shipped CounselDesk voice flow is therefore intentionally English-only until multilingual selection, prompting and TTS have been implemented and tested. Gemini still handles the conversation model.

## Cal.com

- API documentation: https://cal.com/docs
- API reference: https://cal.com/docs/api-reference

Cal.com is optional. When configured, CounselDesk reads availability and performs booking mutations only after the user approves the exact action in the browser.

## Pipecat

- Framework documentation: https://docs.pipecat.ai/
- Cartesia service package: https://github.com/pipecat-ai/pipecat/tree/main/src/pipecat/services/cartesia
- Gemini service package: https://github.com/pipecat-ai/pipecat/tree/main/src/pipecat/services/google

CounselDesk pins Pipecat to a reviewed release in `agent/requirements.txt`. Keep its optional extras aligned with the services imported by `agent/main.py`. Deepgram is not part of the current voice pipeline and is not required.
