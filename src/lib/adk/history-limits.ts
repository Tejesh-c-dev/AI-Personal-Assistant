export const MAX_HISTORY_MESSAGES = 20;
export const MAX_HISTORY_CHARS = 24_000;
export const MAX_HISTORY_MESSAGE_CHARS = 8_000;
export const HISTORY_OMISSION_MARKER = "\n[... middle omitted ...]\n";

export function capHistoryMessageContent(content: string): string {
  const characters = Array.from(content, (character) => {
    const codeUnit = character.charCodeAt(0);
    return character.length === 1 && codeUnit >= 0xd800 && codeUnit <= 0xdfff
      ? "\uFFFD"
      : character;
  });

  if (characters.length <= MAX_HISTORY_MESSAGE_CHARS) {
    return characters.join("");
  }

  const retainedChars = MAX_HISTORY_MESSAGE_CHARS - HISTORY_OMISSION_MARKER.length;
  const prefixChars = Math.ceil(retainedChars / 2);
  const suffixChars = retainedChars - prefixChars;

  return [
    characters.slice(0, prefixChars).join(""),
    HISTORY_OMISSION_MARKER,
    characters.slice(-suffixChars).join(""),
  ].join("");
}
