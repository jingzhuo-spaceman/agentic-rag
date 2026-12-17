export type Section = { section: string; text: string };

export function markdownSections(markdown: string, { includeHeadingOnly = false } = {}): Section[] {
  const sections: Section[] = [];
  const headings: string[] = [];
  let body: string[] = [];
  let fence: string | undefined;
  function flush(nextHeadingLevel = 0) {
    const headingOnlyText = includeHeadingOnly && nextHeadingLevel <= headings.length ? headings.at(-1)?.trim() : undefined;
    const text = [...(body.join('\n').trim() || headingOnlyText || '')];
    body = [];
    let start = 0;
    while (start < text.length) {
      let end = Math.min(start + 500, text.length);
      if (end < text.length) {
        for (let i = end - 1; i > start + 300; i--) {
          if ('\n。！？'.includes(text[i])) { end = i + 1; break; }
        }
      }
      const chunk = text.slice(start, end).join('').trim();
      if (chunk) sections.push({ section: headings.filter(Boolean).join(' / ') || '正文', text: chunk });
      if (end === text.length) break;
      start = end - 60;
    }
  }
  for (const line of markdown.split(/\r?\n/)) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (marker && !fence) fence = marker[1];
    else if (marker && fence && marker[1][0] === fence[0] && marker[1].length >= fence.length &&
             line.trim() === marker[1]) fence = undefined;
    const heading = !fence && line.match(/^ {0,3}(#{1,6})[ \t]+(.+?)\s*#*\s*$/);
    if (heading) {
      flush(heading[1].length);
      headings.length = heading[1].length;
      headings[heading[1].length - 1] = heading[2];
    } else {
      body.push(line);
    }
  }
  flush();
  return sections;
}
