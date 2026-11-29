import * as Effect from 'effect/Effect';

import { type ContentiaError, InvalidData, UnsupportedFileTypeError } from 'contentia/core';

import type { StorageObjectContent } from '../domain/entities/index.js';
import type { StorageFormat, StorageSerializer, StorageSerializerRegistry } from '../domain/types/index.js';

/** What {@link serializeStorageContent} serializes. */
export interface SerializeStorageContentInput {
  /** Key of the object, for error messages. */
  readonly key: string;
  /** Extension whose serializer to use, with or without a leading `.`. */
  readonly extension: string;
  readonly content: StorageObjectContent;
}

/** What {@link deserializeStorageContent} deserializes. */
export interface DeserializeStorageContentInput {
  /** Key of the object, for error messages. */
  readonly key: string;
  /** Extension whose serializer to use, with or without a leading `.`. */
  readonly extension: string;
  /** The stored representation. */
  readonly raw: string;
}

const messageOf = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause);

const bareExtension = (extension: string): string => extension.startsWith('.') ? extension.slice(1) : extension;

const serializerFor = (
  registry: StorageSerializerRegistry,
  key: string,
  extension: string,
): Effect.Effect<StorageSerializer<StorageFormat>, UnsupportedFileTypeError> => {
  const ext = bareExtension(extension);
  const serializer = Object.hasOwn(registry, ext) ? registry[ext] : undefined;
  if (serializer) return Effect.succeed(serializer);
  return Effect.fail(
    new UnsupportedFileTypeError(
      `No serializer is registered for .${ext} (object "${key}"). Registered: ${
        Object.keys(registry).map(e => `.${e}`).join(', ') || 'none'
      }.`,
    ),
  );
};

/**
 * Serialize an object's content with the serializer registered for its
 * extension. Fails with `UnsupportedFileTypeError` when none is registered,
 * and with `InvalidData` when the serializer rejects the content (it throws
 * or rejects); a serializer failure never escapes as a defect.
 */
export const serializeStorageContent = (
  registry: StorageSerializerRegistry,
  input: SerializeStorageContentInput,
): Effect.Effect<string, ContentiaError> =>
  Effect.flatMap(serializerFor(registry, input.key, input.extension), serializer =>
    Effect.tryPromise({
      try: () => serializer.serializeDocumentFileContents(input.content, {}),
      catch: cause =>
        new InvalidData(
          `Could not serialize "${input.key}" as .${bareExtension(input.extension)}: ${messageOf(cause)}`,
          {
            cause,
          },
        ),
    }));

/**
 * Deserialize stored content with the serializer registered for its
 * extension. Fails with `UnsupportedFileTypeError` when none is registered,
 * and with `InvalidData` when the stored content does not parse; a serializer
 * failure never escapes as a defect.
 */
export const deserializeStorageContent = (
  registry: StorageSerializerRegistry,
  input: DeserializeStorageContentInput,
): Effect.Effect<StorageObjectContent, ContentiaError> =>
  Effect.flatMap(serializerFor(registry, input.key, input.extension), serializer =>
    Effect.tryPromise({
      try: () => serializer.deserializeDocumentFileContents(input.raw, {}),
      catch: cause =>
        new InvalidData(
          `Stored content of "${input.key}" is not valid .${bareExtension(input.extension)}: ${messageOf(cause)}`,
          { cause },
        ),
    }));
