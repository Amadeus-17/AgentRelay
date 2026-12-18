import { conversationTitleText, openTranscript, visibleAntigravityUserText } from './history.js';

const titleScanBytes = 1024 * 1024;
const titleScanRecords = 128;
const maxRecordBytes = 512 * 1024;
const lineFeed = 10;

function titleFromRecord(line: Buffer): string | undefined {
  if (!line.length || line.length > maxRecordBytes) return;
  let row;
  try {
    row = JSON.parse(line.toString('utf8').replace(/^\uFEFF/, ''));
  } catch { return; }
  if (row?.type !== 'USER_INPUT' || row.source !== 'USER_EXPLICIT' || row.status !== 'DONE'
    || !Number.isSafeInteger(row.step_index) || row.step_index < 0 || typeof row.content !== 'string') return;

  // A native title may accept a truncated summary, but a transcript record
  // has to contain a complete, visible user input.
  if (visibleAntigravityUserText(row.content)) return conversationTitleText(row.content) || undefined;
}

/** Read from the start independently of history pagination and only for an established desktop UUID. */
export async function readAntigravityConversationTitle(transcriptRoot: string, id: string): Promise<string | undefined> {
  const handle = await openTranscript(transcriptRoot, id);
  if (!handle) return;
  try {
    const { size } = await handle.stat();
    if (size <= 0) return;
    const buffer = Buffer.alloc(Math.min(size, titleScanBytes));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const head = buffer.subarray(0, bytesRead);
    let start = 0;
    for (let record = 0; record < titleScanRecords && start < head.length; record++) {
      const separator = head.indexOf(lineFeed, start);
      if (separator === -1 && bytesRead < size) return;
      const end = separator === -1 ? head.length : separator;
      const title = titleFromRecord(head.subarray(start, end));
      if (title) return title;
      start = end + 1;
    }
  } finally {
    await handle.close();
  }
}
