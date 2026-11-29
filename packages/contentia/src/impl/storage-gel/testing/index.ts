import type { StorageContractCase } from 'contentia/storage/testing';

import { GelDataSource } from '../gel-datasource.js';
import { GelStorageRepository } from '../gel-storage-repository.js';

// ---------------------------------------------------------------------------
// In-memory Gel HTTP EdgeQL fake. It answers `POST /branch/{branch}/edgeql`
// for the EdgeQL shapes the repository sends (whitespace collapsed), against
// the schema in the README:
//
//   - Shapes are checked: an unknown property is InvalidReferenceError, an
//     INSERT without every required property is MissingRequiredError, and a
//     `<str>` / `<int64>` parameter of the wrong type is InvalidValueError.
//   - Every `$name` in the query must be in `variables`, and nothing else.
//   - The README's exclusive constraints hold: `path` on both types, and
//     `(.parent, .name)` on ContentiaFile. A violation is ConstraintViolationError
//     with Gel's message, `path violates exclusivity constraint` or
//     `ContentiaFile violates exclusivity constraint`. `UNLESS CONFLICT ON .path`
//     only covers a conflict on `path`.
//   - Each request runs to completion before the next starts, as one
//     serializable statement does. An intercept hook that changes `objects`
//     plays a writer that committed just before the statement.
//   - Like Gel, EdgeQL errors come back as HTTP 200 with `{ error }`; bad
//     credentials are HTTP 401 and unknown paths HTTP 404, both as plain text.
// ---------------------------------------------------------------------------

export const FAKE_GEL_URL = 'http://gel.test:5656';
export const FAKE_GEL_BRANCH = 'main';

export type FakeGelType = 'ContentiaFile' | 'ContentiaFolder';

export interface FakeGelObject {
  id: string;
  [property: string]: unknown;
}

/** One EdgeQL request the fake received. `query` has its whitespace collapsed. */
export interface FakeGelRequest {
  readonly query: string;
  readonly variables: Record<string, unknown>;
}

export interface FakeGelOptions {
  readonly url?: string;
  readonly branch?: string;
  /** The exact `Authorization` header every request must carry; others get 401. Unset: no check. */
  readonly authorization?: string;
}

export interface FakeGel {
  readonly url: string;
  readonly branch: string;
  readonly fetch: typeof fetch;
  /** type → `path` → object. */
  readonly objects: Record<FakeGelType, Map<string, FakeGelObject>>;
  /** Every EdgeQL request received, in order, including intercepted ones. */
  readonly requests: FakeGelRequest[];
  /**
   * Run `hook` before the fake handles each request. Return a `Response` to answer it yourself,
   * or `undefined` to let the fake handle it (after any state changes the hook made).
   */
  intercept(hook: (request: FakeGelRequest) => Response | undefined): void;
}

const SCHEMA: Record<FakeGelType, { required: readonly string[], optional: readonly string[] }> = {
  ContentiaFile: {
    required: ['path', 'parent', 'name', 'extension', 'revision', 'createdAt', 'updatedAt'],
    optional: ['content'],
  },
  ContentiaFolder: {
    required: ['path', 'parent', 'name', 'createdAt', 'updatedAt'],
    optional: [],
  },
};
const INT64_PROPERTIES = new Set(['revision']);
/** Exclusive constraints per type: a property, or a tuple of properties on the object type. */
const EXCLUSIVE: Record<FakeGelType, ReadonlyArray<readonly string[]>> = {
  ContentiaFile: [['path'], ['parent', 'name']],
  ContentiaFolder: [['path']],
};

class EdgeqlFailure extends Error {
  constructor(readonly type: string, readonly code: number, message: string) {
    super(message);
  }
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A Gel-shaped EdgeQL error response (HTTP 200 with `{ error }`), for intercept hooks. */
export const gelErrorResponse = (type: string, code: number, message: string): Response =>
  json({ error: { message, type, code } });

const T = '(ContentiaFile|ContentiaFolder)';

export const createFakeGel = (options: FakeGelOptions = {}): FakeGel => {
  const url = options.url ?? FAKE_GEL_URL;
  const branch = options.branch ?? FAKE_GEL_BRANCH;
  const objects: Record<FakeGelType, Map<string, FakeGelObject>> = {
    ContentiaFile: new Map(),
    ContentiaFolder: new Map(),
  };
  const requests: FakeGelRequest[] = [];
  const hooks: Array<(request: FakeGelRequest) => Response | undefined> = [];
  let idCounter = 0;
  const newId = () => `00000000-0000-0000-0000-${(++idCounter).toString().padStart(12, '0')}`;

  const checkProperty = (type: FakeGelType, property: string): void => {
    const { required, optional } = SCHEMA[type];
    if (property !== 'id' && !required.includes(property) && !optional.includes(property)) {
      throw new EdgeqlFailure(
        'InvalidReferenceError',
        0x04_03_00_02,
        `object type 'default::${type}' has no link or property '${property}'`,
      );
    }
  };

  const project = (type: FakeGelType, object: FakeGelObject, fields: string): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const field of fields.split(',').map(f => f.trim())) {
      checkProperty(type, field);
      out[field] = object[field] ?? null;
    }
    return out;
  };

  /** Evaluate `a := <str>$a, b := 1, c := .c + 1` against `variables` (and `current` for `.c`). */
  const assignments = (
    type: FakeGelType,
    shape: string,
    variables: Record<string, unknown>,
    current?: FakeGelObject,
  ): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const part of shape.split(',').map(p => p.trim())) {
      const m = part.match(/^(\w+) := (.+)$/);
      if (!m) throw new EdgeqlFailure('EdgeQLSyntaxError', 0x04_01_01_00, `fake: unrecognised assignment: ${part}`);
      const [, property, expression] = m as unknown as [string, string, string];
      checkProperty(type, property);
      let value: unknown;
      let v: RegExpMatchArray | null;
      if ((v = expression.match(/^<(str|int64)>\$(\w+)$/))) {
        value = variables[v[2]!];
        const ok = v[1] === 'str' ? typeof value === 'string' : Number.isSafeInteger(value);
        if (!ok) throw new EdgeqlFailure('InvalidValueError', 0x05_01_00_00, `invalid input for $${v[2]}`);
      } else if ((v = expression.match(/^(\d+)$/))) {
        value = Number(v[1]);
      } else if (current && (v = expression.match(/^\.(\w+) \+ (\d+)$/))) {
        value = (current[v[1]!] as number) + Number(v[2]);
      } else {
        throw new EdgeqlFailure('EdgeQLSyntaxError', 0x04_01_01_00, `fake: unrecognised expression: ${expression}`);
      }
      const wantsInt = INT64_PROPERTIES.has(property);
      if (wantsInt !== (typeof value === 'number')) {
        throw new EdgeqlFailure('InvalidValueError', 0x05_01_00_00, `invalid value for property '${property}'`);
      }
      out[property] = value;
    }
    return out;
  };

  /** Throw ConstraintViolationError when `values` collides with a stored object on an exclusive constraint. */
  const checkExclusive = (type: FakeGelType, values: Record<string, unknown>): void => {
    for (const properties of EXCLUSIVE[type]) {
      const taken = [...objects[type].values()].some(o => properties.every(p => o[p] === values[p]));
      if (taken) {
        const subject = properties.length === 1 ? properties[0]! : type;
        throw new EdgeqlFailure(
          'ConstraintViolationError',
          0x05_02_00_01,
          `${subject} violates exclusivity constraint`,
        );
      }
    }
  };

  const insert = (type: FakeGelType, shape: string, variables: Record<string, unknown>): FakeGelObject => {
    const values = assignments(type, shape, variables);
    checkExclusive(type, values);
    for (const property of SCHEMA[type].required) {
      if (values[property] === undefined) {
        throw new EdgeqlFailure(
          'MissingRequiredError',
          0x05_02_00_03,
          `missing value for required property 'default::${type}.${property}'`,
        );
      }
    }
    const object: FakeGelObject = { ...values, id: newId() };
    objects[type].set(values['path'] as string, object);
    return object;
  };

  const update = (type: FakeGelType, object: FakeGelObject, shape: string, variables: Record<string, unknown>) => {
    const updated: FakeGelObject = { ...object, ...assignments(type, shape, variables, object) };
    objects[type].set(updated['path'] as string, updated);
    return updated;
  };

  const evaluate = (q: string, vars: Record<string, unknown>): unknown[] => {
    let m = q.match(
      new RegExp(
        `^SELECT ${T} \\{ ([\\w, ]+) \\} FILTER \\.parent = <str>\\$parent AND \\.name = <str>\\$name LIMIT 1$`,
      ),
    );
    if (m) {
      const type = m[1] as FakeGelType;
      const found = [...objects[type].values()].find(o => o['parent'] === vars['parent'] && o['name'] === vars['name']);
      return found ? [project(type, found, m[2]!)] : [];
    }

    m = q.match(new RegExp(`^SELECT ${T} \\{ ([\\w, ]+) \\} FILTER \\.path = <str>\\$path LIMIT 1$`));
    if (m) {
      const type = m[1] as FakeGelType;
      const found = objects[type].get(vars['path'] as string);
      return found ? [project(type, found, m[2]!)] : [];
    }

    m = q.match(new RegExp(`^SELECT ${T} \\{ ([\\w, ]+) \\}( FILTER \\.parent = <str>\\$parent)?( LIMIT 1)?$`));
    if (m) {
      const type = m[1] as FakeGelType;
      const matches = [...objects[type].values()]
        .filter(o => m![3] === undefined || o['parent'] === vars['parent'])
        .map(o => project(type, o, m![2]!));
      return m[4] === undefined ? matches : matches.slice(0, 1);
    }

    m = q.match(
      new RegExp(
        `^INSERT ${T} \\{ (.+?) \\}( UNLESS CONFLICT ON \\.path( ELSE \\( UPDATE ${T} SET \\{ (.+?) \\} \\))?)?$`,
      ),
    );
    if (m) {
      const type = m[1] as FakeGelType;
      const path = assignments(type, m[2]!, vars)['path'] as string;
      const existing = objects[type].get(path);
      // Without `UNLESS CONFLICT`, or with no conflict on `path`, every constraint is checked.
      if (!existing || m[3] === undefined) return [{ id: insert(type, m[2]!, vars).id }];
      if (m[4] === undefined) return [];
      return [{ id: update(m[5] as FakeGelType, existing, m[6]!, vars).id }];
    }

    m = q.match(
      new RegExp(
        `^UPDATE ${T} FILTER \\.path = <str>\\$path( AND \\.revision = <int64>\\$revision)? SET \\{ (.+?) \\}$`,
      ),
    );
    if (m) {
      const type = m[1] as FakeGelType;
      const existing = objects[type].get(vars['path'] as string);
      if (!existing) return [];
      if (m[2] !== undefined) {
        if (!Number.isSafeInteger(vars['revision'])) {
          throw new EdgeqlFailure('InvalidValueError', 0x05_01_00_00, 'invalid input for $revision');
        }
        if (existing['revision'] !== vars['revision']) return [];
      }
      return [{ id: update(type, existing, m[3]!, vars).id }];
    }

    m = q.match(
      new RegExp(`^FOR p IN array_unpack\\(<array<str>>\\$paths\\) UNION \\( DELETE ${T} FILTER \\.path = p \\)$`),
    );
    if (m) {
      const type = m[1] as FakeGelType;
      const deleted: Array<{ id: string }> = [];
      for (const path of vars['paths'] as string[]) {
        const existing = objects[type].get(path);
        if (existing && objects[type].delete(path)) deleted.push({ id: existing.id });
      }
      return deleted;
    }

    m = q.match(
      new RegExp(
        `^DELETE ContentiaFolder FILTER \\.path = <str>\\$path AND NOT EXISTS \\(SELECT ContentiaFile FILTER \\.parent = <str>\\$path\\) AND NOT EXISTS \\(SELECT DETACHED ContentiaFolder FILTER \\.parent = <str>\\$path\\)$`,
      ),
    );
    if (m) {
      const path = vars['path'] as string;
      const existing = objects.ContentiaFolder.get(path);
      const hasChild = [...objects.ContentiaFile.values(), ...objects.ContentiaFolder.values()]
        .some(o => o['parent'] === path);
      if (!existing || hasChild) return [];
      objects.ContentiaFolder.delete(path);
      return [{ id: existing.id }];
    }

    throw new EdgeqlFailure('EdgeQLSyntaxError', 0x04_01_01_00, `fake: unrecognised EdgeQL: ${q.slice(0, 150)}`);
  };

  const fakeFetch: typeof fetch = async (input, init) => {
    const href = typeof input === 'string' ? input : (input as URL).toString();
    if (!href.startsWith(url)) return new Response('unknown host', { status: 404 });
    if (new URL(href).pathname !== `/branch/${branch}/edgeql` || (init?.method ?? 'GET').toUpperCase() !== 'POST') {
      return new Response('Unknown path', { status: 404 });
    }
    const body = JSON.parse(init?.body as string) as { query: string, variables?: Record<string, unknown> };
    const request: FakeGelRequest = {
      query: body.query.replace(/\s+/g, ' ').trim(),
      variables: body.variables ?? {},
    };
    requests.push(request);
    for (const hook of hooks) {
      const answer = hook(request);
      if (answer) return answer;
    }
    const headers = (init?.headers as Record<string, string> | undefined) ?? {};
    if (options.authorization !== undefined && headers['Authorization'] !== options.authorization) {
      return new Response('authentication failed', { status: 401 });
    }
    try {
      const referenced = new Set([...request.query.matchAll(/\$(\w+)/g)].map(m => m[1]!));
      for (const name of referenced) {
        if (!(name in request.variables)) {
          throw new EdgeqlFailure('QueryArgumentError', 0x04_02_00_00, `missing named argument '${name}'`);
        }
      }
      for (const name of Object.keys(request.variables)) {
        if (!referenced.has(name)) {
          throw new EdgeqlFailure('QueryArgumentError', 0x04_02_00_00, `unexpected named argument '${name}'`);
        }
      }
      return json({ data: evaluate(request.query, request.variables) });
    } catch (err) {
      if (err instanceof EdgeqlFailure) return gelErrorResponse(err.type, err.code, err.message);
      throw err;
    }
  };

  return {
    url,
    branch,
    fetch: fakeFetch,
    objects,
    requests,
    intercept: hook => {
      hooks.push(hook);
    },
  };
};

const makeSerializerRegistry = () => ({
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
    deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw) as Record<string, unknown>,
  },
});

export const gelContractCase: StorageContractCase = {
  name: 'GelStorageRepository',
  missingFolderBehavior: 'silent',
  async makeRepo() {
    const fake = createFakeGel();
    const ds = new GelDataSource({
      url: fake.url,
      branch: fake.branch,
      fetch: fake.fetch,
    });
    return new GelStorageRepository({
      dataSource: ds,
      serializerRegistry: makeSerializerRegistry() as never,
      defaultFileExtension: 'json',
    });
  },
};
