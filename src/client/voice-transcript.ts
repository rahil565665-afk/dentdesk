/** Normalize display-only assistant text for duplicate event suppression. */
export function normalizeAssistantOutputText(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Pipecat can emit more than one bot-output lifecycle event for the same spoken
 * segment. Keep one transcript entry for identical text within one LLM reply.
 * The caller owns the Set and clears it at the next onBotLlmStarted event.
 */
export function shouldRenderAssistantOutput(seenTexts: Set<string>, text: string): boolean {
  const normalized = normalizeAssistantOutputText(text);
  if (!normalized || seenTexts.has(normalized)) return false;
  seenTexts.add(normalized);
  return true;
}
