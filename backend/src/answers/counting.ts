const countWords = /(?:有|共|一共|总共|包含|包括)?\s*(?:多少|几)(?:个|项|条|篇)|(?:总数|数量)(?:是多少)?/gu;
const articleHeading = /(?:^|[/\n])\s*第\s*([一二三四五六七八九十百千万零〇两\d]+)\s*条(?:\s|[：:：]|$)/u;

export type ArticleCount = { numbers: number[]; complete: boolean };

/** Returns the document phrase from a question such as "劳动法有几条". */
export function countTarget(question: string): string | undefined {
  const text = question.normalize('NFKC').replace(/[？?。！!]+$/u, '').trim();
  if (!countWords.test(text)) return undefined;
  countWords.lastIndex = 0;
  const target = text.replace(countWords, '').replace(/(?:条文|条款|内容)$/u, '').replace(/^(?:请问|请|帮我|能否|可以)\s*/u, '').trim();
  return target || undefined;
}

function chineseNumber(value: string) {
  if (/^\d+$/.test(value)) return Number(value);
  const digits: Record<string, number> = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  const units: Record<string, number> = { 十: 10, 百: 100, 千: 1000, 万: 10000 };
  let total = 0;
  let section = 0;
  let digit = 0;
  for (const char of value) {
    if (char in digits) digit = digits[char];
    else if (char in units) {
      const unit = units[char];
      if (unit === 10000) { section = (section + digit) * unit; total += section; section = 0; }
      else { section += (digit || 1) * unit; }
      digit = 0;
    } else return NaN;
  }
  return total + section + digit;
}

export function countArticles(sections: readonly { text: string; section?: string }[]): ArticleCount {
  const numbers = sections.flatMap(({ text, section }) => {
    const match = articleHeading.exec(`${section ?? ''}\n${text}`);
    articleHeading.lastIndex = 0;
    if (!match) return [];
    const number = chineseNumber(match[1]);
    return Number.isSafeInteger(number) && number > 0 ? [number] : [];
  });
  const unique = [...new Set(numbers)].sort((a, b) => a - b);
  const complete = unique.length > 0 && unique.length === unique.at(-1) && unique.every((value, index) => value === index + 1);
  return { numbers: unique, complete };
}
