import { describe, expect, it } from "vitest";
import {
  capHistoryMessageContent,
  HISTORY_OMISSION_MARKER,
  MAX_HISTORY_MESSAGE_CHARS,
} from "./history-limits";

const retainedChars = MAX_HISTORY_MESSAGE_CHARS - HISTORY_OMISSION_MARKER.length;
const prefixChars = Math.ceil(retainedChars / 2);
const suffixChars = retainedChars - prefixChars;

function mixedCharacters(count: number, offset = 0): string {
  return Array.from({ length: count }, (_, index) => {
    const position = index + offset;
    return position % 3 === 0 ? "😀" : String.fromCharCode(97 + (position % 26));
  }).join("");
}

function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const nextCodeUnit = value.charCodeAt(index + 1);
      if (nextCodeUnit < 0xdc00 || nextCodeUnit > 0xdfff) {
        return true;
      }
      index += 1;
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe("capHistoryMessageContent", () => {
  it("retains the beginning without splitting an emoji at the prefix boundary", () => {
    const prefix = mixedCharacters(prefixChars - 1);
    const content = `${prefix}😀${"m".repeat(10_000)}`;
    const result = capHistoryMessageContent(content);

    expect(result).toBe(
      `${prefix}😀${HISTORY_OMISSION_MARKER}${"m".repeat(suffixChars)}`,
    );
    expect(Array.from(result)).toHaveLength(MAX_HISTORY_MESSAGE_CHARS);
    expect(hasLoneSurrogate(result)).toBe(false);
  });

  it("retains the ending without splitting an emoji at the suffix boundary", () => {
    const suffix = mixedCharacters(suffixChars - 1, 1);
    const content = `${"m".repeat(10_000)}😀${suffix}`;
    const result = capHistoryMessageContent(content);

    expect(result).toBe(
      `${"m".repeat(prefixChars)}${HISTORY_OMISSION_MARKER}😀${suffix}`,
    );
    expect(Array.from(result)).toHaveLength(MAX_HISTORY_MESSAGE_CHARS);
    expect(hasLoneSurrogate(result)).toBe(false);
  });

  it("replaces lone surrogates so the capped result is always well-formed", () => {
    const result = capHistoryMessageContent(`short\uD83Dtext`);

    expect(result).toBe("short\uFFFDtext");
    expect(hasLoneSurrogate(result)).toBe(false);
  });
});
