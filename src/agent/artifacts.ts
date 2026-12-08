/** Previews of files a session shared or wrote (images inline, text excerpts). */
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import type { ArtifactPreview } from '../shared/protocol.js';

const IMAGE: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
};
const TEXT = /\.(md|markdown|txt|csv|tsv|json|log|html?|xml|ya?ml|toml|ini|py|ts|tsx|js|mjs|cjs|css|sh|ps1|bat|cmd|ipynb)$/i;
const MAX_IMAGE = 8 * 1024 * 1024;
const MAX_TEXT = 512 * 1024;

/** head: read only that many bytes of a text file (for thumbnails). */
export async function previewFile(file: string, head?: number): Promise<ArtifactPreview> {
  let st;
  try {
    st = await fsp.stat(file);
  } catch {
    return { type: 'none', size: 0, reason: 'The file is not there any more.' };
  }
  if (!st.isFile()) return { type: 'none', size: 0, reason: 'Not a file.' };
  const mime = IMAGE[path.extname(file).toLowerCase()];
  if (mime) {
    if (st.size > MAX_IMAGE) return { type: 'none', size: st.size, reason: 'Too large to preview here.' };
    return { type: 'image', mime, data: (await fsp.readFile(file)).toString('base64'), size: st.size };
  }
  if (TEXT.test(file)) {
    const fh = await fsp.open(file, 'r');
    try {
      const limit = head && head > 0 ? Math.min(Math.floor(head), MAX_TEXT) : MAX_TEXT;
      const buf = Buffer.alloc(Math.min(st.size, limit));
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      return { type: 'text', text: buf.subarray(0, bytesRead).toString('utf8'), truncated: st.size > limit, size: st.size };
    } finally {
      await fh.close();
    }
  }
  return { type: 'none', size: st.size, reason: 'No preview for this kind of file; open it instead.' };
}
