export const imageFormats = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'tiff', 'jp2'] as const;
export const documentFormats = [
  'md', 'pdf', 'doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx', 'html', 'htm', 'shtml', ...imageFormats,
] as const;

export type DocumentFormat = typeof documentFormats[number];
export type ParsedDocumentFormat = Exclude<DocumentFormat, 'md'>;

export function uploadFormat(filename: string): DocumentFormat | undefined {
  const extension = filename.match(/\.([a-z0-9]+)$/i)?.[1].toLowerCase();
  if (extension === 'markdown') return 'md';
  return documentFormats.find((format) => format === extension);
}
