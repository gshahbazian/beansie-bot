import { redactSecrets } from "../redact.ts";
import type { OutboundFile } from "./transport.ts";

export const MAX_MESSAGE_LENGTH = 2000;
export const MAX_THREAD_NAME_LENGTH = 100;
const MAX_INLINE_LENGTH = 6000;
const MAX_PREVIEW_LENGTH = 1950;
const ATTACHED_PREVIEW_LENGTH = 1500;
const MAX_FENCE_MARKER_LENGTH = 20;
const MAX_FENCE_INFO_LENGTH = 100;
const MAX_FILE_NAME_LENGTH = 100;
const MAX_ERROR_LENGTH = 300;
const MAX_QUOTE_LENGTH = 200;

const EMPTY_RESPONSE = "_(empty response)_";
const NO_REPLY = "NO_REPLY";
const PREVIEW_SUFFIX = "\n...";
const FENCE_LINE = /^ {0,3}(?<marker>`{3,}|~{3,})(?<info>.*)$/u;

interface Fence {
  readonly marker: string;
  readonly openingLine: string;
  readonly start: number;
  readonly contentStart: number;
}

export interface ReplyPart {
  readonly content: string;
  readonly recordedText: string;
  readonly files: ReadonlyArray<OutboundFile>;
}

const openingFence = (line: string, start: number): Fence | undefined => {
  const { marker, info = "" } = FENCE_LINE.exec(line)?.groups ?? {};
  if (marker === undefined || marker.length > MAX_FENCE_MARKER_LENGTH) {
    return undefined;
  }
  if (marker.startsWith("`") && info.includes("`")) {
    return undefined;
  }
  const keptInfo = info.length > MAX_FENCE_INFO_LENGTH ? "" : info;
  return {
    marker,
    openingLine: `${marker}${keptInfo}`,
    start,
    contentStart: start + line.length + 1,
  };
};

const closesFence = (line: string, fence: Fence) => {
  const { marker, info } = FENCE_LINE.exec(line)?.groups ?? {};
  return marker?.startsWith(fence.marker) === true && info?.trim() === "";
};

const fenceAtEnd = (text: string, openFence?: Fence) => {
  let fence = openFence;
  let start = 0;
  for (const line of text.split("\n")) {
    if (fence === undefined) {
      fence = openingFence(line, start);
    } else if (closesFence(line, fence)) {
      fence = undefined;
    }
    start += line.length + 1;
  }
  return fence;
};

const safeCut = (text: string, length: number) => {
  const lastUnit = text.charCodeAt(length - 1);
  const splitsSurrogatePair = lastUnit >= 0xd8_00 && lastUnit <= 0xdb_ff;
  return splitsSurrogatePair ? length - 1 : length;
};

export const truncate = (text: string, length: number) =>
  text.length <= length ? text : text.slice(0, safeCut(text, length));

const findCut = (text: string, budget: number) => {
  const window = text.slice(0, budget + 1);
  for (const separator of ["\n\n", "\n", " "]) {
    const index = window.lastIndexOf(separator);
    if (index >= budget / 2) {
      return index;
    }
  }
  return safeCut(text, budget);
};

const startsWithClosingLine = (text: string, fence: Fence) => {
  const [line = ""] = text.split("\n", 1);
  return closesFence(line, fence);
};

const isMidLine = (text: string, cut: number) => text[cut] !== "\n" && text[cut - 1] !== "\n";

const keepLiteralFence = (text: string, initialCut: number, fence: Fence) => {
  let cut = initialCut;
  while (cut > 1 && isMidLine(text, cut) && startsWithClosingLine(text.slice(cut), fence)) {
    cut = safeCut(text, cut - 1);
  }
  return cut;
};

const cutChunk = (text: string, maxLength: number, openFence: Fence | undefined) => {
  let budget = maxLength;
  while (true) {
    const cut = findCut(text, budget);
    const fence = fenceAtEnd(text.slice(0, cut), openFence);
    if (fence === undefined) {
      return { cut, fence };
    }
    const isNewFence = fence !== openFence;
    if (isNewFence && fence.start > 0 && cut <= fence.contentStart) {
      return { cut: fence.start, fence: undefined };
    }
    const closingLength = fence.marker.length + 1;
    if (cut + closingLength <= maxLength) {
      return { cut: keepLiteralFence(text, cut, fence), fence };
    }
    budget = maxLength - closingLength;
  }
};

export const splitDiscordMessage = (
  text: string,
  maxLength = MAX_MESSAGE_LENGTH,
): ReadonlyArray<string> => {
  if (text.trim() === "") {
    return [EMPTY_RESPONSE];
  }

  const chunks: Array<string> = [];
  let rest = text;
  let openFence: Fence | undefined;
  while (rest.trim() !== "") {
    const prefix = openFence === undefined ? "" : `${openFence.openingLine}\n`;
    if (prefix.length + rest.length <= maxLength) {
      chunks.push(`${prefix}${rest}`);
      break;
    }

    const { cut, fence } = cutChunk(rest, maxLength - prefix.length, openFence);
    const head = `${prefix}${rest.slice(0, cut)}`;
    const tail = rest.slice(cut);
    if (fence === undefined) {
      if (head.trim() !== "") {
        chunks.push(head.trimEnd());
      }
      rest = tail.replace(/^[ \n]?\n*/u, "");
      openFence = undefined;
      continue;
    }

    chunks.push(`${head}\n${fence.marker}`);
    const nextText = tail.replace(/^\n/u, "");
    if (startsWithClosingLine(nextText, fence)) {
      const [closingLine = ""] = nextText.split("\n", 1);
      rest = nextText.slice(closingLine.length + 1);
      openFence = undefined;
      continue;
    }
    rest = nextText;
    openFence = fence;
  }
  return chunks;
};

export const formatReply = (text: string): ReadonlyArray<ReplyPart> => {
  if (text.length <= MAX_INLINE_LENGTH) {
    return splitDiscordMessage(text).map((content) => ({
      content,
      recordedText: content,
      files: [],
    }));
  }

  const [preview = ""] = splitDiscordMessage(text, ATTACHED_PREVIEW_LENGTH);
  return [
    {
      content: `${preview}\n\n_(Full response attached as response.md)_`,
      recordedText: text,
      files: [{ name: "response.md", content: text }],
    },
  ];
};

export const formatPreview = (text: string) => {
  if (text.length <= MAX_PREVIEW_LENGTH) {
    return text;
  }
  const head = completedBlocks(text.slice(0, MAX_PREVIEW_LENGTH - PREVIEW_SUFFIX.length));
  if (head === "") {
    return "";
  }
  return `${head}${PREVIEW_SUFFIX}`;
};

export const completedBlocks = (text: string) => {
  const lines = text.split("\n").slice(0, -1);
  let fence: Fence | undefined;
  let boundary = 0;
  let start = 0;
  for (const line of lines) {
    const end = start + line.length + 1;
    if (fence !== undefined) {
      if (closesFence(line, fence)) {
        fence = undefined;
        boundary = end;
      }
      start = end;
      continue;
    }
    fence = openingFence(line, start);
    if (fence !== undefined || line.trim() === "") {
      boundary = start;
    }
    start = end;
  }
  return text.slice(0, boundary).trimEnd();
};

export const appendNotice = (preview: string, notice: string) => {
  const reserved = notice.length + MAX_FENCE_MARKER_LENGTH + 3;
  const head = truncate(preview, MAX_MESSAGE_LENGTH - reserved);
  const fence = fenceAtEnd(head);
  const balanced = fence === undefined ? head : `${head}\n${fence.marker}`;
  return `${balanced}\n\n${notice}`;
};

export const formatErrorNotice = (message: string) => {
  const singleLine = redactSecrets(message).replaceAll(/\s+/gu, " ").trim();
  return `❌ ${truncate(singleLine, MAX_ERROR_LENGTH)}`;
};

export const formatThreadName = (text: string) => {
  const singleLine = text.replaceAll(/\s+/gu, " ").trim();
  return truncate(singleLine, MAX_THREAD_NAME_LENGTH);
};

export const safeFileName = (name: string) => {
  const sanitized = name.replaceAll(/[^\w.-]+/gu, "_").replace(/^\.+/u, "");
  return sanitized.slice(-MAX_FILE_NAME_LENGTH) || "file";
};

export const isSilentReply = (text: string) => text.trim() === NO_REPLY;

export const mayBecomeSilentReply = (text: string) => {
  const trimmed = text.trim();
  return trimmed !== "" && NO_REPLY.startsWith(trimmed);
};

const quoteFirstLine = (text: string) => {
  const firstLine = text.split("\n").find((line) => line.trim() !== "") ?? "";
  const quoted = firstLine.trim();
  if (quoted.length <= MAX_QUOTE_LENGTH) {
    return quoted;
  }
  return `${truncate(quoted, MAX_QUOTE_LENGTH)}…`;
};

export const formatReactionPrompt = (emoji: string, replyText: string) =>
  `The user reacted ${emoji} to your message: "${quoteFirstLine(replyText)}"`;
