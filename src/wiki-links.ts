import { Parser, XmlRenderer } from 'commonmark';
import { posix } from 'node:path';
import { sha256 } from './utils.js';
import { AgentMemoryError } from './errors.js';

/** CommonMark resolves inline, reference, escaped, image and autolink syntax.
 * Code spans/blocks and unused definitions are not rendered links. */
export function wikiLocalLinks(body: string): string[] {
  const walker = new Parser().parse(body).walker();
  const links: string[] = [];
  let event;
  while ((event = walker.next())) {
    if (!event.entering) continue;
    const node = event.node;
    if (node.type === 'html_inline' || node.type === 'html_block') {
      // Raw HTML is outside the supported Wiki Markdown contract. Comments are
      // inert and include the engine's own generated-link delimiter.
      if (!/^(?:\s*<!--[\s\S]*?-->\s*)+$/.test(node.literal ?? '')) invalid();
    }
    if (node.type !== 'link' && node.type !== 'image') continue;
    const destination = node.destination ?? '';
    if (/^https?:\/\//i.test(destination) || /^mailto:/i.test(destination)) continue;
    if (destination.startsWith('#')) continue;
    let target: string;
    try {
      target = decodeURIComponent(destination.split(/[?#]/, 1)[0]!);
    } catch {
      invalid();
    }
    if (
      !target ||
      /^[a-z][a-z0-9+.-]*:/i.test(target) ||
      /[\\\u0000-\u0020\u007f]/u.test(target) ||
      target.startsWith('/')
    )
      invalid();
    links.push(target);
  }
  return links;
}

function invalid(): never {
  throw new AgentMemoryError('VALIDATION_FAILED', 'Wiki Markdown contains an unsupported link or raw HTML');
}

// CommonMark does not expose source offsets for inline links. Reparse with
// location markers to distinguish real destinations from matching examples,
// labels or unused definitions. Only the path changes, never the saved page.
export function rewriteWikiLinks(
  markdown: string,
  pagePath: string,
  replacementFor: (path: string) => string | null | undefined
) {
  if (!markdown.includes(']')) return markdown;
  const directory = posix.dirname(pagePath);
  function target(destination: string) {
    const [path] = destination.split(/[?#]/, 1);
    if (!path || /^(?:[a-z]+:|\/)/i.test(path)) return;
    let decoded;
    try {
      decoded = decodeURIComponent(path);
    } catch {
      return;
    }
    const replacement = replacementFor(posix.join(directory, decoded));
    if (replacement === undefined) return;
    const next = replacement ? posix.relative(directory, replacement) : '#';
    return { path: next, destination: next + destination.slice(path.length) };
  }
  const parser = new Parser();
  const expected = parser.parse(markdown);
  const walk = expected.walker();
  let event,
    changes = 0;
  while ((event = walk.next())) {
    const node = event.node;
    if (!event.entering || (node.type !== 'link' && node.type !== 'image') || !node.destination) continue;
    const next = target(node.destination);
    if (!next) continue;
    node.destination = next.destination;
    changes++;
  }
  if (!changes) return markdown;
  const marker = 'mb-' + sha256(markdown).slice(0, 18) + '-';
  // Keep the raw query/fragment text, including escaped or encoded separators.
  // The parser has already decoded character references in node.destination.
  // Mark only the opener. An ordinary inline "[dev]: " can immediately
  // precede another link and must never consume that link's destination.
  const opener = /\](?:\(|:)[ \t\r\n>]*<?/g;
  const marked = markdown.replace(opener, (before: string, i: number) => before + marker + (i + before.length) + '/');
  const probe = parser.parse(marked).walker();
  const edits = new Map<number, string>();
  while ((event = probe.next())) {
    const node = event.node;
    if (!event.entering || (node.type !== 'link' && node.type !== 'image') || !node.destination?.startsWith(marker))
      continue;
    const rest = node.destination.slice(marker.length);
    const split = rest.indexOf('/');
    const replacement = target(rest.slice(split + 1));
    if (replacement) edits.set(Number(rest.slice(0, split)), replacement.path);
  }
  let output = '',
    cursor = 0;
  for (const [start, path] of [...edits].sort(([a], [b]) => a - b)) {
    // The original may use backslash escapes, balanced parentheses or
    // character references. Preserve the suffix exactly as the author wrote it.
    const parts = /&#(x[\da-f]{1,6}|\d{1,7});|&(?:num|quest);|\\[^\r\n]|[\s)>?#(]/gi;
    parts.lastIndex = start;
    let end = markdown.length,
      depth = 0,
      part;
    while ((part = parts.exec(markdown))) {
      const n = part[1],
        raw = part[0];
      if (n && ![35, 63].includes(Number(n[0]!.toLowerCase() === 'x' ? '0' + n : n))) continue;
      if (raw.startsWith('\\') && raw !== '\\?' && raw !== '\\#') continue;
      if (raw === '(') {
        depth++;
        continue;
      }
      if (raw === ')' && depth > 0) {
        depth--;
        continue;
      }
      end = part.index;
      break;
    }
    output += markdown.slice(cursor, start) + path;
    cursor = end;
  }
  output += markdown.slice(cursor);
  if (new XmlRenderer().render(expected) !== new XmlRenderer().render(parser.parse(output))) invalid();
  return output;
}
