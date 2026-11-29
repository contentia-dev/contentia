import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import { describe, expect, it } from 'vitest';

import { InvalidData, UnsupportedFileTypeError } from 'contentia/core';

import type { StorageSerializerRegistry } from '../domain/types/index.js';
import { deserializeStorageContent, serializeStorageContent } from './serialize-content.js';

const registry: StorageSerializerRegistry = {
  json: {
    format: 'json' as never,
    serializeDocumentFileContents: async content => JSON.stringify(content),
    deserializeDocumentFileContents: async raw => JSON.parse(raw) as Record<string, unknown>,
  },
  broken: {
    format: 'broken' as never,
    serializeDocumentFileContents: () => {
      throw new Error('cannot write this');
    },
    deserializeDocumentFileContents: () => Promise.reject(new Error('cannot read this')),
  },
};

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.result(effect));

describe('serializeStorageContent', () => {
  it('serializes with the registered serializer, with or without a leading dot', async () => {
    for (const extension of ['json', '.json']) {
      const result = await run(serializeStorageContent(registry, { key: 'a', extension, content: { x: 1 } }));
      expect(Result.isSuccess(result) && result.success).toBe('{"x":1}');
    }
  });

  it('fails with UnsupportedFileTypeError when no serializer is registered', async () => {
    const result = await run(serializeStorageContent(registry, { key: 'a', extension: 'yaml', content: {} }));
    expect(Result.isFailure(result) && result.failure).toBeInstanceOf(UnsupportedFileTypeError);
  });

  it('does not treat an inherited property as a registered serializer', async () => {
    const result = await run(serializeStorageContent(registry, { key: 'a', extension: 'constructor', content: {} }));
    expect(Result.isFailure(result) && result.failure).toBeInstanceOf(UnsupportedFileTypeError);
  });

  it('turns a serializer that throws into InvalidData, not a defect', async () => {
    const result = await run(serializeStorageContent(registry, { key: 'a', extension: 'broken', content: {} }));
    expect(Result.isFailure(result) && result.failure).toBeInstanceOf(InvalidData);
    expect(Result.isFailure(result) && result.failure.message).toMatch(/"a".*cannot write this/);
  });
});

describe('deserializeStorageContent', () => {
  it('deserializes with the registered serializer', async () => {
    const result = await run(deserializeStorageContent(registry, { key: 'a', extension: 'json', raw: '{"x":1}' }));
    expect(Result.isSuccess(result) && result.success).toEqual({ x: 1 });
  });

  it('turns content that does not parse into InvalidData, not a defect', async () => {
    const result = await run(deserializeStorageContent(registry, { key: 'a', extension: 'json', raw: '{not json' }));
    expect(Result.isFailure(result) && result.failure).toBeInstanceOf(InvalidData);
  });

  it('turns a serializer that rejects into InvalidData', async () => {
    const result = await run(deserializeStorageContent(registry, { key: 'a', extension: 'broken', raw: '' }));
    expect(Result.isFailure(result) && result.failure).toBeInstanceOf(InvalidData);
  });
});
