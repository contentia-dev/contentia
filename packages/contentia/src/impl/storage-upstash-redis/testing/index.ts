import type { StorageObjectContent } from 'contentia/storage';
import type { StorageContractCase } from 'contentia/storage/testing';

import {
  CREATE_FOLDER_SCRIPT,
  CREATE_SCRIPT,
  REMOVE_FOLDER_SCRIPT,
  REMOVE_OBJECT_SCRIPT,
  UPDATE_SCRIPT,
  UPSERT_SCRIPT,
} from '../redis-scripts.js';
import { UpstashRedisStorageRepository } from '../redis-storage-repository.js';

// ---------------------------------------------------------------------------
// In-memory Redis behind the Upstash REST API:
//
//   POST /          body ["CMD", ...args]            → 200 { result } | 400 { error }
//   POST /pipeline  body [["CMD", ...], ...]         → 200 [{ result } | { error }, ...]
//
// Values are typed as in Redis: a string, a hash or a set. A command on a key
// of another type fails with WRONGTYPE, and a set or hash left empty is
// deleted. `EVAL` runs the repository's scripts from
// `redis-scripts.ts`, each implemented here step for step; any other script is
// an error, so a changed script must be modelled here first. A script runs to
// completion before the next command, as on Redis; like Redis, it does not
// undo the writes it made before a command in it failed. Only the commands
// the repository sends are modelled; any other, SCAN included, fails as an
// unknown command.
//
// `raceBeforeWrite(write)` plays another client whose commands run just
// before the next request that writes (SET, DEL, HSET, HINCRBY, SADD, SREM or
// EVAL).
// ---------------------------------------------------------------------------

export const FAKE_UPSTASH_URL = 'https://test.upstash.io';

/** A stored value: a Redis string, a Redis hash, or a Redis set. */
export type FakeRedisValue = string | Map<string, string> | Set<string>;

type Command = readonly (string | number)[];

export interface FakeUpstashRedis {
  readonly fetch: typeof fetch;
  /** Every key → its value. */
  readonly store: Map<string, FakeRedisValue>;
  /** Every command received, in order; a pipeline's commands one by one. */
  readonly commands: Command[];
  /** Every command executed, in order, including the ones a script ran. */
  readonly executed: Command[];
  /** Run one command against the store, as a client would; throws on a Redis error. */
  run(command: Command): unknown;
  /** Queue `write` to run once, just before the next request that writes. */
  raceBeforeWrite(write: (redis: { run(command: Command): unknown }) => void): void;
}

class RedisError extends Error {}

const WRONGTYPE = 'WRONGTYPE Operation against a key holding the wrong kind of value';
const WRITES = new Set(['SET', 'DEL', 'HSET', 'HINCRBY', 'SADD', 'SREM', 'EVAL']);

export const createFakeUpstashRedis = (url: string = FAKE_UPSTASH_URL): FakeUpstashRedis => {
  const store = new Map<string, FakeRedisValue>();
  const commands: Command[] = [];
  const executed: Command[] = [];
  let pendingRace: ((redis: { run(command: Command): unknown }) => void) | undefined;

  const hash = (key: string, create: boolean): Map<string, string> | undefined => {
    const value = store.get(key);
    if (value === undefined) {
      if (!create) return undefined;
      const fresh = new Map<string, string>();
      store.set(key, fresh);
      return fresh;
    }
    if (!(value instanceof Map)) throw new RedisError(WRONGTYPE);
    return value;
  };

  const set = (key: string, create: boolean): Set<string> | undefined => {
    const value = store.get(key);
    if (value === undefined) {
      if (!create) return undefined;
      const fresh = new Set<string>();
      store.set(key, fresh);
      return fresh;
    }
    if (!(value instanceof Set)) throw new RedisError(WRONGTYPE);
    return value;
  };

  /** `link_folders(k, a)` of `redis-scripts.ts`, with `k` and `a` counted from 0. */
  const linkFolders = (keys: string[], argv: string[], k: number, a: number): void => {
    for (let i = 0; k + 2 * i < keys.length; i++) {
      run(['SET', keys[k + 2 * i]!, '', 'NX']);
      run(['SADD', keys[k + 2 * i + 1]!, argv[a + i]!]);
    }
  };

  /** The scripts of `redis-scripts.ts`, step for step. */
  const scripts = new Map<string, (keys: string[], argv: string[]) => unknown>([
    [CREATE_SCRIPT, (keys, argv) => {
      const n = Number(argv[0]);
      for (let i = 0; i < n; i++) if (run(['EXISTS', keys[i]!]) === 1) return 0;
      run(['HSET', keys[Number(argv[1]) - 1]!, 'content', argv[2]!, 'revision', 1]);
      run(['SADD', keys[n]!, argv[3]!]);
      linkFolders(keys, argv, n + 1, 4);
      return 1;
    }],
    [UPDATE_SCRIPT, (keys, argv) => {
      if (run(['EXISTS', keys[0]!]) === 0) return -1;
      if (argv[1] !== '' && run(['HGET', keys[0]!, 'revision']) !== argv[1]) return 0;
      run(['HSET', keys[0]!, 'content', argv[0]!]);
      return run(['HINCRBY', keys[0]!, 'revision', 1]);
    }],
    [UPSERT_SCRIPT, (keys, argv) => {
      run(['HSET', keys[0]!, 'content', argv[0]!]);
      const revision = run(['HINCRBY', keys[0]!, 'revision', 1]);
      run(['SADD', keys[1]!, argv[1]!]);
      linkFolders(keys, argv, 2, 2);
      return revision;
    }],
    [CREATE_FOLDER_SCRIPT, (keys, argv) => {
      linkFolders(keys, argv, 0, 0);
      return 1;
    }],
    [REMOVE_OBJECT_SCRIPT, (keys, argv) => {
      const removed = run(['DEL', keys[0]!]);
      run(['SREM', keys[1]!, argv[0]!]);
      return removed;
    }],
    [REMOVE_FOLDER_SCRIPT, (keys, argv) => {
      if (run(['EXISTS', keys[0]!]) === 0) return 'missing';
      if ((run(['SCARD', keys[1]!]) as number) > 0) return 'not_empty';
      run(['DEL', keys[0]!]);
      run(['SREM', keys[2]!, argv[0]!]);
      return 'removed';
    }],
  ]);

  const run = (command: Command): unknown => {
    executed.push(command);
    const op = String(command[0]).toUpperCase();
    const args = command.slice(1).map(String);
    switch (op) {
      case 'GET': {
        const value = store.get(args[0]!);
        if (value !== undefined && typeof value !== 'string') throw new RedisError(WRONGTYPE);
        return value ?? null;
      }
      case 'SET': {
        const nx = args.slice(2).some(a => a.toUpperCase() === 'NX');
        if (nx && store.has(args[0]!)) return null;
        store.set(args[0]!, args[1]!);
        return 'OK';
      }
      case 'DEL':
        return args.filter(k => store.delete(k)).length;
      case 'EXISTS':
        return args.filter(k => store.has(k)).length;
      case 'HGET':
        return hash(args[0]!, false)?.get(args[1]!) ?? null;
      case 'HMGET': {
        const fields = hash(args[0]!, false);
        return args.slice(1).map(f => fields?.get(f) ?? null);
      }
      case 'HSET': {
        if (args.length < 3 || args.length % 2 === 0) {
          throw new RedisError("ERR wrong number of arguments for 'hset' command");
        }
        const fields = hash(args[0]!, true)!;
        let added = 0;
        for (let i = 1; i < args.length; i += 2) {
          if (!fields.has(args[i]!)) added += 1;
          fields.set(args[i]!, args[i + 1]!);
        }
        return added;
      }
      case 'SADD': {
        const members = set(args[0]!, true)!;
        let added = 0;
        for (const m of args.slice(1)) {
          if (!members.has(m)) added += 1;
          members.add(m);
        }
        return added;
      }
      case 'SREM': {
        const members = set(args[0]!, false);
        if (!members) return 0;
        const removed = args.slice(1).filter(m => members.delete(m)).length;
        if (members.size === 0) store.delete(args[0]!);
        return removed;
      }
      case 'SCARD':
        return set(args[0]!, false)?.size ?? 0;
      case 'SMEMBERS':
        return [...(set(args[0]!, false) ?? [])];
      case 'HINCRBY': {
        const fields = hash(args[0]!, true)!;
        const current = fields.get(args[1]!) ?? '0';
        if (!/^-?\d+$/.test(current)) throw new RedisError('ERR hash value is not an integer');
        const next = Number(current) + Number(args[2]);
        fields.set(args[1]!, String(next));
        return next;
      }
      case 'EVAL': {
        const script = scripts.get(args[0]!);
        if (!script) throw new RedisError('ERR fake: unrecognised script');
        const numKeys = Number(args[1]);
        const keys = args.slice(2, 2 + numKeys);
        try {
          return script(keys, args.slice(2 + numKeys));
        } catch (err) {
          throw new RedisError(`ERR Error running script: ${(err as Error).message}`);
        }
      }
      default:
        throw new RedisError(`ERR unknown command '${op}'`);
    }
  };

  const envelope = (command: Command): { result?: unknown, error?: string } => {
    commands.push(command);
    try {
      return { result: run(command) };
    } catch (err) {
      if (err instanceof RedisError) return { error: err.message };
      throw err;
    }
  };

  const concurrentWrite = (batch: readonly Command[]): void => {
    const write = pendingRace;
    if (!write || !batch.some(c => WRITES.has(String(c[0]).toUpperCase()))) return;
    pendingRace = undefined;
    write({ run });
  };

  const fakeFetch: typeof fetch = async (input, init) => {
    const href = typeof input === 'string' ? input : (input as URL).toString();
    if (!href.startsWith(url) || (init?.method ?? 'GET').toUpperCase() !== 'POST') {
      return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
    }
    const body = JSON.parse(init?.body as string) as unknown;
    const json = (value: unknown, status = 200) =>
      new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
    if (new URL(href).pathname === '/pipeline') {
      const batch = body as Command[];
      concurrentWrite(batch);
      return json(batch.map(envelope));
    }
    concurrentWrite([body as Command]);
    const result = envelope(body as Command);
    return json(result, result.error === undefined ? 200 : 400);
  };

  return {
    fetch: fakeFetch,
    store,
    commands,
    executed,
    run,
    raceBeforeWrite: write => {
      pendingRace = write;
    },
  };
};

const makeSerializerRegistry = () => ({
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
    deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw) as StorageObjectContent,
  },
});

export const upstashRedisContractCase: StorageContractCase = {
  name: 'UpstashRedisStorageRepository',
  missingFolderBehavior: 'warning',
  async makeRepo() {
    const redis = createFakeUpstashRedis();
    return new UpstashRedisStorageRepository({
      url: FAKE_UPSTASH_URL,
      token: 'fake-token',
      fetch: redis.fetch,
      namespace: 'contentia:storage',
      serializerRegistry: makeSerializerRegistry(),
      defaultFileExtension: 'json',
    });
  },
};
