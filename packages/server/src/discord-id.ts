import { Schema } from "effect";

export const DiscordId = Schema.String.check(
  Schema.isPattern(/^[1-9]\d{16,18}$/u, {
    expected: "a Discord ID (17-19 digits, quoted as a string)",
  }),
);
