import sharp from 'sharp';
import { createHash } from 'node:crypto';
import type { ModelMessage } from './contracts.js';
import { check } from './errors.js';

const edge = 2048;
const key = (url: string) => createHash('sha256').update(url).digest('hex');

// One image stays one model attachment so reference ordering and image budgets remain valid.
export async function prepareImage(url: string) {
  if (!url.startsWith('data:image/')) return { url };
  const bytes = Buffer.from(url.slice(url.indexOf(',') + 1), 'base64');
  const input = sharp(bytes, { limitInputPixels: 32_000_000, pages: 1 });
  const { width, height, format } = await input.metadata();
  const vertical = height > width;
  const ratio = Math.max(width, height) / Math.min(width, height);
  const strips = ratio > 4 ? Math.min(6, Math.ceil(Math.sqrt(ratio))) : 1;
  if (strips === 1 && Math.max(width, height) <= edge && bytes.length <= 3_000_000 && format !== 'gif') return { url };
  // Decode once, then split the bounded RGB buffer. Do not decode a tall original per strip.
  const scaled = await input.resize(vertical ? Math.floor(edge / strips) : edge * strips, vertical ? edge * strips : Math.floor(edge / strips),
    { fit: 'inside', withoutEnlargement: true }).flatten({ background: 'white' }).removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
  const raw = scaled.info;
  let output = sharp(scaled.data, { raw });
  if (strips > 1) {
    const w = vertical ? raw.width : Math.ceil(raw.width / strips);
    const h = vertical ? Math.ceil(raw.height / strips) : raw.height;
    const pieces = [];
    for (let i = 0; i < strips; i++) {
      const left = vertical ? 0 : i * w, top = vertical ? i * h : 0;
      if (left >= raw.width || top >= raw.height) break;
      const input = await sharp(scaled.data, { raw }).extract({ left, top, width: Math.min(w, raw.width - left),
        height: Math.min(h, raw.height - top) }).png().toBuffer();
      pieces.push({ input, left: vertical ? i * w : 0, top: vertical ? 0 : i * h });
    }
    output = sharp({ create: { width: vertical ? w * strips : w, height: vertical ? h : h * strips,
      channels: 3, background: 'white' } }).composite(pieces);
  }
  const result = await output.jpeg({ quality: 86 }).toBuffer();
  return { url: 'data:image/jpeg;base64,' + result.toString('base64'),
    note: strips > 1 ? (vertical ? '长图已按从左至右分栏。' : '宽图已按从上至下分行。') : '' };
}

export class ModelImages {
  private rejected = new Map<string, number>();
  reject(messages: ModelMessage[]) {
    const images = messages.flatMap(m => m.images ?? []);
    if (images.length !== 1) return;
    this.rejected.set(key(images[0]!.url), Date.now() + 3600000);
    if (this.rejected.size > 128) this.rejected.delete(this.rejected.keys().next().value!);
  }
  async prepare(messages: ModelMessage[], signal: AbortSignal) {
    const result: ModelMessage[] = [];
    for (const message of messages) {
      if (!message.images?.length) { result.push(message); continue; }
      const images = [];
      const notes = [];
      for (const [index, image] of message.images.entries()) {
        check(signal);
        try {
          const prepared = await prepareImage(image.url);
          if ((this.rejected.get(key(prepared.url)) ?? 0) > Date.now()) throw new Error('rejected');
          images.push({ url: prepared.url });
          if (prepared.note) notes.push(prepared.note);
        } catch {
          notes.push('原第 ' + (index + 1) + ' 张图片不可用，请勿推断图中内容。');
        }
      }
      result.push({ ...message, images, content: [message.content, ...notes].join('\n') });
    }
    return result;
  }
}
