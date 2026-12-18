type AnswerPart = { text: string; number?: string };

export function answerCitationParts(text: string, citations: ReadonlyMap<string, string>): AnswerPart[] {
  const parts: AnswerPart[] = [];
  let end = 0;
  for (const match of text.matchAll(/\[([0-9]+)\]|【([0-9]+)】|（证据\s*([0-9]+)）|\(证据\s*([0-9]+)\)/gu)) {
    const number = match[1] ?? match[2] ?? match[3] ?? match[4];
    if (!citations.has(number)) continue;
    if (match.index > end) parts.push({ text: text.slice(end, match.index) });
    parts.push({ text: match[0], number });
    end = match.index + match[0].length;
  }
  if (end < text.length) parts.push({ text: text.slice(end) });
  return parts;
}
