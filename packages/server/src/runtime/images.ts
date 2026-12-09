import { fitImage } from "@earendil-works/pi-durable/images/fit";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import { DEFAULT_IMAGE_LIMITS } from "@earendil-works/pi-durable/tools";
import { Effect, Schema } from "effect";
import type { ImageProcessor } from "@earendil-works/pi-durable/tools";

export class ImageError extends Schema.TaggedError<ImageError>()("ImageError", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

let processor: Promise<ImageProcessor> | undefined;

const loadProcessor = async () => {
  processor ??= createNodePiImages();
  try {
    return await processor;
  } catch (error) {
    processor = undefined;
    throw error;
  }
};

export const fitInputImage = Effect.fn("fitInputImage")((bytes: Uint8Array, mimeType: string) =>
  Effect.tryPromise({
    try: async () => fitImage(bytes, mimeType, DEFAULT_IMAGE_LIMITS, await loadProcessor()),
    catch: (cause) => new ImageError({ message: "Could not prepare an attached image", cause }),
  }),
);
