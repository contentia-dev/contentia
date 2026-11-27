import type { StorageObjectContent } from 'contentia/storage';
import type { StorageContractCase } from 'contentia/storage/testing';

import { type CypherResult, type CypherStatement, Neo4jDataSource } from '../neo4j-datasource.js';
import { Neo4jStorageRepository } from '../neo4j-storage-repository.js';

// ---------------------------------------------------------------------------
// In-memory Neo4j. Implements `POST /db/{db}/tx/commit` for the Cypher the
// repository emits, matched by shape after collapsing whitespace. Unknown
// Cypher is an error, so a new statement must be modelled here first.
//
// Each request body is one transaction: if any statement fails, the graph is
// restored to what it was before the request, as the real endpoint does.
// A duplicate file path fails with `ConstraintValidationFailed`, which is what
// the uniqueness constraints in the README produce. Nodes may carry labels
// this repository doesn't own (`Other`), to check that its queries filter by
// label.
// ---------------------------------------------------------------------------

export const API = 'http://neo4j.test:7474';
export const DATABASE = 'neo4j';
export const USER = 'neo4j';
export const PASS = 'password';

const expectedAuth = `Basic ${btoa(`${USER}:${PASS}`)}`;

export type MockNodeLabel = 'ContentiaFile' | 'ContentiaFolder' | 'Other';

export interface MockNode {
  labels: Set<MockNodeLabel>;
  props: {
    path: string,
    parent: string,
    name: string,
    extension?: string,
    content?: string,
    revision?: number,
    createdAt?: string,
    updatedAt?: string,
  };
}

export interface MockEdge {
  from: string; // child node path
  to: string; // parent node path
  type: 'CHILD_OF';
}

const norm = (s: string): string => s.replace(/\s+/g, ' ').trim();
export const nodeKey = (label: MockNodeLabel, path: string): string => `${label}:${path}`;

class CypherError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
  }
}

export const createMockNeo4j = () => {
  const nodes = new Map<string, MockNode>(); // keyed by `<label>:<path>`
  const edges: MockEdge[] = [];
  const batches: CypherStatement[][] = [];

  const isAtom = (n: MockNode): boolean => n.labels.has('ContentiaFile') || n.labels.has('ContentiaFolder');
  const hasOutgoingChildOf = (path: string): boolean => edges.some(e => e.from === path && e.type === 'CHILD_OF');
  const removeEdgesOf = (path: string): void => {
    for (let i = edges.length - 1; i >= 0; i -= 1) {
      if (edges[i]!.from === path || edges[i]!.to === path) edges.splice(i, 1);
    }
  };
  const mergeFolder = (path: string, parent: string, name: string, now: string): void => {
    const key = nodeKey('ContentiaFolder', path);
    if (!nodes.has(key)) {
      nodes.set(key, {
        labels: new Set(['ContentiaFolder']),
        props: { path, parent, name, createdAt: now, updatedAt: now },
      });
    }
  };
  const rows = (found: MockNode[]) => found.map(n => ({ row: [{ ...n.props }] }));

  const evalStatement = (statement: CypherStatement): CypherResult => {
    const s = norm(statement.statement);
    const p = statement.parameters ?? {};
    const str = (name: string): string => String(p[name]);

    if (
      /^CREATE \(f:ContentiaFile \{path: \$path, parent: \$parent, name: \$name, extension: \$extension, content: \$content, revision: 1, createdAt: \$now, updatedAt: \$now\}\) RETURN f$/
        .test(s)
    ) {
      const key = nodeKey('ContentiaFile', str('path'));
      if (nodes.has(key)) {
        throw new CypherError(
          `Node already exists with path ${str('path')}`,
          'Neo.ClientError.Schema.ConstraintValidationFailed',
        );
      }
      const node: MockNode = {
        labels: new Set(['ContentiaFile']),
        props: {
          path: str('path'),
          parent: str('parent'),
          name: str('name'),
          extension: str('extension'),
          content: str('content'),
          revision: 1,
          createdAt: str('now'),
          updatedAt: str('now'),
        },
      };
      nodes.set(key, node);
      return { columns: ['f'], data: rows([node]) };
    }

    // MATCH (f:<File|Folder> {path}) MERGE (p:ContentiaFolder {path: $parent}) ON CREATE SET … MERGE (f)-[:CHILD_OF]->(p)
    const link = s.match(
      /^MATCH \(f:(ContentiaFile|ContentiaFolder) \{path: \$path\}\) MERGE \(p:ContentiaFolder \{path: \$parent\}\) ON CREATE SET p\.name = \$parentName, p\.parent = \$parentParent, p\.createdAt = \$now, p\.updatedAt = \$now MERGE \(f\)-\[:CHILD_OF\]->\(p\)$/,
    );
    if (link) {
      if (!nodes.has(nodeKey(link[1] as MockNodeLabel, str('path')))) return { columns: [], data: [] };
      mergeFolder(str('parent'), str('parentParent'), str('parentName'), str('now'));
      if (!edges.some(e => e.from === str('path') && e.to === str('parent'))) {
        edges.push({ from: str('path'), to: str('parent'), type: 'CHILD_OF' });
      }
      return { columns: [], data: [] };
    }

    if (
      /^MERGE \(f:ContentiaFolder \{path: \$path\}\) ON CREATE SET f\.name = \$name, f\.parent = \$parent, f\.createdAt = \$now, f\.updatedAt = \$now$/
        .test(s)
    ) {
      mergeFolder(str('path'), str('parent'), str('name'), str('now'));
      return { columns: [], data: [] };
    }

    if (/^MATCH \(f:ContentiaFile \{parent: \$parent, name: \$name\}\) RETURN f LIMIT 1$/.test(s)) {
      const found = [...nodes.values()].find(
        n => n.labels.has('ContentiaFile') && n.props.parent === str('parent') && n.props.name === str('name'),
      );
      return { columns: ['f'], data: rows(found ? [found] : []) };
    }

    if (/^MATCH \(f:ContentiaFolder \{path: \$path\}\) RETURN f LIMIT 1$/.test(s)) {
      const found = nodes.get(nodeKey('ContentiaFolder', str('path')));
      return { columns: ['f'], data: rows(found ? [found] : []) };
    }

    if (
      /^MATCH \(f:ContentiaFile \{path: \$path\}\) WHERE \$expected IS NULL OR f\.revision = \$expected SET f\.content = \$content, f\.updatedAt = \$now, f\.revision = coalesce\(f\.revision, 0\) \+ 1 RETURN f$/
        .test(s)
    ) {
      const node = nodes.get(nodeKey('ContentiaFile', str('path')));
      const expected = p['expected'];
      if (!node || (expected !== null && expected !== undefined && node.props.revision !== expected)) {
        return { columns: ['f'], data: [] };
      }
      node.props.content = str('content');
      node.props.updatedAt = str('now');
      node.props.revision = (node.props.revision ?? 0) + 1;
      return { columns: ['f'], data: rows([node]) };
    }

    const del = s.match(/^MATCH \(f:(ContentiaFile|ContentiaFolder) \{path: \$path\}\) DETACH DELETE f$/);
    if (del) {
      nodes.delete(nodeKey(del[1] as MockNodeLabel, str('path')));
      removeEdgesOf(str('path'));
      return { columns: [], data: [] };
    }

    if (/^MATCH \(p:ContentiaFolder \{path: \$parent\}\)<-\[:CHILD_OF\]-\(c\) RETURN c$/.test(s)) {
      const children = edges
        .filter(e => e.to === str('parent'))
        .map(e => nodes.get(nodeKey('ContentiaFile', e.from)) ?? nodes.get(nodeKey('ContentiaFolder', e.from)))
        .filter((n): n is MockNode => n !== undefined);
      return { columns: ['c'], data: rows(children) };
    }

    // Root listing (and the root-exists probe with LIMIT 1).
    const root = s.match(
      /^MATCH \(([a-z])\) WHERE \(\1:ContentiaFile OR \1:ContentiaFolder\) AND NOT \(\1\)-\[:CHILD_OF\]->\(\) RETURN \1( LIMIT 1)?$/,
    );
    if (root) {
      const matches = [...nodes.values()].filter(n => isAtom(n) && !hasOutgoingChildOf(n.props.path));
      return { columns: [root[1]!], data: rows(root[2] ? matches.slice(0, 1) : matches) };
    }

    if (
      /^MATCH \(c\) WHERE \(c:ContentiaFile OR c:ContentiaFolder\) AND c\.parent = \$parent RETURN c LIMIT 1$/.test(s)
    ) {
      const found = [...nodes.values()].find(n => isAtom(n) && n.props.parent === str('parent'));
      return { columns: ['c'], data: rows(found ? [found] : []) };
    }

    // Unfiltered by label: every node with a matching `parent` property.
    if (/^MATCH \(c\) WHERE c\.parent = \$parent RETURN c LIMIT 1$/.test(s)) {
      const found = [...nodes.values()].find(n => n.props.parent === str('parent'));
      return { columns: ['c'], data: rows(found ? [found] : []) };
    }

    throw new CypherError(`mock: unrecognised Cypher: ${s.slice(0, 200)}`, 'Neo.ClientError.Statement.SyntaxError');
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : (input as URL).toString();
    if (!url.startsWith(API)) return new Response('not found', { status: 404 });
    if (!url.endsWith(`/db/${DATABASE}/tx/commit`) || (init?.method ?? 'GET').toUpperCase() !== 'POST') {
      return new Response('not found', { status: 404 });
    }
    const auth = (init?.headers as Record<string, string> | undefined)?.['Authorization'];
    if (auth !== expectedAuth) return new Response('Unauthorized', { status: 401 });

    const body = JSON.parse(init?.body as string) as { statements: CypherStatement[] };
    batches.push(body.statements);
    const snapshot = {
      nodes: new Map([...nodes].map(([k, n]) => [k, { labels: new Set(n.labels), props: { ...n.props } }])),
      edges: edges.map(e => ({ ...e })),
    };
    const results: CypherResult[] = [];
    const errors: Array<{ code: string, message: string }> = [];
    try {
      for (const stmt of body.statements) results.push(evalStatement(stmt));
    } catch (err) {
      // The transaction rolls back as a whole.
      nodes.clear();
      for (const [k, n] of snapshot.nodes) nodes.set(k, n);
      edges.splice(0, edges.length, ...snapshot.edges);
      const e = err as Error & { code?: string };
      errors.push({ code: e.code ?? 'Neo.DatabaseError.General.UnknownError', message: e.message });
      results.length = 0;
    }
    return Response.json({ results, errors });
  };

  return { nodes, edges, batches, fetch: fetchImpl };
};

const makeSerializerRegistry = () => ({
  json: {
    format: { mediaType: 'application/json' } as never,
    serializeDocumentFileContents: async (content: unknown) => JSON.stringify(content),
    deserializeDocumentFileContents: async (raw: string) => JSON.parse(raw) as StorageObjectContent,
  },
});

export const neo4jContractCase: StorageContractCase = {
  name: 'Neo4jStorageRepository',
  missingFolderBehavior: 'silent',
  async makeRepo() {
    const backend = createMockNeo4j();
    const ds = new Neo4jDataSource({
      url: API,
      database: DATABASE,
      auth: { basic: { username: USER, password: PASS } },
      fetch: backend.fetch,
    });
    return new Neo4jStorageRepository({
      dataSource: ds,
      serializerRegistry: makeSerializerRegistry(),
      defaultFileExtension: 'json',
    });
  },
};
