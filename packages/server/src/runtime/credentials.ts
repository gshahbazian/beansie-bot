import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { Schema } from "effect";
import type { AuthOperationOptions, Credential, CredentialStore } from "@earendil-works/pi-ai";

const OWNER_ONLY = 0o600;

const StoredCredential = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("api_key"),
    key: Schema.optionalKey(Schema.String),
    env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  }),
  Schema.StructWithRest(
    Schema.Struct({
      type: Schema.Literal("oauth"),
      refresh: Schema.String,
      access: Schema.String,
      expires: Schema.Number,
    }),
    [Schema.Record(Schema.String, Schema.Unknown)],
  ),
]);

const CredentialsFile = Schema.fromJsonString(Schema.Record(Schema.String, StoredCredential));

const decodeCredentials = Schema.decodeUnknownSync(CredentialsFile);

const isMissingFile = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

export class FileCredentialStore implements CredentialStore {
  readonly #file: string;
  #pending: Promise<unknown> = Promise.resolve();

  constructor(file: string) {
    this.#file = file;
  }

  async read(providerId: string, options?: AuthOperationOptions) {
    options?.signal?.throwIfAborted();
    return (await this.#load()).get(providerId);
  }

  async list(options?: AuthOperationOptions) {
    options?.signal?.throwIfAborted();
    return [...(await this.#load())].map(([providerId, { type }]) => ({ providerId, type }));
  }

  modify(
    providerId: string,
    update: (current: Credential | undefined) => Promise<Credential | undefined>,
    options?: AuthOperationOptions,
  ) {
    return this.#serialize(async () => {
      const current = (await this.#load()).get(providerId);
      const next = await update(current);
      if (next === undefined) {
        return current;
      }
      const credentials = await this.#load();
      await this.#save(credentials.set(providerId, next));
      return next;
    }, options);
  }

  delete(providerId: string, options?: AuthOperationOptions) {
    return this.#serialize(async () => {
      const credentials = await this.#load();
      if (credentials.delete(providerId)) {
        await this.#save(credentials);
      }
    }, options);
  }

  #serialize<A>(task: () => Promise<A>, options: AuthOperationOptions | undefined) {
    const run = async () => {
      options?.signal?.throwIfAborted();
      return task();
    };
    const result = this.#pending.then(run, run);
    this.#pending = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async #load() {
    try {
      const credentials = decodeCredentials(await readFile(this.#file, "utf8"));
      return new Map<string, Credential>(Object.entries(credentials));
    } catch (error) {
      if (isMissingFile(error)) {
        return new Map<string, Credential>();
      }
      throw new Error(`Could not read credentials from ${this.#file}`, { cause: error });
    }
  }

  async #save(credentials: ReadonlyMap<string, Credential>) {
    const temporary = `${this.#file}.${randomUUID()}.tmp`;
    const contents = `${JSON.stringify(Object.fromEntries(credentials), null, 2)}\n`;
    await mkdir(dirname(this.#file), { recursive: true });
    try {
      await writeFile(temporary, contents, { mode: OWNER_ONLY, flag: "wx" });
      await rename(temporary, this.#file);
    } finally {
      await rm(temporary, { force: true });
    }
  }
}
