const supportedDocumentExtensions = new Set([
  '.avif', '.bmp',
  '.c', '.cc', '.cpp', '.cs', '.css', '.csv',
  '.doc', '.docx',
  '.gif', '.go', '.gz',
  '.h', '.hpp', '.htm', '.html',
  '.ini', '.ipynb',
  '.java', '.jpeg', '.jpg', '.js', '.json', '.jsx',
  '.log',
  '.markdown', '.md', '.mdx',
  '.odp', '.ods', '.odt',
  '.pdf', '.php', '.png', '.ppt', '.pptx', '.ps1', '.py',
  '.rb', '.rs', '.rtf',
  '.sh', '.sql',
  '.tar', '.toml', '.ts', '.tsv', '.tsx', '.txt',
  '.webp',
  '.xls', '.xlsx', '.xml',
  '.yaml', '.yml',
  '.zip'
]);

export const documentAccept = [...supportedDocumentExtensions].join(',');

export function documentExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot).toLowerCase() : '';
}

export function isSupportedDocumentName(name: string): boolean {
  return supportedDocumentExtensions.has(documentExtension(name));
}
