import type { StorageObjectContent } from 'contentia/storage';
import type { StorageContractCase } from 'contentia/storage/testing';

import { InfluxDbDataSource } from '../influxdb-datasource.js';
import { InfluxDbStorageRepository } from '../influxdb-storage-repository.js';
import { parseLineProtocolPoint, serializeAnnotatedCsv } from '../wire-format.js';

// ---------------------------------------------------------------------------
// In-memory InfluxDB v2 HTTP API. Three endpoints:
//
//   POST /api/v2/write   (line protocol)
//   POST /api/v2/query   (Flux)
//   POST /api/v2/delete  (JSON predicate)
//
// It holds to the rules the repository has to respect on the real service:
//
//  - A line that doesn't parse, an empty tag value (`tag=`) or a point with
//    no field fails the whole write with 400. A newline ends a point, so a
//    raw newline inside a value breaks the line.
//  - A point with the same measurement, tag set and timestamp as an earlier
//    one merges into it: the field sets union, the newer value wins.
//  - Flux string literals interpolate `${…}`; an unescaped `${` is a compile
//    error (400). A filter only matches rows whose columns exist.
//  - `|> last()` keeps the latest point per series and field;
//    `|> pivot(rowKey: ["_time", …], …)` turns fields into columns. A row key
//    column that a series doesn't have fails the query.
//  - The CSV response has one header block per table schema, separated by an
//    empty line, and `_time` is RFC3339 with nanoseconds.
// ---------------------------------------------------------------------------

export const INFLUX_TEST_URL = 'https://influx.test:8086';
export const INFLUX_TEST_ORG = 'cms-org';
export const INFLUX_TEST_BUCKET = 'cms';
export const INFLUX_TEST_TOKEN = 'influx_test_token';

export interface MockInfluxPoint {
  measurement: string;
  tags: Record<string, string>;
  fields: Record<string, string | number | boolean>;
  timeNs: bigint;
}

export interface MockInflux {
  readonly fetch: typeof fetch;
  /** Every stored point, in write order. */
  readonly points: MockInfluxPoint[];
  /** The latest point per series, with its fields merged as `last()` would read them. */
  readonly latest: () => MockInfluxPoint[];
  readonly calls: { write: number, query: number, delete: number };
  /** The Flux source of the most recent query. */
  readonly lastFlux: () => string | null;
}

const seriesKey = (p: { measurement: string, tags: Record<string, string> }): string =>
  JSON.stringify([p.measurement, Object.entries(p.tags).sort(([a], [b]) => (a < b ? -1 : 1))]);

/** RFC3339 with up to nine fractional digits and trailing zeros trimmed, like Flux's CSV encoder. */
export const formatRfc3339Nano = (ns: bigint): string => {
  const seconds = ns / 1_000_000_000n;
  const fraction = (ns % 1_000_000_000n).toString().padStart(9, '0').replace(/0+$/, '');
  const base = new Date(Number(seconds) * 1000).toISOString().slice(0, 19);
  return fraction === '' ? `${base}Z` : `${base}.${fraction}Z`;
};

// ---- Flux filter expressions ----------------------------------------------

type FluxRow = Record<string, string | number | boolean | undefined>;
type FluxPredicate = (row: FluxRow) => boolean;

class FluxCompileError extends Error {}

type Token = { kind: 'column', name: string } | { kind: 'string', value: string } | { kind: 'op', value: string };

const tokenize = (src: string): Token[] => {
  const tokens: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    if (/\s/.test(ch)) {
      i += 1;
    } else if (ch === '(' || ch === ')') {
      tokens.push({ kind: 'op', value: ch });
      i += 1;
    } else if (src.startsWith('==', i)) {
      tokens.push({ kind: 'op', value: '==' });
      i += 2;
    } else if (ch === '"') {
      let value = '';
      i += 1;
      while (i < src.length && src[i] !== '"') {
        if (src[i] === '\\') {
          const next = src[i + 1];
          if (next === 'n') value += '\n';
          else if (next === 'r') value += '\r';
          else if (next === 't') value += '\t';
          else if (next === '"' || next === '\\') value += next;
          else if (next === '$' && src[i + 2] === '{') {
            value += '${';
            i += 1;
          } else throw new FluxCompileError(`invalid escape sequence \\${next ?? ''}`);
          i += 2;
        } else if (src[i] === '$' && src[i + 1] === '{') {
          throw new FluxCompileError('string interpolation of an undefined identifier');
        } else {
          value += src[i];
          i += 1;
        }
      }
      if (i >= src.length) throw new FluxCompileError('unterminated string literal');
      i += 1;
      tokens.push({ kind: 'string', value });
    } else {
      const word = /^r\.([A-Za-z_][A-Za-z0-9_]*)|^(and|or)\b/.exec(src.slice(i));
      if (!word) throw new FluxCompileError(`unexpected token at: ${src.slice(i, i + 20)}`);
      tokens.push(word[1] !== undefined ? { kind: 'column', name: word[1] } : { kind: 'op', value: word[2]! });
      i += word[0].length;
    }
  }
  return tokens;
};

const parseFilter = (src: string): FluxPredicate => {
  const tokens = tokenize(src);
  let pos = 0;
  const peekOp = (value: string) => tokens[pos]?.kind === 'op' && (tokens[pos] as { value: string }).value === value;

  const primary = (): FluxPredicate => {
    if (peekOp('(')) {
      pos += 1;
      const inner = or();
      if (!peekOp(')')) throw new FluxCompileError('expected )');
      pos += 1;
      return inner;
    }
    const column = tokens[pos++];
    if (column?.kind !== 'column') throw new FluxCompileError('expected r.<column>');
    if (!peekOp('==')) throw new FluxCompileError('expected ==');
    pos += 1;
    const literal = tokens[pos++];
    if (literal?.kind !== 'string') throw new FluxCompileError('expected a string literal');
    return row => row[column.name] !== undefined && row[column.name] === literal.value;
  };
  const and = (): FluxPredicate => {
    const parts = [primary()];
    while (peekOp('and')) {
      pos += 1;
      parts.push(primary());
    }
    return row => parts.every(p => p(row));
  };
  const or = (): FluxPredicate => {
    const parts = [and()];
    while (peekOp('or')) {
      pos += 1;
      parts.push(and());
    }
    return row => parts.some(p => p(row));
  };

  const predicate = or();
  if (pos !== tokens.length) throw new FluxCompileError('unexpected trailing tokens');
  return predicate;
};

// ---- Delete predicates ----------------------------------------------------

const parseDeletePredicate = (src: string): Array<[string, string]> =>
  src.split(/\s+AND\s+/i).map(clause => {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*"((?:\\.|[^"\\])*)"\s*$/.exec(clause);
    if (!m) throw new Error(`invalid delete predicate clause: ${clause}`);
    return [m[1]!, m[2]!.replace(/\\(.)/g, '$1')];
  });

// ---------------------------------------------------------------------------

const error = (status: number, code: string, message: string): Response =>
  new Response(JSON.stringify({ code, message }), { status, headers: { 'content-type': 'application/json' } });

export const createMockInflux = (): MockInflux => {
  const points: MockInfluxPoint[] = [];
  const calls = { write: 0, query: 0, delete: 0 };
  let lastFlux: string | null = null;

  const writePoint = (point: MockInfluxPoint): void => {
    const key = seriesKey(point);
    const duplicate = points.find(p => p.timeNs === point.timeNs && seriesKey(p) === key);
    if (duplicate) Object.assign(duplicate.fields, point.fields);
    else points.push(point);
  };

  /** One row per point and field, as `from |> range` yields them. */
  const fieldRows = (): Array<{ point: MockInfluxPoint, row: FluxRow }> =>
    points.flatMap(point =>
      Object.entries(point.fields).map(([field, value]) => ({
        point,
        row: { _measurement: point.measurement, ...point.tags, _field: field, _value: value },
      }))
    );

  const latest = (): MockInfluxPoint[] => {
    const bySeries = new Map<string, MockInfluxPoint>();
    for (const p of [...points].sort((a, b) => (a.timeNs < b.timeNs ? -1 : a.timeNs > b.timeNs ? 1 : 0))) {
      const key = seriesKey(p);
      const merged = bySeries.get(key);
      bySeries.set(key, {
        measurement: p.measurement,
        tags: p.tags,
        fields: { ...merged?.fields, ...p.fields },
        timeNs: p.timeNs,
      });
    }
    return [...bySeries.values()];
  };

  const runQuery = (flux: string): Response => {
    const bucket = /from\(bucket:\s*"((?:\\.|[^"\\])*)"\)/.exec(flux);
    if (!bucket) return error(400, 'invalid', 'compilation failed: expected from(bucket: ...)');
    if (bucket[1] !== INFLUX_TEST_BUCKET) return error(404, 'not found', `bucket "${bucket[1]}" not found`);
    if (!/\|>\s*range\(start:\s*0\)/.test(flux)) return error(400, 'invalid', 'query needs a range');
    const filterMatch = /\|>\s*filter\(fn:\s*\(r\)\s*=>\s*([\s\S]*?)\)\s*(?=\|>|$)/.exec(flux);
    let predicate: FluxPredicate = () => true;
    try {
      if (filterMatch) predicate = parseFilter(filterMatch[1]!);
    } catch (cause) {
      return error(400, 'invalid', `compilation failed: ${(cause as Error).message}`);
    }
    const pivot = /\|>\s*pivot\(rowKey:\s*\[([^\]]*)\],\s*columnKey:\s*\["_field"\],\s*valueColumn:\s*"_value"\)/
      .exec(flux);
    if (!pivot) return error(400, 'invalid', 'the mock only answers pivoted queries');
    const rowKey = [...pivot[1]!.matchAll(/"([^"]*)"/g)].map(m => m[1]!);
    if (!rowKey.includes('_time')) return error(400, 'invalid', 'the mock needs _time in the pivot rowKey');
    const useLast = /\|>\s*last\(\)/.test(flux);

    // Filter per (point, field) row, then keep the latest per series+field.
    const kept = new Map<string, { point: MockInfluxPoint, field: string, value: string | number | boolean }>();
    const all: Array<{ point: MockInfluxPoint, field: string, value: string | number | boolean }> = [];
    for (const { point, row } of fieldRows()) {
      if (!predicate(row)) continue;
      const entry = { point, field: row['_field'] as string, value: row['_value'] as string | number | boolean };
      if (!useLast) {
        all.push(entry);
        continue;
      }
      const key = `${seriesKey(point)}|${entry.field}`;
      const current = kept.get(key);
      if (!current || point.timeNs >= current.point.timeNs) kept.set(key, entry);
    }
    const entries = useLast ? [...kept.values()] : all;

    // Pivot: one row per series and _time, a column per field.
    const pivoted = new Map<string, Record<string, string>>();
    for (const { point, field, value } of entries) {
      const missing = rowKey.find(column => column !== '_time' && point.tags[column] === undefined);
      if (missing) return error(400, 'invalid', `runtime error: pivot: missing row key column "${missing}"`);
      const key = `${seriesKey(point)}|${point.timeNs}`;
      const row = pivoted.get(key) ?? {
        _start: '1970-01-01T00:00:00Z',
        _stop: new Date().toISOString(),
        _time: formatRfc3339Nano(point.timeNs),
        _measurement: point.measurement,
        ...point.tags,
      };
      row[field] = String(value);
      pivoted.set(key, row);
    }

    // One CSV table per column set, separated by an empty line.
    const tables = new Map<string, Array<Record<string, string>>>();
    for (const row of pivoted.values()) {
      const columns = Object.keys(row).join(',');
      tables.set(columns, [...(tables.get(columns) ?? []), row]);
    }
    const body = [...tables.entries()]
      .map(([columns, rows]) =>
        serializeAnnotatedCsv(
          columns.split(',').map(name => ({ name, datatype: name.startsWith('_') ? 'dateTime:RFC3339' : 'string' })),
          rows,
        )
      )
      .join('\r\n');
    return new Response(body, { status: 200, headers: { 'content-type': 'text/csv; charset=utf-8' } });
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : (input as URL).toString();
    if (!url.startsWith(INFLUX_TEST_URL)) return new Response('not found', { status: 404 });
    if ((init?.method ?? 'GET').toUpperCase() !== 'POST') return new Response('method not allowed', { status: 405 });
    const u = new URL(url);
    const auth = (init?.headers as Record<string, string> | undefined)?.['Authorization'];
    if (auth !== `Token ${INFLUX_TEST_TOKEN}`) return error(401, 'unauthorized', 'unauthorized access');
    if (u.searchParams.get('org') !== INFLUX_TEST_ORG) return error(404, 'not found', 'organization not found');
    const body = (init?.body as string) ?? '';

    if (u.pathname === '/api/v2/write') {
      calls.write += 1;
      if (u.searchParams.get('bucket') !== INFLUX_TEST_BUCKET) return error(404, 'not found', 'bucket not found');
      const parsed: MockInfluxPoint[] = [];
      for (const line of body.split('\n')) {
        if (line.length === 0) continue;
        let point: ReturnType<typeof parseLineProtocolPoint>;
        try {
          point = parseLineProtocolPoint(line);
        } catch (cause) {
          return error(400, 'invalid', `unable to parse '${line}': ${(cause as Error).message}`);
        }
        const emptyTag = Object.entries(point.tags).find(([, v]) => v === '');
        if (emptyTag) return error(400, 'invalid', `unable to parse '${line}': missing tag value`);
        if (Object.keys(point.fields).length === 0) return error(400, 'invalid', `unable to parse '${line}'`);
        parsed.push({ ...point, timeNs: BigInt(point.timestampNs) });
      }
      for (const point of parsed) writePoint(point);
      return new Response(null, { status: 204 });
    }

    if (u.pathname === '/api/v2/query') {
      calls.query += 1;
      lastFlux = body;
      return runQuery(body);
    }

    if (u.pathname === '/api/v2/delete') {
      calls.delete += 1;
      if (u.searchParams.get('bucket') !== INFLUX_TEST_BUCKET) return error(404, 'not found', 'bucket not found');
      let clauses: Array<[string, string]>;
      try {
        clauses = parseDeletePredicate((JSON.parse(body) as { predicate: string }).predicate);
      } catch (cause) {
        return error(400, 'invalid', (cause as Error).message);
      }
      const matches = (p: MockInfluxPoint) =>
        clauses.every(([k, v]) => (k === '_measurement' ? p.measurement : p.tags[k]) === v);
      for (let i = points.length - 1; i >= 0; i -= 1) {
        if (matches(points[i]!)) points.splice(i, 1);
      }
      return new Response(null, { status: 204 });
    }

    return new Response('not found', { status: 404 });
  };

  return { fetch: fetchImpl, points, latest, calls, lastFlux: () => lastFlux };
};

const makeSerializerRegistry = () => ({
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
    deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw) as StorageObjectContent,
  },
});

export const influxDbContractCase: StorageContractCase = {
  name: 'InfluxDbStorageRepository',
  missingFolderBehavior: 'silent',
  async makeRepo() {
    const mock = createMockInflux();
    const ds = new InfluxDbDataSource({
      url: INFLUX_TEST_URL,
      org: INFLUX_TEST_ORG,
      bucket: INFLUX_TEST_BUCKET,
      auth: { token: INFLUX_TEST_TOKEN },
      fetch: mock.fetch,
    });
    return new InfluxDbStorageRepository({
      dataSource: ds,
      serializerRegistry: makeSerializerRegistry(),
      defaultFileExtension: 'json',
    });
  },
};
