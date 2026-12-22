import assert from 'node:assert/strict';
import test from 'node:test';
import { markdownSections } from '../src/documents/markdown.ts';

test('keeps a legal article and its operative sentence in one chunk', () => {
  const sections = markdownSections(`# 劳动合同法

## 法律责任

第八十五条 用人单位逾期不支付经济补偿的，应当加付赔偿金。

第八十六条 劳动合同无效造成损害的，有过错的一方承担赔偿责任。

第八十七条 用人单位违反本法规定解除或者终止劳动合同的，应当依照第四十七条规定的经济补偿标准的二倍向劳动者支付赔偿金。
`);

  const article = sections.find(({ text }) => text.includes('第八十七条'));
  assert.ok(article);
  assert.match(article.text, /二倍.*赔偿金/);
  assert.equal(article.section, '劳动合同法 / 法律责任');
});

test('splits a long paragraph without exceeding the chunk limit', () => {
  const text = `## 正文\n\n${'甲'.repeat(620)}。${'乙'.repeat(620)}。`;
  const sections = markdownSections(text);

  assert.ok(sections.length > 2);
  assert.ok(sections.every(({ text: chunk }) => chunk.length <= 500));
  assert.ok(sections.some(({ text: chunk }) => chunk.includes('甲')));
  assert.ok(sections.some(({ text: chunk }) => chunk.includes('乙')));
});

test('does not index standalone PDF page markers', () => {
  const sections = markdownSections('正文\n\n—24—\n\n下一段', { stripPageMarkers: true });

  assert.deepEqual(sections.map(({ text }) => text), ['正文', '下一段']);
});

test('keeps numeric Markdown paragraphs unless PDF cleanup is enabled', () => {
  const sections = markdownSections('正文\n\n—24—\n\n下一段');

  assert.deepEqual(sections.map(({ text }) => text), ['正文', '—24—', '下一段']);
});
