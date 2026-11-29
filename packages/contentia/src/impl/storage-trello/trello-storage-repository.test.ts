import {
  AuthenticationError,
  ContentiaStream,
  ContentiaTask,
  EntryAlreadyExistsError,
  ForbiddenError,
  InvalidData,
  NotFoundError,
  ServiceUnavailableError,
  VersionMismatchError,
} from 'contentia/core';
import { runStorageRepositoryContract } from 'contentia/storage/testing';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  API,
  API_KEY,
  BOARD_ID,
  createMockTrello,
  type MockTrelloOptions,
  TOKEN,
  trelloContractCase,
} from './testing/index.js';
import { TrelloDataSource } from './trello-datasource.js';
import { TrelloStorageRepository } from './trello-storage-repository.js';

runStorageRepositoryContract(trelloContractCase);

const serializerRegistry = {
  md: {
    format: { mediaType: 'text/markdown' } as never,
    serializeDocumentFileContents: async (content: unknown) => String((content as { body?: string }).body ?? ''),
    deserializeDocumentFileContents: async (raw: string) => ({ body: raw }),
  },
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
    deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw),
  },
};

const PAGE = { offset: 0, limit: 2000 };

let mock: ReturnType<typeof createMockTrello>;

const useMock = (options: MockTrelloOptions): void => {
  mock = createMockTrello(options);
};

const makeRepo = (fetchImpl: typeof fetch = mock.fetch): TrelloStorageRepository =>
  new TrelloStorageRepository({
    dataSource: new TrelloDataSource({
      apiUrl: API,
      boardId: BOARD_ID,
      auth: { apiKey: API_KEY, token: TOKEN },
      fetch: fetchImpl,
    }),
    serializerRegistry: serializerRegistry as never,
    defaultFileExtension: 'md',
  });

const failureOf = async (task: PromiseLike<unknown>): Promise<unknown> => {
  try {
    await task;
  } catch (error) {
    return error;
  }
  throw new Error('expected the task to fail, and it succeeded');
};

const listNamed = (name: string) => [...mock.lists.values()].find(l => l.name === name);

beforeEach(() => {
  mock = createMockTrello();
});

describe('TrelloStorageRepository', () => {
  it('createObject creates a list named after the parent path + a card named after the file', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/hello', content: { body: 'hi' } }),
    );
    expect(created.key).toBe('notes/hello');
    expect(created.metadata?.extension).toBe('md');

    const list = listNamed('notes');
    expect(list).toBeDefined();
    const card = [...mock.cards.values()].find(c => c.idList === list!.id && c.name === 'hello.md');
    expect(card?.desc).toBe('hi');

    const fetched = await ContentiaTask.runPromise(repo.getObject('notes/hello'));
    expect(fetched.content).toEqual({ body: 'hi' });
  });

  it('every request carries ?key=&token= URL query parameters', async () => {
    await ContentiaTask.runPromise(makeRepo().createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }));
    expect(mock.lastAuth).toEqual({ key: API_KEY, token: TOKEN });
  });

  it('root-level files go into the __root__ list', async () => {
    await ContentiaTask.runPromise(
      makeRepo().createObject({ type: 'object', key: 'standalone', content: { body: 'a' } }),
    );
    const rootList = listNamed('__root__');
    expect([...mock.cards.values()].find(c => c.idList === rootList!.id)?.name).toBe('standalone.md');
  });

  it('deep paths flatten into list names (notes/sub/deep)', async () => {
    await ContentiaTask.runPromise(
      makeRepo().createObject({ type: 'object', key: 'notes/sub/deep', content: { body: 'd' } }),
    );
    const list = listNamed('notes/sub');
    expect([...mock.cards.values()].find(c => c.idList === list!.id)?.name).toBe('deep.md');
  });

  it('the folders above a deep list exist without lists of their own', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'a/b/c/leaf', content: { body: 'x' } }));
    expect([...mock.lists.values()].map(l => l.name)).toEqual(['a/b/c']);
    expect((await ContentiaTask.runPromise(repo.getFolder('a'))).key).toBe('a');
    expect((await ContentiaTask.runPromise(repo.getAtom('a/b'))).type).toBe('folder');
    expect(await failureOf(ContentiaTask.runPromise(repo.getFolder('a/b/c/leaf')))).toBeInstanceOf(NotFoundError);
  });

  it('cards get a floating-point `pos` value (server-assigned ordering)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/b', content: { body: 'b' } }));
    const [first, second] = [...mock.cards.values()];
    expect(first!.pos).toBeGreaterThan(0);
    expect(second!.pos).toBeGreaterThan(first!.pos);
  });

  it('revisionId changes on update even when dateLastActivity does not', async () => {
    // Two changes within one millisecond of Trello's clock.
    useMock({ clock: () => '2026-01-01T00:00:00.000Z' });
    const repo = makeRepo();
    const v1 = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    const v2 = await ContentiaTask.runPromise(repo.updateObject({ key: 'notes/x', content: { body: 'b' } }));
    expect(v2.updatedAt).toBe(v1.updatedAt);
    expect(v2.metadata?.revisionId).not.toBe(v1.metadata?.revisionId);
    expect([...mock.cards.values()].find(c => c.name === 'x.md')?.desc).toBe('b');
  });

  it('updateObject with a stale metadata.revisionId fails with VersionMismatchError', async () => {
    const repo = makeRepo();
    const v1 = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    await ContentiaTask.runPromise(repo.updateObject({ key: 'notes/x', content: { body: 'b' } }));
    const error = await failureOf(
      ContentiaTask.runPromise(
        repo.updateObject({
          key: 'notes/x',
          content: { body: 'c' },
          metadata: { revisionId: v1.metadata?.revisionId },
        }),
      ),
    );
    expect(error).toBeInstanceOf(VersionMismatchError);
    expect([...mock.cards.values()].find(c => c.name === 'x.md')?.desc).toBe('b');
  });

  it('declares every write precondition best-effort', async () => {
    expect((await makeRepo().getCapabilities()).writePreconditions).toMatchObject({
      ifAbsent: 'best-effort',
      ifVersion: 'best-effort',
      ifEmpty: 'best-effort',
    });
  });

  it('getObject fails with InvalidData when the stored content does not parse', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { a: 1 }, metadata: { extension: 'json' } }),
    );
    const card = [...mock.cards.values()].find(c => c.name === 'x.json')!;
    mock.cards.set(card.id, { ...card, desc: '{not json' });
    expect(await failureOf(ContentiaTask.runPromise(repo.getObject('notes/x')))).toBeInstanceOf(InvalidData);
  });

  it('createObject rejects duplicates via the resolveFile probe', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }));
    const error = await failureOf(
      ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'b' } })),
    );
    expect(error).toBeInstanceOf(EntryAlreadyExistsError);
  });

  it('a failing lookup propagates instead of reading as "not found"', async () => {
    await ContentiaTask.runPromise(makeRepo().createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }));
    const failing: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : (input as URL).toString();
      if (url.includes('/cards?')) return new Response('upstream down', { status: 503 });
      return mock.fetch(input, init);
    };
    const repo = makeRepo(failing);
    expect(await failureOf(ContentiaTask.runPromise(repo.getObject('notes/x')))).toBeInstanceOf(
      ServiceUnavailableError,
    );
    expect(await failureOf(ContentiaTask.runPromise(repo.getAtom('notes/x')))).toBeInstanceOf(
      ServiceUnavailableError,
    );
    const createError = await failureOf(
      ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'b' } })),
    );
    expect(createError).toBeInstanceOf(ServiceUnavailableError);
    expect([...mock.cards.values()]).toHaveLength(1);

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/x']));
    expect(removed.done).toEqual({ removed: 0, skipped: 1 });
    expect(removed.recoverableErrors[0]).toBeInstanceOf(ServiceUnavailableError);

    const badToken = makeRepo(async (input, init) =>
      mock.fetch(String(input).replace(`token=${TOKEN}`, 'token=wrong'), init)
    );
    expect(await failureOf(ContentiaTask.runPromise(badToken.getFolder('notes')))).toBeInstanceOf(
      AuthenticationError,
    );
  });

  it('removeAtoms does N parallel DELETE /1/cards/:id calls', async () => {
    const repo = makeRepo();
    for (const k of ['a', 'b', 'c']) {
      await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: `notes/${k}`, content: { body: k } }));
    }
    mock.counts.cardDeletes = 0;
    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/a', 'notes/b', 'notes/c']));
    expect(removed.done).toEqual({ removed: 3, skipped: 0 });
    expect([...removed.data].sort()).toEqual(['notes/a', 'notes/b', 'notes/c']);
    expect(mock.counts.cardDeletes).toBe(3);
    // The `notes` list remains (Trello soft-deletes lists only).
    expect(listNamed('notes')?.closed).toBe(false);
  });

  it('removeAtoms reports missing keys as skipped', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }));
    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes/a', 'notes/nope']));
    expect(removed.done).toEqual({ removed: 1, skipped: 1 });
    expect(removed.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });

  it('removeAtoms archives an empty Trello list (folder) and emits its key', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'empty-folder' }));
    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['empty-folder']));
    expect(result.done).toEqual({ removed: 1, skipped: 0 });
    expect(result.data).toEqual(['empty-folder']);
    expect(result.recoverableErrors).toHaveLength(0);
    expect(listNamed('empty-folder')?.closed).toBe(true);
  });

  it('removeAtoms refuses a folder whose list has cards', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/doc', content: { body: 'x' } }));
    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes']));
    expect(result.done).toEqual({ removed: 0, skipped: 1 });
    expect(result.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    expect(listNamed('notes')?.closed).toBe(false);
  });

  it('removeAtoms refuses a folder that still has a sub-folder list', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes' }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/sub/doc', content: { body: 'x' } }));
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'implicit/sub/doc', content: { body: 'y' } }),
    );

    const result = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['notes', 'implicit']));
    expect(result.done).toEqual({ removed: 0, skipped: 2 });
    expect(result.recoverableErrors.every(e => e instanceof ForbiddenError)).toBe(true);
    expect(listNamed('notes')?.closed).toBe(false);
  });

  it('listAtomSummaries returns files + nested folders for a parent', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/b', content: { body: 'b' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/sub/c', content: { body: 'c' } }));
    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('notes', { depth: 1, pagination: PAGE }),
    );
    expect(Object.fromEntries(collected.data.map(s => [s.key, s.type]))).toEqual({
      'notes/a': 'object-summary',
      'notes/b': 'object-summary',
      'notes/sub': 'folder-summary',
    });
  });

  it('listings page past the 1000 cards Trello returns per request', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'bulk' }));
    const list = listNamed('bulk')!;
    for (let i = 0; i < 1050; i += 1) {
      const id = `card-${String(100000 + i).padStart(6, '0')}`;
      mock.cards.set(id, {
        id,
        name: `c${String(i).padStart(4, '0')}.md`,
        desc: `body ${i}`,
        closed: false,
        pos: i + 1,
        idList: list.id,
        idBoard: BOARD_ID,
        dateLastActivity: new Date(0).toISOString(),
      });
    }
    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('bulk', { depth: 1, pagination: PAGE }),
    );
    expect(collected.data).toHaveLength(1050);
    expect(collected.done.total).toBe(1050);
    expect((await ContentiaTask.runPromise(repo.getObject('bulk/c0000'))).content).toEqual({ body: 'body 0' });
  });

  it('createFolder creates an empty list, once', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'twice' }));
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'twice' }));
    expect([...mock.lists.values()].filter(l => l.name === 'twice')).toHaveLength(1);
    expect((await ContentiaTask.runPromise(repo.getFolder('twice'))).type).toBe('folder');
  });

  it('getFolder fails with NotFoundError for a missing list', async () => {
    expect(await failureOf(ContentiaTask.runPromise(makeRepo().getFolder('nowhere')))).toBeInstanceOf(NotFoundError);
  });

  it('archived (closed=true) lists are not folders', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'visible' }));
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'hidden' }));
    const hidden = listNamed('hidden')!;
    mock.lists.set(hidden.id, { ...hidden, closed: true });

    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 1, pagination: PAGE }),
    );
    expect(collected.data.filter(s => s.type === 'folder-summary').map(s => s.key)).toEqual(['visible']);
    expect(await failureOf(ContentiaTask.runPromise(repo.getFolder('hidden')))).toBeInstanceOf(NotFoundError);
  });
});
