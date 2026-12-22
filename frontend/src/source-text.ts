type TextPart = { text: string; match?: true };

export function literalMatchParts(text: string, query: string): TextPart[] {
  const term = query.trim();
  if (!term) return [{ text }];
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const parts: TextPart[] = [];
  let end = 0;
  for (const match of text.matchAll(new RegExp(escaped, 'giu'))) {
    if (match.index > end) parts.push({ text: text.slice(end, match.index) });
    parts.push({ text: match[0], match: true });
    end = match.index + match[0].length;
  }
  if (end < text.length || !parts.length) parts.push({ text: text.slice(end) });
  return parts;
}
