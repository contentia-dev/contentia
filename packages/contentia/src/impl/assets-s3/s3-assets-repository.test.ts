import { runAssetsRepositoryContract } from 'contentia/assets/testing';
import { ContentiaStream, ContentiaTask, NotFoundError } from 'contentia/core';
import { describe, expect, it } from 'vitest';

import { S3AssetsRepository } from './s3-assets-repository.js';
import { bytesOf, InMemoryS3AssetsClient, inMemoryS3AssetsCommands, s3AssetsContractCase } from './testing.js';

runAssetsRepositoryContract(s3AssetsContractCase);

const BUCKET = 'test-assets';

const setup = (keyPrefix?: string) => {
  const client = new InMemoryS3AssetsClient();
  const repo = new S3AssetsRepository({
    client,
    bucket: BUCKET,
    commands: inMemoryS3AssetsCommands,
    keyPrefix,
    variations: [
      {
        name: 'thumbnail',
        url: ({ key, bucket }) => `https://cdn.example.com/100x100/${bucket}/${key}`,
        width: 100,
        height: 100,
      },
      { name: 'medium', url: ({ key, bucket }) => `https://cdn.example.com/800/${bucket}/${key}`, width: 800 },
    ],
  });
  return { client, repo, objects: client.bucket(BUCKET) };
};

const tinyPng = (): Uint8Array => new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);

describe('S3AssetsRepository CRUD', () => {
  it('creates, reads, and deletes an asset', async () => {
    const { client, repo, objects } = setup();

    const created = await ContentiaTask.runPromise(
      repo.createAsset({
        key: 'photos/hero',
        content: tinyPng(),
        mimeType: 'image/png',
        filename: 'hero.png',
        customMetadata: { width: '1200', height: '630' },
        cacheControl: 'public, max-age=31536000',
      }),
    );

    expect(created.type).toBe('asset');
    expect(created.key).toBe('photos/hero');
    expect((created.content as Record<string, unknown>).mimeType).toBe('image/png');
    expect((created.content as Record<string, unknown>).format).toBe('png');
    expect((created.content as Record<string, unknown>).size).toBe(tinyPng().byteLength);
    expect(objects.has('photos/hero')).toBe(true);
    expect(objects.get('photos/hero')?.contentType).toBe('image/png');
    expect(bytesOf(objects.get('photos/hero')!)).toEqual(tinyPng());
    const put = client.sent.find(c => c instanceof inMemoryS3AssetsCommands.PutObjectCommand) as
      | InstanceType<typeof inMemoryS3AssetsCommands.PutObjectCommand>
      | undefined;
    expect(put?.input).toMatchObject({ CacheControl: 'public, max-age=31536000' });

    const fetched = await ContentiaTask.runPromise(repo.getAsset('photos/hero'));
    expect(fetched.key).toBe('photos/hero');

    await ContentiaTask.runPromise(repo.deleteAsset('photos/hero'));
    expect(objects.has('photos/hero')).toBe(false);
  });

  it('uploads ArrayBuffer and stream content as bytes', async () => {
    const { repo, objects } = setup();
    await ContentiaTask.runPromise(
      repo.createAsset({ key: 'buffer', content: tinyPng().buffer as ArrayBuffer, mimeType: 'image/png' }),
    );
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(tinyPng());
        controller.close();
      },
    });
    await ContentiaTask.runPromise(repo.createAsset({ key: 'stream', content: stream, mimeType: 'image/png' }));

    expect(bytesOf(objects.get('buffer')!)).toEqual(tinyPng());
    expect(bytesOf(objects.get('stream')!)).toEqual(tinyPng());
  });

  it('rejects MIME types outside the allow-list', async () => {
    const repo = new S3AssetsRepository({
      client: new InMemoryS3AssetsClient(),
      bucket: BUCKET,
      commands: inMemoryS3AssetsCommands,
      allowedMimeTypes: ['image/png', 'image/jpeg'],
    });
    await expect(
      ContentiaTask.runPromise(
        repo.createAsset({ key: 'bad', content: tinyPng(), mimeType: 'application/x-msdownload' }),
      ),
    ).rejects.toThrow(/Disallowed MIME type/);
  });

  it('deleteAssets reports per-key outcomes', async () => {
    const { repo } = setup();
    await ContentiaTask.runPromise(
      repo.createAsset({ key: 'a', content: tinyPng(), mimeType: 'image/png' }),
    );
    await ContentiaTask.runPromise(
      repo.createAsset({ key: 'b', content: tinyPng(), mimeType: 'image/png' }),
    );

    const collected = await ContentiaStream.runPromiseCollect(repo.deleteAssets(['a', 'b']));
    expect([...collected.data].sort()).toEqual(['a', 'b']);
    expect(collected.done).toEqual({ removed: 2, skipped: 0 });
  });
});

describe('S3AssetsRepository URLs and variations', () => {
  it('builds a deterministic URL for an asset via the default `urlFor`', async () => {
    const { repo } = setup();
    const asset = await ContentiaTask.runPromise(
      repo.createAsset({ key: 'photos/hero', content: tinyPng(), mimeType: 'image/png' }),
    );
    const collected = await ContentiaStream.runPromiseCollect(repo.getUrls([asset]));
    expect(collected.data[0].url).toBe(`https://${BUCKET}.s3.amazonaws.com/photos/hero`);
  });

  it('applies each variation spec to the asset key, in zero round-trips', async () => {
    const { client, repo } = setup();
    const asset = await ContentiaTask.runPromise(
      repo.createAsset({ key: 'photo', content: tinyPng(), mimeType: 'image/png' }),
    );

    const sentBefore = client.sent.length;
    const collected = await ContentiaStream.runPromiseCollect(repo.getVariations([asset]));
    expect(client.sent.length).toBe(sentBefore);
    expect(collected.data).toHaveLength(1);
    const variations = collected.data[0].variations;

    expect(variations.thumbnail.url).toBe(`https://cdn.example.com/100x100/${BUCKET}/photo`);
    expect(variations.thumbnail.width).toBe(100);
    expect(variations.medium.url).toBe(`https://cdn.example.com/800/${BUCKET}/photo`);
  });

  it('honours `urlFor` overrides (CloudFront-style)', async () => {
    const repo = new S3AssetsRepository({
      client: new InMemoryS3AssetsClient(),
      bucket: BUCKET,
      commands: inMemoryS3AssetsCommands,
      urlFor: ({ key }) => `https://cdn.example.com/${key}`,
    });
    const asset = await ContentiaTask.runPromise(
      repo.createAsset({ key: 'hello', content: tinyPng(), mimeType: 'image/png' }),
    );
    const collected = await ContentiaStream.runPromiseCollect(repo.getUrls([asset]));
    expect(collected.data[0].url).toBe('https://cdn.example.com/hello');
  });
});

describe('S3AssetsRepository metadata', () => {
  it('returns ImageMetadata when width/height user-metadata hints are present', async () => {
    const { repo } = setup();
    const asset = await ContentiaTask.runPromise(
      repo.createAsset({
        key: 'photo',
        content: tinyPng(),
        mimeType: 'image/png',
        customMetadata: { width: '1200', height: '630' },
      }),
    );

    const collected = await ContentiaStream.runPromiseCollect(repo.getMetadata([asset]));
    const meta = collected.data[0].metadata;
    expect(meta.kind).toBe('image');
    if (meta.kind === 'image') {
      expect(meta.width).toBe(1200);
      expect(meta.height).toBe(630);
      expect(meta.mimeType).toBe('image/png');
    }
  });

  it('falls back to BinaryMetadata when no width/height hints are attached', async () => {
    const { repo } = setup();
    const asset = await ContentiaTask.runPromise(
      repo.createAsset({ key: 'doc', content: tinyPng(), mimeType: 'application/pdf' }),
    );

    const collected = await ContentiaStream.runPromiseCollect(repo.getMetadata([asset]));
    expect(collected.data[0].metadata.kind).toBe('binary');
  });
});

describe('S3AssetsRepository folders + listing', () => {
  it('lists folders (via common prefixes) and assets under a folder', async () => {
    const { repo } = setup();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'photos' }));
    await ContentiaTask.runPromise(
      repo.createAsset({ key: 'photos/hero', content: tinyPng(), mimeType: 'image/png' }),
    );
    await ContentiaTask.runPromise(
      repo.createAsset({ key: 'photos/sub/nested', content: tinyPng(), mimeType: 'image/png' }),
    );

    const collected = await ContentiaStream.runPromiseCollect(
      repo.listResources('photos', { pagination: { offset: 0, limit: 100 }, depth: 1 }),
    );

    const byKey = Object.fromEntries(collected.data.map(r => [r.key, r.type] as const));
    expect(byKey['photos/hero']).toBe('asset');
    expect(byKey['photos/sub']).toBe('folder');
    expect(byKey['photos/sub/nested']).toBeUndefined(); // direct children only
    expect(byKey['photos/.keep']).toBeUndefined(); // the folder marker is not an asset
  });

  it('rejects filters it does not declare', async () => {
    const { repo } = setup();
    await expect(
      ContentiaStream.runPromiseCollect(
        repo.listResources('', { pagination: { offset: 0, limit: 100 }, depth: 1, filters: { search: 'x' } }),
      ),
    ).rejects.toThrow(/Unsupported filter\(s\): search/);
  });

  it('refuses to delete a non-empty folder unless `recursive: true`', async () => {
    const { repo, objects } = setup();
    await ContentiaTask.runPromise(
      repo.createAsset({ key: 'photos/a', content: tinyPng(), mimeType: 'image/png' }),
    );

    await expect(
      ContentiaTask.runPromise(repo.deleteFolder('photos')),
    ).rejects.toThrow(/non-empty/);

    await ContentiaTask.runPromise(repo.deleteFolder('photos', true));
    expect(objects.has('photos/a')).toBe(false);
  });

  it('recursive deleteFolder removes every object, past the first 1000-key listing page', async () => {
    const { repo, objects } = setup();
    // Seeded directly: 1001 uploads through the repository would be slow for no extra coverage.
    for (let i = 0; i <= 1000; i++) {
      objects.set(`photos/${i}`, { body: '', metadata: {}, lastModified: new Date(), etag: `"${i}"` });
    }

    await ContentiaTask.runPromise(repo.deleteFolder('photos', true));
    expect(objects.size).toBe(0);
  });

  it('reports missing folder as NotFoundError on direct getFolder', async () => {
    await expect(
      ContentiaTask.runPromise(setup().repo.getFolder('does/not/exist')),
    ).rejects.toThrow(NotFoundError);
  });
});

describe('S3AssetsRepository keyPrefix isolation', () => {
  it('honours `keyPrefix` — paths above the configured prefix are invisible', async () => {
    const { client, repo: repoA, objects } = setup('site-a/assets');
    await ContentiaTask.runPromise(
      repoA.createAsset({ key: 'photo', content: tinyPng(), mimeType: 'image/png' }),
    );

    // Underlying S3 key should include the prefix.
    expect(objects.has('site-a/assets/photo')).toBe(true);
    expect(objects.has('photo')).toBe(false);

    const repoB = new S3AssetsRepository({
      client,
      bucket: BUCKET,
      commands: inMemoryS3AssetsCommands,
      keyPrefix: 'site-b/assets',
    });
    await expect(
      ContentiaTask.runPromise(repoB.getAsset('photo')),
    ).rejects.toThrow(NotFoundError);
  });
});
