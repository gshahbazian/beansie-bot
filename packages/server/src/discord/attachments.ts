import { Effect, FileSystem, Path } from "effect";
import type { ImageContent } from "@earendil-works/pi-ai";

import { AppConfig } from "../config.ts";
import { fitInputImage } from "../runtime/images.ts";
import { safeFileName } from "./format.ts";
import { DiscordTransport, RequestRejected } from "./transport.ts";
import type { DiscordAttachment, TurnMessage } from "./transport.ts";

const MEGABYTE = 1024 * 1024;
const MAX_IMAGES = 4;
const MAX_IMAGE_MEGABYTES = 10;
const MAX_FILE_MEGABYTES = 25;
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

const mimeTypeOf = ({ contentType }: DiscordAttachment) => {
  const [mimeType = ""] = (contentType ?? "").split(";", 1);
  return mimeType.trim().toLowerCase() || "application/octet-stream";
};

const isImage = (attachment: DiscordAttachment) => IMAGE_TYPES.has(mimeTypeOf(attachment));

export const checkAttachmentLimits = Effect.fnUntraced(function* ({ attachments }: TurnMessage) {
  if (attachments.filter(isImage).length > MAX_IMAGES) {
    return yield* new RequestRejected({
      message: `Too many images: the limit is ${MAX_IMAGES} per message.`,
    });
  }
  for (const attachment of attachments) {
    const limit = isImage(attachment) ? MAX_IMAGE_MEGABYTES : MAX_FILE_MEGABYTES;
    if (attachment.size > limit * MEGABYTE) {
      return yield* new RequestRejected({
        message: `\`${safeFileName(attachment.name)}\` is too large: the limit is ${limit} MB.`,
      });
    }
  }
});

export const describeMessage = ({ content, attachments }: TurnMessage) => {
  const labels = attachments.map(({ name }) => `[attachment: ${name}]`);
  return [content.trim(), ...labels].filter((line) => line !== "").join("\n");
};

const saveAttachment = Effect.fnUntraced(function* (attachment: DiscordAttachment) {
  const { dataDir } = yield* AppConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const transport = yield* DiscordTransport;

  const directory = path.join(dataDir, "attachments");
  const file = path.join(directory, `${attachment.id}-${safeFileName(attachment.name)}`);
  const mimeType = mimeTypeOf(attachment);
  const bytes = yield* transport.downloadAttachment(attachment.url);
  yield* fs.makeDirectory(directory, { recursive: true });
  yield* fs.writeFile(file, bytes);

  const notes = [`[Attached file saved at: ${file} (${mimeType}, ${bytes.length} bytes)]`];
  const images: Array<ImageContent> = [];
  if (isImage(attachment)) {
    const fitted = yield* fitInputImage(bytes, mimeType);
    if (fitted.kind === "fitted") {
      images.push(fitted.image);
      notes.push(...fitted.notes);
    } else {
      notes.push(fitted.note);
    }
  }
  return { notes, images };
});

export const buildUserInput = Effect.fnUntraced(function* (message: TurnMessage) {
  const saved = yield* Effect.forEach(message.attachments, saveAttachment);
  const notes = saved.flatMap((attachment) => attachment.notes).join("\n");
  const images = saved.flatMap((attachment) => attachment.images);
  const text = [message.content.trim(), notes].filter((part) => part !== "").join("\n\n");
  if (images.length === 0) {
    return text;
  }
  return [{ type: "text" as const, text }, ...images];
});
