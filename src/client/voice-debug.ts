export type TextTestScriptResult =
  | { ok: true; messages: string[] }
  | { ok: false; error: string };

/**
 * Parse a user-authored text-only receptionist test script.
 * Each non-empty line is one caller turn. Scripts stay in component memory only.
 */
export function parseTextTestScript(
  source: string,
  options: { maxMessages?: number; maxCharsPerMessage?: number } = {},
): TextTestScriptResult {
  const maxMessages = Math.max(1, Math.min(50, Math.trunc(options.maxMessages ?? 20)));
  const maxCharsPerMessage = Math.max(1, Math.min(4000, Math.trunc(options.maxCharsPerMessage ?? 4000)));
  const messages = source
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (messages.length === 0) {
    return { ok: false, error: 'Add at least one caller message, with one message per line.' };
  }
  if (messages.length > maxMessages) {
    return { ok: false, error: `A script can contain at most ${maxMessages} caller messages.` };
  }
  const oversizedIndex = messages.findIndex((message) => message.length > maxCharsPerMessage);
  if (oversizedIndex >= 0) {
    return {
      ok: false,
      error: `Caller message ${oversizedIndex + 1} exceeds the ${maxCharsPerMessage}-character limit.`,
    };
  }
  return { ok: true, messages };
}
