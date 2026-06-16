import { Emoji } from './emoji';

// Discord's hard per-message limit is 2000 characters; fill up to just under it
// so messages are never split earlier than necessary.
const MESSAGE_LIMIT = 1995;
// Safety ceiling so a pathologically large result cannot flood a channel. Set
// high enough that real MDN results (even big compat keys) render in full.
const MAX_MESSAGES = 20;

export interface FormattedResult {
  /** Message bodies; send the first as the reply, the rest as follow-ups. */
  messages: string[];
  suppressEmbeds: boolean;
}

export interface FormatOptions {
  /** The command/option that fetches a doc, used to turn search paths into a usable command. */
  docCommand?: { name: string; option: string };
}

interface ContentPart {
  type?: string;
  text?: string;
}

const BROWSER_NAMES: Record<string, string> = {
  chrome: 'Chrome',
  chrome_android: 'Chrome Android',
  edge: 'Edge',
  firefox: 'Firefox',
  firefox_android: 'Firefox Android',
  safari: 'Safari',
  safari_ios: 'Safari iOS',
  opera: 'Opera',
  opera_android: 'Opera Android',
  ie: 'IE',
  samsunginternet_android: 'Samsung Internet',
  webview_android: 'WebView Android',
  webview_ios: 'WebView iOS',
  oculus: 'Oculus',
  deno: 'Deno',
  nodejs: 'Node.js',
};

const KNOWN_COMPAT_KEYS = new Set([
  'mdn_url',
  'spec_url',
  'status',
  'support',
  'description',
  'tags',
  'source_file',
]);

const KNOWN_STATEMENT_KEYS = new Set([
  'version_added',
  'version_removed',
  'version_last',
  'notes',
  'release_date',
  'partial_implementation',
  'flags',
  'prefix',
  'alternative_name',
  'impl_url',
]);

/** Parse text as a JSON object/array, or return undefined if it is not JSON. */
function parseJson(text: string): unknown {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isPrimitive(value: unknown): boolean {
  return value === null || ['string', 'number', 'boolean'].includes(typeof value);
}

function primitiveToString(value: unknown): string {
  return value === null ? 'null' : String(value);
}

/** Wrap a value in an array (empty for null/undefined) for uniform iteration. */
function asArray(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

/** Convert `<code>` tags to backticks; other markup is left intact so nothing is lost. */
function htmlInline(text: string): string {
  return text.replace(/<\/?code>/g, '`');
}

/** Render one full BCD support statement, including every documented field. */
function renderStatement(stmt: Record<string, unknown>): string {
  const added = stmt.version_added;
  let version: string;
  if (added === false) version = 'no';
  else if (added === true) version = 'yes';
  else if (typeof added === 'string') version = added;
  else version = '?';

  if (typeof stmt.version_removed === 'string') version += ` (removed in ${stmt.version_removed})`;
  else if (stmt.version_removed === true) version += ' (removed)';

  const extras: string[] = [];
  if (typeof stmt.release_date === 'string') extras.push(stmt.release_date);
  if (typeof stmt.version_last === 'string') extras.push(`last: ${stmt.version_last}`);
  if (stmt.partial_implementation === true) extras.push('partial');
  if (typeof stmt.prefix === 'string') extras.push(`prefix: ${stmt.prefix}`);
  if (typeof stmt.alternative_name === 'string') extras.push(`alt name: ${stmt.alternative_name}`);

  for (const flag of asArray(stmt.flags)) {
    if (flag && typeof flag === 'object') {
      const f = flag as Record<string, unknown>;
      extras.push(`flag: ${[f.type, f.name, f.value_to_set].filter((v) => v != null).join(' ')}`);
    }
  }
  for (const note of asArray(stmt.notes)) extras.push(htmlInline(String(note)));
  for (const url of asArray(stmt.impl_url)) extras.push(String(url));

  // Anything BCD adds in future is surfaced rather than dropped.
  for (const [key, value] of Object.entries(stmt)) {
    if (!KNOWN_STATEMENT_KEYS.has(key)) extras.push(`${key}: ${JSON.stringify(value)}`);
  }

  return extras.length > 0 ? `${version} (${extras.join('; ')})` : version;
}

/** Render every support statement for a single browser (BCD allows several). */
function renderBrowserDetail(entry: unknown): string {
  const statements = asArray(entry).filter((s) => s && typeof s === 'object');
  if (statements.length === 0) return '?';
  return statements.map((s) => renderStatement(s as Record<string, unknown>)).join(' / ');
}

function renderFeature(label: string, compat: Record<string, unknown>): string {
  const lines: string[] = [];

  const status = (compat.status ?? {}) as Record<string, unknown>;
  const tags: string[] = [];
  if (status.deprecated) tags.push('deprecated');
  if (status.experimental) tags.push('experimental');
  if (status.standard_track) tags.push('standard');
  lines.push(`### ${label}${tags.length ? ` (${tags.join(', ')})` : ''}`);

  if (typeof compat.description === 'string') lines.push(htmlInline(compat.description));
  if (typeof compat.mdn_url === 'string') {
    lines.push(`<https://developer.mozilla.org${compat.mdn_url}>`);
  }
  for (const url of asArray(compat.spec_url)) lines.push(`Spec: <${String(url)}>`);

  const support = (compat.support ?? {}) as Record<string, unknown>;
  for (const browser of Object.keys(support).sort()) {
    lines.push(
      `- **${BROWSER_NAMES[browser] ?? browser}** ${renderBrowserDetail(support[browser])}`,
    );
  }

  if (Array.isArray(compat.tags) && compat.tags.length > 0) {
    lines.push(`Tags: ${compat.tags.map(String).join(', ')}`);
  }
  if (typeof compat.source_file === 'string') lines.push(`Source: ${compat.source_file}`);

  // Surface any other __compat fields so nothing is hidden.
  for (const [key, value] of Object.entries(compat)) {
    if (!KNOWN_COMPAT_KEYS.has(key)) {
      lines.push(`**${key}:**`);
      lines.push(...renderJsonLines(value, 1));
    }
  }

  return lines.join('\n');
}

/** Derive a label for the root feature from its MDN URL's last path segment. */
function featureLabel(compat: Record<string, unknown>): string {
  if (typeof compat.mdn_url === 'string') {
    const segment = compat.mdn_url.split('/').filter(Boolean).pop();
    if (segment) return segment;
  }
  return 'feature';
}

/** Walk a (possibly nested) BCD tree, rendering every node that has `__compat`. */
function walkBcd(node: unknown, path: string[], out: string[]): void {
  if (!node || typeof node !== 'object') return;
  const record = node as Record<string, unknown>;

  if (record.__compat && typeof record.__compat === 'object') {
    const compat = record.__compat as Record<string, unknown>;
    const label = path.join(' > ') || featureLabel(compat);
    out.push(renderFeature(label, compat));
  }
  for (const [key, value] of Object.entries(record)) {
    if (key === '__compat') continue;
    walkBcd(value, [...path, key], out);
  }
}

/** Render Browser Compatibility Data as one markdown block per feature, or null. */
export function bcdSections(parsed: unknown): string[] | null {
  const out: string[] = [];
  walkBcd(parsed, [], out);
  return out.length > 0 ? out : null;
}

/** Convenience wrapper returning the BCD digest as a single string (or null). */
export function renderBcd(parsed: unknown): string | null {
  const sections = bcdSections(parsed);
  return sections ? sections.join('\n\n') : null;
}

function renderJsonLines(value: unknown, indent: number): string[] {
  const pad = '  '.repeat(indent);

  if (isPrimitive(value)) return [`${pad}${primitiveToString(value)}`];

  if (Array.isArray(value)) {
    if (value.every(isPrimitive)) {
      return value.length > 0
        ? [`${pad}${value.map(primitiveToString).join(', ')}`]
        : [`${pad}(empty)`];
    }
    const lines: string[] = [];
    for (const item of value) {
      if (isPrimitive(item)) {
        lines.push(`${pad}- ${primitiveToString(item)}`);
      } else {
        lines.push(`${pad}-`);
        lines.push(...renderJsonLines(item, indent + 1));
      }
    }
    return lines;
  }

  const lines: string[] = [];
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (isPrimitive(child) || (Array.isArray(child) && child.every(isPrimitive))) {
      const inline = Array.isArray(child)
        ? child.map(primitiveToString).join(', ')
        : primitiveToString(child);
      lines.push(`${pad}**${key}:** ${inline}`);
    } else {
      lines.push(`${pad}**${key}:**`);
      lines.push(...renderJsonLines(child, indent + 1));
    }
  }
  return lines;
}

/** Render arbitrary JSON as a readable key/value tree (no raw JSON). */
export function renderJson(parsed: unknown): string {
  return renderJsonLines(parsed, 0).join('\n');
}

/**
 * Split text into chunks no longer than `maxLen`, preferring line boundaries.
 * Chunks are balanced: rather than filling each message to the brim and leaving
 * a tiny trailing scrap, the content is divided into evenly sized messages.
 */
export function chunkText(text: string, maxLen: number): string[] {
  // Aim for the fewest messages possible, then size them evenly.
  const parts = Math.max(1, Math.ceil(text.length / maxLen));
  const target = Math.max(1, Math.ceil(text.length / parts));

  const chunks: string[] = [];
  let current = '';

  const flush = () => {
    if (current) {
      chunks.push(current);
      current = '';
    }
  };

  for (const line of text.split('\n')) {
    let remaining = line;
    // A single line longer than the hard limit must be broken mid-line.
    while (remaining.length > maxLen) {
      flush();
      chunks.push(remaining.slice(0, target));
      remaining = remaining.slice(target);
    }
    const candidate = current ? `${current}\n${remaining}` : remaining;
    if (candidate.length > maxLen) {
      flush();
      current = remaining;
    } else {
      current = candidate;
    }
    // Once a message reaches the even target size, start the next one.
    if (current.length >= target) flush();
  }
  flush();

  return chunks.length > 0 ? chunks : [''];
}

const HEADING = /^#{1,6}\s/;

/** Split markdown into heading-delimited blocks so sections can be kept together. */
function splitIntoBlocks(text: string): string[] {
  const blocks: string[] = [];
  let current: string[] = [];
  for (const line of text.split('\n')) {
    if (HEADING.test(line) && current.length > 0) {
      blocks.push(current.join('\n'));
      current = [line];
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) blocks.push(current.join('\n'));
  return blocks;
}

/**
 * Pack text into messages under `maxLen`, keeping heading-delimited sections
 * together: a section that does not fit moves to the next message whole, and only
 * a section larger than a single message is split internally (evenly, by line).
 */
function packMessages(text: string, maxLen: number): string[] {
  const messages: string[] = [];
  let current = '';
  const flush = () => {
    if (current) {
      messages.push(current);
      current = '';
    }
  };

  for (const block of splitIntoBlocks(text)) {
    if (block.length > maxLen) {
      flush();
      messages.push(...chunkText(block, maxLen));
      continue;
    }
    const candidate = current ? `${current}\n${block}` : block;
    if (candidate.length > maxLen) {
      flush();
      current = block;
    } else {
      current = candidate;
    }
  }
  flush();

  return messages.length > 0 ? messages : [''];
}

/**
 * Rewrite MDN's relative markdown links so Discord renders them. Discord only
 * makes `[text](url)` clickable when the URL is absolute, so root-relative links
 * are made absolute and unresolvable in-page anchors are reduced to plain text.
 */
function fixMarkdownLinks(text: string): string {
  return text
    .replace(/\]\(\/(?!\/)/g, '](https://developer.mozilla.org/')
    .replace(/\[([^\]]+)\]\(#[^)]*\)/g, '$1');
}

/** Turn a search result's `path` line into the command that fetches that doc. */
function rewriteSearchPaths(text: string, docCommand?: FormatOptions['docCommand']): string {
  if (!docCommand) return text;
  return text.replace(
    /`path`:\s*`([^`]+)`/g,
    (_match, path) => `\`/${docCommand.name} ${docCommand.option}:${path}\``,
  );
}

/**
 * Turn an MCP `tools/call` result into readable Discord messages. JSON is
 * rendered as useful markdown (a compatibility digest for BCD, otherwise a
 * key/value tree); full output is split across messages rather than hidden in a
 * file, with a clear notice if it ever exceeds the safety message ceiling.
 */
export function formatToolResult(
  result: { content?: unknown; isError?: boolean; [key: string]: unknown },
  options: FormatOptions = {},
): FormattedResult {
  const parts: ContentPart[] = Array.isArray(result.content) ? result.content : [];

  const texts: string[] = [];
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text' && typeof part.text === 'string') {
      texts.push(part.text);
    } else if (part.type) {
      texts.push(`*[unsupported content part: ${part.type}]*`);
    }
  }

  let text = texts.join('\n\n').trim();
  if (text.length === 0) {
    text = result.isError ? 'The tool reported an error with no message.' : 'No content returned.';
  }

  // JSON becomes readable markdown; markdown (search, get-doc) has its relative
  // links absolutized and search paths turned into a runnable get-doc command.
  const parsed = parseJson(text);
  const display =
    parsed !== undefined
      ? (renderBcd(parsed) ?? renderJson(parsed))
      : rewriteSearchPaths(fixMarkdownLinks(text), options.docCommand);

  const prefix = result.isError ? `${Emoji.Error} ` : '';
  const chunks = packMessages(`${prefix}${display}`, MESSAGE_LIMIT);

  if (chunks.length <= MAX_MESSAGES) {
    return { messages: chunks, suppressEmbeds: true };
  }

  // Keep as much as the ceiling allows and say, explicitly, that more exists.
  const kept = chunks.slice(0, MAX_MESSAGES - 1);
  const dropped = chunks.length - kept.length;
  kept.push(
    `${Emoji.Warning} ${dropped} more message(s) of output were capped to avoid flooding the channel.`,
  );
  return { messages: kept, suppressEmbeds: true };
}
