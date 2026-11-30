// A small, closed Markdown subset for task descriptions: paragraphs, line
// breaks, bullet and numbered lists, fenced code, inline code, bold, italic and
// links. HTML in the source is never interpreted and images never load, the
// same stance the protocol takes for descriptions.

import { esc } from './html.ts';

type Token = { kind: 'text' | 'code' | 'link'; text: string; href?: string };

const INLINE =
  /(`[^`\n]+`)|\[([^\]\n]{1,200})\]\(((?:https?:\/\/|mailto:)[^\s)]+)\)|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g;

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let last = 0;
  for (const match of source.matchAll(INLINE)) {
    const index = match.index ?? 0;
    if (index > last) tokens.push({ kind: 'text', text: source.slice(last, index) });
    if (match[1]) tokens.push({ kind: 'code', text: match[1].slice(1, -1) });
    else if (match[2]) tokens.push({ kind: 'link', text: match[2], href: match[3] });
    else tokens.push({ kind: 'link', text: match[4], href: match[4] });
    last = index + match[0].length;
  }
  if (last < source.length) tokens.push({ kind: 'text', text: source.slice(last) });
  return tokens;
}

function emphasis(escaped: string): string {
  return escaped
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^\w*])\*([^*\n]+)\*(?![\w*])/g, '$1<em>$2</em>')
    .replace(/(^|[^\w])_([^_\n]+)_(?!\w)/g, '$1<em>$2</em>');
}

export function renderInline(source: string): string {
  return tokenize(source)
    .map((token) => {
      if (token.kind === 'code') return `<code>${esc(token.text)}</code>`;
      if (token.kind === 'link') {
        return `<a href="${esc(token.href)}" target="_blank" rel="noopener noreferrer nofollow">${esc(token.text)}</a>`;
      }
      return emphasis(esc(token.text));
    })
    .join('');
}

const BULLET = /^\s*[-*]\s+/;
const NUMBERED = /^\s*\d+[.)]\s+/;
const FENCE = /^\s*```/;
const HEADING = /^#{1,3}\s+/;

export function renderMarkdown(source: string): string {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const blocks: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '') {
      i++;
      continue;
    }
    if (FENCE.test(line)) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !FENCE.test(lines[i])) body.push(lines[i++]);
      i++;
      blocks.push(`<pre><code>${esc(body.join('\n'))}</code></pre>`);
      continue;
    }
    if (BULLET.test(line) || NUMBERED.test(line)) {
      const pattern = BULLET.test(line) ? BULLET : NUMBERED;
      const tag = pattern === BULLET ? 'ul' : 'ol';
      const items: string[] = [];
      while (i < lines.length && pattern.test(lines[i])) items.push(lines[i++].replace(pattern, ''));
      blocks.push(`<${tag}>${items.map((item) => `<li>${renderInline(item)}</li>`).join('')}</${tag}>`);
      continue;
    }
    if (HEADING.test(line)) {
      blocks.push(`<p><strong>${renderInline(line.replace(HEADING, ''))}</strong></p>`);
      i++;
      continue;
    }
    const paragraph: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !FENCE.test(lines[i]) &&
      !BULLET.test(lines[i]) &&
      !NUMBERED.test(lines[i])
    ) {
      paragraph.push(lines[i++]);
    }
    blocks.push(`<p>${paragraph.map(renderInline).join('<br>')}</p>`);
  }
  return blocks.join('\n');
}
