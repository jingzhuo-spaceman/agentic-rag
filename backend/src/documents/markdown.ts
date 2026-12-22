export type Section = { section: string; text: string };

const maxChunkLength = 500;
const overlapLength = 60;
const articleStart = /(?=^\s*第[一二三四五六七八九十百千万零〇两\d]+条(?=\s|[：:]))/gm;
const pageMarker = /^[-—–\s]*\d+[-—–\s]*$/;

function blocks(text: string) {
  return text.split(/\n\s*\n+/).map((block) => block.trim()).filter(Boolean).flatMap((block) => {
    // MinerU sometimes emits several legal articles in one paragraph. Keep each
    // article together so retrieval does not lose the operative sentence.
    const articles = block.split(articleStart).map((part) => part.trim()).filter(Boolean);
    return articles.length > 1 ? articles : [block];
  });
}

function chunks(text: string) {
  const result: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + maxChunkLength, text.length);
    if (end < text.length) {
      for (let i = end - 1; i > start + 300; i--) {
        if ('\n。！？'.includes(text[i])) { end = i + 1; break; }
      }
    }
    const chunk = text.slice(start, end).trim();
    if (chunk) result.push(chunk);
    if (end === text.length) break;
    start = end - overlapLength;
  }
  return result;
}

export function markdownSections(markdown: string, { includeHeadingOnly = false, stripPageMarkers = false } = {}) {
  const sections: Section[] = [];
  const headings: string[] = [];
  let body: string[] = [];
  let fence: string | undefined;
  function flush(nextHeadingLevel = 0) {
    const headingOnlyText = includeHeadingOnly && nextHeadingLevel <= headings.length ? headings.at(-1)?.trim() : undefined;
    const text = body.join('\n').trim() || headingOnlyText || '';
    body = [];
    for (const block of blocks(text)) {
      if (stripPageMarkers && pageMarker.test(block)) continue;
      for (const chunk of chunks(block)) {
        sections.push({ section: headings.filter(Boolean).join(' / ') || '正文', text: chunk });
      }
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
