#!/usr/bin/env node
/**
 * Prebuild step: compiles the root `adapters.yaml` into the docs' Adapters section.
 *
 * `adapters.yaml` lists every backend Contentia ships an adapter for — a unique key, a display name, the
 * path to its SVG, and the folder of each repository it provides (storage / documents / assets).
 * Each of those folders carries a README.md, which is the page content: the docs never restate
 * what the adapter's own README says.
 *
 * Output is fully generated and gitignored — never hand-edit it:
 *   - docs/adapters/<key>.md               one page per adapter, built from its READMEs
 *   - docs/public/adapters/<key>.svg       the adapter's icon (and <key>-dark.svg for dark mode)
 *   - docs/.vitepress/adapters/list.md     the adapter list, included by docs/adapters/index.md
 *   - docs/.vitepress/adapters/logos.md    a row of linked logos, included by docs/index.md
 *   - docs/.vitepress/adapters/sidebar.json  sidebar entries, read by docs/.vitepress/config.ts
 *
 * Idempotent: generated files are wiped and rebuilt on every run.
 */
import { load } from 'js-yaml';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Repository types, in the order they are shown. */
export const REPOSITORY_TYPES = [
  { field: 'storage', title: 'Storage' },
  { field: 'documents', title: 'Documents' },
  { field: 'assets', title: 'Assets' },
];

/**
 * Adapter categories, in the order the Adapters page lists them. Every adapter in `adapters.yaml`
 * names one by `id`.
 */
export const CATEGORIES = [
  {
    id: 'files',
    title: 'Files and the browser',
    note: 'A directory on disk, a WebDAV share, or storage inside the browser itself.',
  },
  {
    id: 'object',
    title: 'Object and blob storage',
    note: 'Buckets and blob containers: content lives as objects, served from wherever the store runs.',
  },
  {
    id: 'sql',
    title: 'SQL databases',
    note: 'Drizzle reaches every SQL dialect it speaks; the others talk to a database over its HTTP API.',
  },
  {
    id: 'nosql',
    title: 'NoSQL and multi-model',
    note: 'Document, columnar and multi-model databases, each through its own query language.',
  },
  {
    id: 'kv-graph-search',
    title: 'Key-value, graph and search',
    note: 'Key-value stores, graph databases, search indexes and time series behind the same contract.',
  },
  {
    id: 'git',
    title: 'Git hosts',
    note: 'A repository as the content store: every save is a commit.',
  },
  {
    id: 'headless',
    title: 'Headless CMSes',
    note: 'Content that already lives in another CMS, read and written through one API.',
  },
  {
    id: 'collab',
    title: 'Collaboration tools and file hosts',
    note: 'Where teams already write: documents, drives and boards.',
  },
  {
    id: 'media',
    title: 'Media services',
    note: 'Image hosts with their own delivery URLs and transformations.',
  },
  {
    id: 'decentralized',
    title: 'Decentralized and directories',
    note: 'Content-addressed networks, the social web and directory servers.',
  },
  {
    id: 'remote',
    title: 'Another Contentia server',
    note: 'Repositories that forward to a Contentia JSON:API server elsewhere.',
  },
];

const SOURCE_URL = 'https://github.com/contentia-dev/contentia/blob/develop';
const KEY_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const LINK_RE = /(!?\[[^\]]*\]\()([^)\s]+)((?:\s+"[^"]*")?\))/g;

/**
 * Parse and validate `adapters.yaml`. Every path must exist, so a moved README or icon fails the
 * docs build instead of silently dropping an adapter.
 */
export function readAdapters(rootDir, file = join(rootDir, 'adapters.yaml')) {
  const adapters = load(readFileSync(file, 'utf8'));
  if (!Array.isArray(adapters)) throw new Error(`${file}: expected a list of adapters`);

  const seen = new Set();
  for (const adapter of adapters) {
    const where = `${file}: adapter "${adapter?.key}"`;
    if (typeof adapter?.key !== 'string' || !KEY_RE.test(adapter.key)) {
      throw new Error(`${where}: "key" must be kebab-case`);
    }
    if (seen.has(adapter.key)) throw new Error(`${where}: duplicate key`);
    seen.add(adapter.key);
    if (typeof adapter.name !== 'string' || !adapter.name) throw new Error(`${where}: "name" is required`);
    if (!CATEGORIES.some(c => c.id === adapter.category)) {
      throw new Error(`${where}: "category" must be one of ${CATEGORIES.map(c => c.id).join(', ')}`);
    }
    for (const field of ['icon', 'iconDark']) {
      if (field === 'iconDark' && adapter.iconDark === undefined) continue;
      if (typeof adapter[field] !== 'string' || !adapter[field].endsWith('.svg')) {
        throw new Error(`${where}: "${field}" must be a path to an .svg file`);
      }
      if (!existsSync(join(rootDir, adapter[field]))) {
        throw new Error(`${where}: ${field} ${adapter[field]} does not exist`);
      }
    }

    const provided = REPOSITORY_TYPES.filter(({ field }) => adapter[field] !== undefined);
    if (provided.length === 0) throw new Error(`${where}: provides no storage, documents or assets repository`);
    for (const { field } of provided) {
      const readme = join(rootDir, adapter[field], 'README.md');
      if (!existsSync(readme)) throw new Error(`${where}: ${field} folder ${adapter[field]} has no README.md`);
    }
  }
  return adapters;
}

/**
 * Turn a README into a page section: drop its H1 (the section heading replaces it), nest its
 * headings one level deeper, and rewrite relative links — into docs/ they become site links,
 * anything else points at the file on GitHub.
 */
export function readmeToSection(markdown, readmeDir) {
  let inFence = false;
  const lines = [];
  let droppedTitle = false;
  for (const line of markdown.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    if (!inFence && !droppedTitle && /^# /.test(line)) {
      droppedTitle = true;
      continue;
    }
    if (!inFence && /^#{2,5} /.test(line)) {
      lines.push(`#${line}`);
      continue;
    }
    lines.push(
      inFence ? line : line.replace(LINK_RE, (_, open, target, close) => open + rewriteLink(target, readmeDir) + close),
    );
  }
  return lines.join('\n').trim();
}

function rewriteLink(target, readmeDir) {
  if (target.startsWith('#') || target.startsWith('/') || /^[a-z][a-z0-9+.-]*:/i.test(target)) return target;
  const [path, hash] = target.split('#');
  const resolved = posix.normalize(posix.join(readmeDir, path));
  const anchor = hash ? `#${hash}` : '';
  if (resolved.startsWith('docs/') && resolved.endsWith('.md')) {
    return `/${resolved.slice('docs/'.length).replace(/(index)?\.md$/, '')}${anchor}`;
  }
  return `${SOURCE_URL}/${resolved}${anchor}`;
}

/**
 * The adapter's logo as markdown: the light and the dark SVG side by side, of which custom.css
 * shows the one matching the current theme.
 */
export function iconMarkdown(adapter, title = '') {
  const t = title ? ` "${title}"` : '';
  return `![${title}](/adapters/${adapter.key}.svg${t}){.adapter-icon .adapter-icon-light}`
    + `![${title}](/adapters/${adapter.key}-dark.svg${t}){.adapter-icon .adapter-icon-dark}`;
}

function adapterPage(rootDir, adapter) {
  const sections = REPOSITORY_TYPES.filter(({ field }) => adapter[field] !== undefined).map(({ field, title }) => {
    const readme = readFileSync(join(rootDir, adapter[field], 'README.md'), 'utf8');
    // `v-pre` keeps README text like `{{ … }}` from being compiled as Vue template syntax.
    return [
      `## ${title} {#${field}}`,
      `Source: [\`${adapter[field]}\`](${SOURCE_URL}/${adapter[field]})`,
      '<div v-pre>',
      readmeToSection(readme, adapter[field]),
      '</div>',
    ].join('\n\n');
  });

  return [
    '---',
    `title: ${JSON.stringify(adapter.name)}`,
    '---',
    '',
    '<!-- Generated from adapters.yaml and the adapter READMEs by docs/scripts/generate-adapter-docs.mjs. Do not edit. -->',
    '',
    `# ${iconMarkdown(adapter)} ${adapter.name}`,
    '',
    sections.join('\n\n'),
    '',
  ].join('\n');
}

/** The adapters grouped by category, in {@link CATEGORIES} order; empty categories are left out. */
export function adaptersByCategory(adapters) {
  return CATEGORIES
    .map(category => ({ category, adapters: adapters.filter(a => a.category === category.id) }))
    .filter(group => group.adapters.length > 0);
}

/** One table per category, each under a heading with the category's note. */
export function adapterList(adapters) {
  const header = `|  | Adapter | ${REPOSITORY_TYPES.map(t => t.title).join(' | ')} |`;
  const divider = `| - | - | ${REPOSITORY_TYPES.map(() => ':-:').join(' | ')} |`;
  const sections = adaptersByCategory(adapters).map(({ category, adapters: members }) => {
    const rows = members.map(adapter => {
      const cells = REPOSITORY_TYPES.map(({ field, title }) =>
        adapter[field] === undefined ? '' : `[${title}](./${adapter.key}#${field})`
      );
      return `| ${iconMarkdown(adapter)} | [${adapter.name}](./${adapter.key}) | ${cells.join(' | ')} |`;
    });
    return [`### ${category.title} {#${category.id}}`, '', category.note, '', header, divider, ...rows].join('\n');
  });
  return sections.join('\n\n') + '\n';
}

/** A row of linked adapter logos, for pages that point at the Adapters section. */
export function adapterLogos(adapters) {
  const logos = adapters.map(a => `[${iconMarkdown(a, a.name)}](/adapters/${a.key})`);
  return `${logos.join(' ')}\n{.adapter-logos}\n`;
}

export function generateAdapterDocs({ rootDir, docsRoot }) {
  const adapters = readAdapters(rootDir);
  const pagesDir = join(docsRoot, 'adapters');
  const iconsDir = join(docsRoot, 'public', 'adapters');
  const generatedDir = join(docsRoot, '.vitepress', 'adapters');

  // Wipe the previous run. Pages are only the files this script owns; index.md is hand-written.
  for (const name of existsSync(pagesDir) ? readdirSync(pagesDir).filter(n => n.endsWith('.md')) : []) {
    if (readFileSync(join(pagesDir, name), 'utf8').includes('generate-adapter-docs.mjs. Do not edit.')) {
      rmSync(join(pagesDir, name));
    }
  }
  rmSync(iconsDir, { recursive: true, force: true });
  rmSync(generatedDir, { recursive: true, force: true });
  mkdirSync(iconsDir, { recursive: true });
  mkdirSync(generatedDir, { recursive: true });

  for (const adapter of adapters) {
    const page = join(pagesDir, `${adapter.key}.md`);
    if (existsSync(page)) {
      throw new Error(`docs/adapters/${adapter.key}.md is hand-written; it collides with adapter "${adapter.key}"`);
    }
    writeFileSync(page, adapterPage(rootDir, adapter));
    copyFileSync(join(rootDir, adapter.icon), join(iconsDir, `${adapter.key}.svg`));
    copyFileSync(join(rootDir, adapter.iconDark ?? adapter.icon), join(iconsDir, `${adapter.key}-dark.svg`));
  }
  writeFileSync(join(generatedDir, 'list.md'), adapterList(adapters));
  writeFileSync(join(generatedDir, 'logos.md'), adapterLogos(adapters));
  writeFileSync(
    join(generatedDir, 'sidebar.json'),
    JSON.stringify(
      adaptersByCategory(adapters).map(({ category, adapters: members }) => ({
        text: category.title,
        items: members.map(a => ({ key: a.key, text: a.name, link: `/adapters/${a.key}` })),
      })),
      null,
      2,
    ) + '\n',
  );
  return { adapterCount: adapters.length };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const docsRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  try {
    const { adapterCount } = generateAdapterDocs({ rootDir: resolve(docsRoot, '..'), docsRoot });
    console.log(`[generate-adapter-docs] generated ${adapterCount} adapter page(s)`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
