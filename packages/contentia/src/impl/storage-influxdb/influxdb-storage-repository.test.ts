import {
  BadRequestError,
  ContentiaStream,
  ContentiaTask,
  ForbiddenError,
  InternalError,
  InvalidData,
  NotFoundError,
  ServiceUnavailableError,
  VersionMismatchError,
} from 'contentia/core';
import { runStorageRepositoryContract } from 'contentia/storage/testing';
import * as Result from 'effect/Result';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { InfluxDbDataSource } from './influxdb-datasource.js';
import { InfluxDbStorageRepository } from './influxdb-storage-repository.js';
import {
  createMockInflux,
  INFLUX_TEST_BUCKET,
  INFLUX_TEST_ORG,
  INFLUX_TEST_TOKEN,
  INFLUX_TEST_URL,
  influxDbContractCase,
  type MockInflux,
} from './testing/index.js';
import {
  parseAnnotatedCsv,
  parseLineProtocolPoint,
  serializeAnnotatedCsv,
  serializeLineProtocolPoint,
} from './wire-format.js';

runStorageRepositoryContract(influxDbContractCase);

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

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

const PAGE = { offset: 0, limit: 100 };

let mock: MockInflux;

beforeEach(() => {
  mock = createMockInflux();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const makeDataSource = (fetchImpl: typeof fetch = mock.fetch) =>
  new InfluxDbDataSource({
    url: INFLUX_TEST_URL,
    org: INFLUX_TEST_ORG,
    bucket: INFLUX_TEST_BUCKET,
    auth: { token: INFLUX_TEST_TOKEN },
    fetch: fetchImpl,
  });

const makeRepo = (fetchImpl: typeof fetch = mock.fetch): InfluxDbStorageRepository =>
  new InfluxDbStorageRepository({
    dataSource: makeDataSource(fetchImpl),
    serializerRegistry: serializerRegistry as never,
    defaultFileExtension: 'md',
  });

/** Wrap the mock so requests to `path` are answered by `respond` instead. */
const intercept = (path: string, respond: () => Response): typeof fetch => async (input, init) => {
  const url = typeof input === 'string' ? input : (input as URL).toString();
  if (new URL(url).pathname === path) return respond();
  return mock.fetch(input, init);
};

const fileSeries = () => mock.latest().filter(p => p.tags['kind'] === 'file');

// ---------------------------------------------------------------------------
// Wire-format unit tests
// ---------------------------------------------------------------------------

describe('line protocol', () => {
  it('serializes a point with escaped tag values', () => {
    const line = serializeLineProtocolPoint({
      measurement: 'contentia_storage',
      tags: { parent: 'has spaces, commas=fun', name: 'hello' },
      fields: { content: 'hi "quoted" \\backslash' },
      timestampNs: '1700000000000000000',
    });
    // Tag values get `,`, ` `, `=` escaped.
    expect(line).toContain('parent=has\\ spaces\\,\\ commas\\=fun');
    expect(line).toContain('name=hello');
    // Field string values get `"` and `\` escaped.
    expect(line).toContain('content="hi \\"quoted\\" \\\\backslash"');
    expect(line.endsWith(' 1700000000000000000')).toBe(true);
  });

  it('round-trips through parse', () => {
    const original = {
      measurement: 'contentia_storage',
      tags: { kind: 'file', parent: 'notes', name: 'hello' },
      fields: { content: 'hi' },
      timestampNs: '1700000000000000000',
    };
    const line = serializeLineProtocolPoint(original);
    const parsed = parseLineProtocolPoint(line);
    expect(parsed.measurement).toBe('contentia_storage');
    expect(parsed.tags).toEqual(original.tags);
    expect(parsed.fields).toEqual({ content: 'hi' });
    expect(parsed.timestampNs).toBe('1700000000000000000');
  });

  it('the data source refuses a point line protocol cannot carry', async () => {
    const ds = makeDataSource();
    const emptyTag = await ds.write([{ measurement: 'm', tags: { parent: '' }, fields: { v: 'x' } }]);
    expect(Result.isFailure(emptyTag) && emptyTag.failure).toBeInstanceOf(BadRequestError);
    const newline = await ds.write([{ measurement: 'm', tags: { parent: 'p' }, fields: { v: 'a\nb' } }]);
    expect(Result.isFailure(newline) && newline.failure).toBeInstanceOf(BadRequestError);
    expect(mock.calls.write).toBe(0);
  });
});

describe('annotated CSV', () => {
  it('parses the annotated format (skipping #datatype/#group/#default rows)', () => {
    const csv = serializeAnnotatedCsv(
      [
        { name: '_time', datatype: 'dateTime:RFC3339' },
        { name: 'parent', datatype: 'string' },
      ],
      [{ _time: '2026-05-20T10:00:00Z', parent: 'notes' }],
    );
    const parsed = parseAnnotatedCsv(csv);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({ _time: '2026-05-20T10:00:00Z', parent: 'notes' });
  });

  it('handles CRLF and trailing newlines', () => {
    // Three annotation rows + header row + two data rows. The empty leading
    // column is the conventional "result" header column we skip.
    const csv =
      `#datatype,string,string\r\n#group,false,false\r\n#default,_result,\r\n,result,name\r\n,_result,foo\r\n,_result,bar\r\n`;
    const parsed = parseAnnotatedCsv(csv);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toEqual({ name: 'foo' });
    expect(parsed[1]).toEqual({ name: 'bar' });
  });

  it('reads a new header for every table, with or without annotations', () => {
    const csv = [
      ',result,table,kind,name',
      ',_result,0,file,a',
      '',
      ',result,table,kind,path,extension',
      ',_result,1,file,b.md,md',
      '',
      '#datatype,string,long,string',
      '#group,false,false,true',
      '#default,_result,,',
      ',result,table,name',
      ',_result,2,c',
      '',
    ].join('\r\n');
    expect(parseAnnotatedCsv(csv)).toEqual([
      { kind: 'file', name: 'a' },
      { kind: 'file', path: 'b.md', extension: 'md' },
      { name: 'c' },
    ]);
  });

  it('keeps line breaks, commas and quotes inside a quoted cell', () => {
    const csv = ',result,table,content\r\n,_result,0,"line one\r\nline, two ""quoted"""\r\n';
    expect(parseAnnotatedCsv(csv)).toEqual([{ content: 'line one\r\nline, two "quoted"' }]);
  });

  it('throws on an error table', () => {
    const csv =
      '#datatype,string,long\r\n#group,true,true\r\n#default,,\r\n,error,reference\r\n,Failed to parse,897\r\n';
    expect(() => parseAnnotatedCsv(csv)).toThrow(/Failed to parse/);
  });
});

// ---------------------------------------------------------------------------
// Repository tests
// ---------------------------------------------------------------------------

describe('InfluxDbStorageRepository', () => {
  it('createObject + getObject round-trip writes a point via line protocol', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/hello', content: { body: 'hi' } }),
    );
    expect(created.key).toBe('notes/hello');
    expect(created.metadata?.extension).toBe('md');
    expect(created.metadata?.revisionId).toEqual(expect.any(String));

    // The file point, plus a folder point for `notes`.
    expect(mock.points).toHaveLength(2);
    expect(fileSeries()[0]).toMatchObject({
      measurement: 'contentia_storage',
      tags: { kind: 'file', parent: 'notes', name: 'hello', extension: 'md', path: 'notes/hello.md' },
      fields: { content: JSON.stringify('hi'), revision: created.metadata?.revisionId },
    });

    const fetched = await ContentiaTask.runPromise(repo.getObject('notes/hello'));
    expect(fetched.content).toEqual({ body: 'hi' });
  });

  it('write request uses `Authorization: Token <token>` header (NOT Bearer)', async () => {
    let lastAuth: string | null = null;
    const sniff: typeof fetch = async (input, init) => {
      lastAuth = (init?.headers as Record<string, string> | undefined)?.['Authorization'] ?? null;
      return mock.fetch(input, init);
    };
    const repo = makeRepo(sniff);
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    // *The* distinctive auth-header quirk.
    expect(lastAuth).toBe(`Token ${INFLUX_TEST_TOKEN}`);
    expect(lastAuth).not.toContain('Bearer');
  });

  it('write body is line protocol — newline-delimited points with tag=value field=value timestamp', async () => {
    let lastWriteBody: string | null = null;
    const sniff: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : (input as URL).toString();
      if (url.includes('/api/v2/write')) lastWriteBody = init?.body as string;
      return mock.fetch(input, init);
    };
    const repo = makeRepo(sniff);
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'x', content: { body: 'a' } }),
    );
    expect(lastWriteBody).toBeTruthy();
    // Line protocol shape: `measurement,tag=v,tag=v field=v timestamp`.
    expect(lastWriteBody).toMatch(/^contentia_storage,/);
    expect(lastWriteBody).toContain('kind=file');
    expect(lastWriteBody).toContain('content="\\"a\\""');
    // Nanosecond timestamp suffix (19 digits).
    expect(lastWriteBody).toMatch(/ \d{19}$/);
  });

  it('reads use Flux pipeline DSL with |> last() and pivot', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/hello', content: { body: 'hi' } }),
    );
    await ContentiaTask.runPromise(repo.getObject('notes/hello'));
    const flux = mock.lastFlux();
    expect(flux).toContain('from(bucket: "cms")');
    expect(flux).toContain('|> range(start: 0)');
    expect(flux).toContain('|> filter(fn: (r) =>');
    expect(flux).toContain('|> last()');
    expect(flux).toContain('|> pivot(rowKey: ["_time"]');
  });

  it('updateObject re-writes the point — `|> last()` reads return the new value', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'x', content: { body: 'a' } }),
    );
    await new Promise(r => setTimeout(r, 2)); // ensure timestamp advances
    await ContentiaTask.runPromise(
      repo.updateObject({ key: 'x', content: { body: 'b' } }),
    );
    // Two physical points in storage now.
    expect(mock.points).toHaveLength(2);
    // Reads see only the latest via |> last().
    const fetched = await ContentiaTask.runPromise(repo.getObject('x'));
    expect(fetched.content).toEqual({ body: 'b' });
  });

  it('revisionId changes even when the update lands in the same millisecond', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'x', content: { body: 'a' } }),
    );
    const updated = await ContentiaTask.runPromise(repo.updateObject({ key: 'x', content: { body: 'b' } }));
    expect(updated.content).toEqual({ body: 'b' });
    expect(updated.metadata?.revisionId).toBeDefined();
    expect(updated.metadata?.revisionId).not.toBe(created.metadata?.revisionId);
  });

  it('createObject rejects duplicates via application-level probe', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    await expect(
      ContentiaTask.runPromise(
        repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'b' } }),
      ),
    ).rejects.toThrow(/already exists/i);
  });

  it('round-trips content with line breaks, quotes and backslashes', async () => {
    const repo = makeRepo();
    const body = '# Title\n\nA "quoted" line,\r\nwith a \\ backslash.\n';
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/multi', content: { body } }));
    const fetched = await ContentiaTask.runPromise(repo.getObject('notes/multi'));
    expect(fetched.content).toEqual({ body });
  });

  it('round-trips a key holding `${`, which Flux would otherwise interpolate', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/${x}', content: { body: 'a' } }));
    const fetched = await ContentiaTask.runPromise(repo.getObject('notes/${x}'));
    expect(fetched.content).toEqual({ body: 'a' });
  });

  it('removeAtoms does N parallel /api/v2/delete calls', async () => {
    const repo = makeRepo();
    for (const k of ['a', 'b', 'c']) {
      await ContentiaTask.runPromise(
        repo.createObject({ type: 'object', key: `notes/${k}`, content: { body: k } }),
      );
    }
    mock.calls.delete = 0;
    const removed = await ContentiaStream.runPromiseCollect(
      repo.removeAtoms(['notes/a', 'notes/b', 'notes/c']),
    );
    expect(removed.done).toEqual({ removed: 3, skipped: 0 });
    expect([...removed.data].sort()).toEqual(['notes/a', 'notes/b', 'notes/c']);
    // Honest: 3 separate DELETE calls — Influx v2 has no OR predicate.
    expect(mock.calls.delete).toBe(3);
    // After delete, no `kind=file` series remain.
    expect(fileSeries()).toHaveLength(0);
  });

  it('delete body is a `_measurement="X" AND kind="file" AND path="Y"` predicate', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    let lastDeleteBody: string | null = null;
    const sniff: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : (input as URL).toString();
      if (url.includes('/api/v2/delete')) lastDeleteBody = init?.body as string;
      return mock.fetch(input, init);
    };
    await ContentiaStream.runPromiseCollect(makeRepo(sniff).removeAtoms(['notes/x']));
    expect(lastDeleteBody).toBeTruthy();
    const body = JSON.parse(lastDeleteBody!);
    expect(body.predicate).toBe('_measurement="contentia_storage" AND kind="file" AND path="notes/x.md"');
    // Time bounds are full-range by default.
    expect(body.start).toBeTruthy();
    expect(body.stop).toBeTruthy();
  });

  it('removeAtoms reports missing keys as skipped', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }),
    );
    const removed = await ContentiaStream.runPromiseCollect(
      repo.removeAtoms(['notes/a', 'notes/nope']),
    );
    expect(removed.done).toEqual({ removed: 1, skipped: 1 });
    expect(removed.recoverableErrors[0]).toBeInstanceOf(NotFoundError);
  });

  it('removeAtoms deletes an empty folder and refuses a non-empty one', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'empty' }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'full/doc', content: { body: 'x' } }));

    const removed = await ContentiaStream.runPromiseCollect(repo.removeAtoms(['empty', 'full']));
    expect(removed.data).toEqual(['empty']);
    expect(removed.done).toEqual({ removed: 1, skipped: 1 });
    expect(removed.recoverableErrors[0]).toBeInstanceOf(ForbiddenError);
    await expect(ContentiaTask.runPromise(repo.getFolder('empty'))).rejects.toThrow(/not found/i);
    expect((await ContentiaTask.runPromise(repo.getFolder('full'))).key).toBe('full');
  });

  it('listAtomSummaries dispatches a Flux query with filter(r.parent == "X")', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }));
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'notes/b', content: { body: 'b' } }));
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes/sub' }));

    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('notes', { depth: 1, pagination: PAGE }),
    );
    const types = collected.data.reduce((acc, s) => {
      acc[s.key] = s.type;
      return acc;
    }, {} as Record<string, string>);
    expect(types).toEqual({
      'notes/a': 'object-summary',
      'notes/b': 'object-summary',
      'notes/sub': 'folder-summary',
    });
    expect(mock.lastFlux()).toContain('r.parent == "notes"');
  });

  it('lists entries at the root (InfluxDB rejects an empty parent tag)', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createObject({ type: 'object', key: 'top', content: { body: 'x' } }));
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'notes' }));
    const collected = await ContentiaStream.runPromiseCollect(
      repo.listAtomSummaries('', { depth: 1, pagination: PAGE }),
    );
    expect(collected.data.map(s => s.key).sort()).toEqual(['notes', 'top']);
  });

  it('createFolder writes a kind=folder point, once', async () => {
    const repo = makeRepo();
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'empty' }));
    await ContentiaTask.runPromise(repo.createFolder({ type: 'folder', key: 'empty' }));
    expect(mock.points).toHaveLength(1);
    expect(mock.points[0]).toMatchObject({ tags: { kind: 'folder', parent: '/', name: 'empty', path: 'empty' } });
  });

  it('getFolder fails for a missing folder path', async () => {
    const repo = makeRepo();
    await expect(ContentiaTask.runPromise(repo.getFolder('nowhere'))).rejects.toThrow(/not found|empty/i);
  });

  it('measurement-name validation rejects injection patterns', async () => {
    expect(() =>
      new InfluxDbStorageRepository({
        dataSource: makeDataSource(),
        measurement: 'evil; DROP measurement contentia_storage',
        serializerRegistry: serializerRegistry as never,
        defaultFileExtension: 'md',
      })
    ).toThrow(/Invalid Flux\/measurement identifier/);
  });
});

describe('InfluxDbStorageRepository lookup failures', () => {
  const unavailable = intercept('/api/v2/query', () => new Response('{"message":"busy"}', { status: 503 }));

  it('getObject surfaces a failed query as the mapped error, not NotFoundError', async () => {
    await ContentiaTask.runPromise(makeRepo().createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }));
    const error = await ContentiaTask.runPromise(makeRepo(unavailable).getObject('notes/a')).catch(e => e);
    expect(error).toBeInstanceOf(ServiceUnavailableError);
  });

  it('getAtom surfaces a failed query as the mapped error, not NotFoundError', async () => {
    const error = await ContentiaTask.runPromise(makeRepo(unavailable).getAtom('notes/a')).catch(e => e);
    expect(error).toBeInstanceOf(ServiceUnavailableError);
  });

  it('createObject does not write when the existence probe fails', async () => {
    const error = await ContentiaTask.runPromise(
      makeRepo(unavailable).createObject({ type: 'object', key: 'notes/a', content: { body: 'a' } }),
    ).catch(e => e);
    expect(error).toBeInstanceOf(ServiceUnavailableError);
    expect(mock.points).toHaveLength(0);
  });

  it('removeAtoms reports a failed lookup as that error, not as a missing key', async () => {
    const removed = await ContentiaStream.runPromiseCollect(makeRepo(unavailable).removeAtoms(['notes/a']));
    expect(removed.done).toEqual({ removed: 0, skipped: 1 });
    expect(removed.recoverableErrors[0]).toBeInstanceOf(ServiceUnavailableError);
  });

  it('an error table in a 200 response fails the read instead of being read as data', async () => {
    const failsMidStream = intercept(
      '/api/v2/query',
      () => new Response(',result,table,error,reference\r\n,,0,panic: out of memory,\r\n', { status: 200 }),
    );
    const error = await ContentiaTask.runPromise(makeRepo(failsMidStream).getAtom('notes/a')).catch(e => e);
    expect(error).toBeInstanceOf(InternalError);
    expect((error as Error).message).toMatch(/out of memory/);
  });
});

describe('InfluxDbStorageRepository timestamps', () => {
  const at = (iso: string) => vi.spyOn(Date, 'now').mockReturnValue(Date.parse(iso));

  it('updateObject keeps createdAt and moves updatedAt', async () => {
    const repo = makeRepo();
    at('2026-05-01T10:00:00.000Z');
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    at('2026-05-02T10:00:00.000Z');
    await ContentiaTask.runPromise(repo.updateObject({ key: 'notes/x', content: { body: 'b' } }));
    at('2026-05-03T10:00:00.000Z');
    const updated = await ContentiaTask.runPromise(repo.updateObject({ key: 'notes/x', content: { body: 'c' } }));

    expect(Date.parse(created.createdAt!)).toBe(Date.parse('2026-05-01T10:00:00.000Z'));
    expect(updated.createdAt).toBe(created.createdAt);
    expect(Date.parse(updated.updatedAt!)).toBe(Date.parse('2026-05-03T10:00:00.000Z'));
    expect((await ContentiaTask.runPromise(repo.getObject('notes/x'))).createdAt).toBe(created.createdAt);
  });

  it('createOrUpdateObject over an existing object keeps its createdAt', async () => {
    const repo = makeRepo();
    at('2026-05-01T10:00:00.000Z');
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'notes/x', content: { body: 'a' } }),
    );
    at('2026-05-02T10:00:00.000Z');
    const overwritten = await ContentiaTask.runPromise(
      repo.createOrUpdateObject({ type: 'object', key: 'notes/x', content: { body: 'b' } }),
    );
    expect(overwritten.content).toEqual({ body: 'b' });
    expect(overwritten.createdAt).toBe(created.createdAt);
    expect(overwritten.updatedAt).not.toBe(created.createdAt);
  });
});

describe('InfluxDbStorageRepository write preconditions', () => {
  it('declares every precondition best-effort: InfluxDB has no conditional write', async () => {
    const { writePreconditions } = await ContentiaTask.runPromise(makeRepo().getCapabilities());
    expect(writePreconditions).toMatchObject({
      ifAbsent: 'best-effort',
      ifVersion: 'best-effort',
      ifEmpty: 'best-effort',
    });
  });

  it('updateObject with a stale revisionId fails without writing', async () => {
    const repo = makeRepo();
    const created = await ContentiaTask.runPromise(
      repo.createObject({ type: 'object', key: 'x', content: { body: 'a' } }),
    );
    await ContentiaTask.runPromise(repo.updateObject({ key: 'x', content: { body: 'b' } }));
    mock.calls.write = 0;

    const error = await ContentiaTask.runPromise(
      repo.updateObject({ key: 'x', content: { body: 'c' }, metadata: { revisionId: created.metadata?.revisionId } }),
    ).catch(e => e);
    expect(error).toBeInstanceOf(VersionMismatchError);
    expect(mock.calls.write).toBe(0);
    expect((await ContentiaTask.runPromise(repo.getObject('x'))).content).toEqual({ body: 'b' });
  });
});

describe('InfluxDbStorageRepository stored content', () => {
  const seed = (content: string) =>
    mock.points.push({
      measurement: 'contentia_storage',
      tags: { kind: 'file', parent: 'notes', name: 'broken', extension: 'json', path: 'notes/broken.json' },
      fields: { content, revision: 'r1' },
      timeNs: 1_800_000_000_000_000_000n,
    });

  it('getObject fails with InvalidData when the stored content does not parse', async () => {
    seed(JSON.stringify('{not json'));
    const error = await ContentiaTask.runPromise(makeRepo().getObject('notes/broken')).catch(e => e);
    expect(error).toBeInstanceOf(InvalidData);
  });

  it('getObject fails with InvalidData when the content field is not a JSON string', async () => {
    seed('not a json string');
    const error = await ContentiaTask.runPromise(makeRepo().getObject('notes/broken')).catch(e => e);
    expect(error).toBeInstanceOf(InvalidData);
  });
});
