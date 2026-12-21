import type { Message, Segment, ImageDescription } from './contracts.js';
import { VisualToolResult } from './contracts.js';
import { imageKey } from './image-identity.js';
import { imageSegments } from './messages.js';
import { createHash } from 'node:crypto';
import type { MemoryConfig } from './memory-config.js';
import type { MediaCache, Original } from './media-cache.js';
import { abortable, check, code, Failure } from './errors.js';
import { SessionQueue } from './scheduler.js';

type Picture = Extract<Segment, { type: 'image' }> & { imageId: string; key: string };
// Access links can expire independently of the underlying image identity.
const linkKey = (url: string) => createHash('sha256').update(url).digest('hex');
export function pictures(message: Pick<Message, 'seq' | 'segments'>): Picture[] {
  return imageSegments(message.segments)
    .map((part, index) => ({ ...part, imageId: `img_${message.seq}_${index + 1}`, key: imageKey(part.url) }));
}
export function pictureReference(imageId: string): { seq: number; index: number } {
  const match = /^img_([1-9][0-9]*)_([1-9][0-9]*)$/.exec(imageId);
  const seq = Number(match?.[1]), index = Number(match?.[2]) - 1;
  if (!match || !Number.isSafeInteger(seq) || !Number.isSafeInteger(index) || index < 0 || index >= 1000) throw new Failure('invalid_image_reference');
  return { seq, index };
}

export class ChatImages {
  private queue = new SessionQueue(4, 64, 30000);
  private downloads = new Map<string, Promise<Original>>();
  private controller = new AbortController();
  constructor(private settings: Pick<MemoryConfig, 'images' | 'maxImages'>, private cache: MediaCache,
    private allowed: (seq: number, picture?: Picture) => boolean, private report: (message: Message, error: unknown) => void,
    private fetcher: typeof fetch = fetch) {}
  details(message: Pick<Message, 'seq' | 'segments'>): ImageDescription[] {
    return pictures(message).map(({ imageId, key, url }) => {
      if (!this.settings.images || !this.allowed(message.seq)) return { imageId, state: 'disabled' };
      const description = this.cache.caption(key);
      if (this.cache.has(imageId)) return { imageId, state: 'ready', description };
      if (this.cache.expired(linkKey(url))) return { imageId, state: 'failed', errorCode: 'image_url_expired', description };
      return { imageId, state: this.downloads.has(url) ? 'pending' : 'unavailable', description };
    });
  }
  references(message: Message) {
    return this.details(message).map(({ imageId, state, description }) => ({ imageId, state, description: description?.slice(0, 600) }));
  }
  text(message: Message) {
    return this.references(message).map(p => '\n[图片 ' + p.imageId + ' ' + p.state + (p.description ? ' 旧描述仅供检索：' + p.description : '') + ']').join('');
  }
  async stop() {
    this.controller.abort();
    await this.queue.close();
    await Promise.allSettled([...this.downloads.values()]);
  }
  async observe(message: Message) {
    if (!this.settings.images) return;
    await Promise.all(pictures(message).map(picture => this.queue.enqueue(picture.imageId, async signal => {
      await this.read(message, picture, signal, false, true);
    }).catch(error => { if (!this.controller.signal.aborted) this.report(message, error); })));
  }
  async originals(messages: Message[], signal: AbortSignal, cachedOnly = false, limit = this.settings.maxImages) {
    if (!this.settings.images) return [];
    const selected = messages.flatMap(message => pictures(message).map(picture => ({ message, picture })))
      .filter(({ picture }) => !cachedOnly || this.cache.has(picture.imageId)).slice(0, limit);
    const deadline = cachedOnly ? signal : AbortSignal.any([signal, AbortSignal.timeout(3000)]);
    const results = await Promise.all(selected.map(async ({ message, picture }) => {
      try { return { imageId: picture.imageId, url: await this.read(message, picture, deadline, cachedOnly) }; }
      catch (error) { check(signal); this.report(message, deadline.aborted ? new Failure('image_download_timeout') : error); return undefined; }
    }));
    return results.filter(item => item !== undefined);
  }
  async inspect(message: Message, index: number, question: string, signal: AbortSignal) {
    if (!this.settings.images) throw new Failure('image_understanding_disabled');
    const picture = pictures(message)[index];
    if (!picture) throw new Failure('image_not_found');
    try {
      const url = await this.read(message, picture, signal);
      return new VisualToolResult({ imageId: picture.imageId, available: true, question }, [{ url }]);
    } catch (error) {
      check(signal);
      if (code(error) === 'image_not_found') throw error;
      this.report(message, error);
      return { imageId: picture.imageId, available: false, errorCode: code(error), notice: '未能取得原图，需要核对细节时请对方重发。' };
    }
  }
  private async read(message: Message, picture: Picture, signal: AbortSignal, cachedOnly = false, prefetch = false) {
    const validate = () => {
      check(signal);
      check(this.controller.signal);
      if (!this.allowed(message.seq, picture)) throw new Failure('image_not_found');
    };
    validate();
    let image = await this.cache.get(picture.imageId);
    validate();
    if (!image) {
      if (cachedOnly) throw new Failure('image_not_cached');
      const key = linkKey(picture.url);
      if (this.cache.expired(key)) throw new Failure('image_url_expired');
      let job = this.downloads.get(picture.url);
      if (!job) {
        job = this.download(picture, this.controller.signal).finally(() => this.downloads.delete(picture.url));
        this.downloads.set(picture.url, job);
      }
      try { image = await abortable(job, signal); }
      catch (error) {
        validate();
        if (code(error) === 'image_url_expired') this.cache.markExpired(key, message.seq);
        throw error;
      }
      validate();
      try { await this.cache.put(message.seq, picture.imageId, image, () => this.allowed(message.seq, picture)); }
      catch (error) { this.report(message, error); }
      validate();
    }
    return prefetch ? '' : 'data:' + image.mime + ';base64,' + image.bytes.toString('base64');
  }
  private async download(picture: Picture, parent: AbortSignal): Promise<Original> {
    const parsed = new URL(picture.url), host = parsed.hostname.toLowerCase();
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || (parsed.port && parsed.port !== '443')
      || !['qpic.cn', 'qq.com', 'qlogo.cn', 'qq.com.cn'].some(domain => host === domain || host.endsWith(`.${domain}`))) throw new Failure('image_host_not_allowed');
    const signal = AbortSignal.any([parent, AbortSignal.timeout(10000)]);
    let response: Response;
    try { response = await this.fetcher(picture.url, { redirect: 'error', signal }); }
    catch { check(parent); throw new Failure(signal.aborted ? 'image_download_timeout' : 'image_download_network'); }
    if (!response.ok || !response.body) {
      // Inspect a bounded error body, never store/log signed URLs or upstream bodies.
      let errorBody = '';
      if (response.body) {
        const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
        try {
          while (size < 4096) {
            const { done, value } = await reader.read(); if (done) break;
            const part = value.subarray(0, 4096 - size); chunks.push(part); size += part.length;
          }
          errorBody = Buffer.concat(chunks).toString('utf8');
        } catch { check(parent); }
        finally { await reader.cancel().catch(() => {}); }
      }
      let expired = false;
      try { const data = JSON.parse(errorBody); expired = data?.retcode === -5503007 && data?.retmsg === 'download url has expired'; } catch {}
      if (expired) {
        throw new Failure('image_url_expired');
      }
      throw new Failure('image_download_failed');
    }
    const mime = response.headers.get('content-type')?.split(';')[0];
    if (!mime || !['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(mime)) { await response.body.cancel(); throw new Failure('image_format_unsupported'); }
    const reader = response.body.getReader(), chunks: Uint8Array[] = []; let bytes = 0;
    try {
      while (true) { const { done, value } = await reader.read(); if (done) break;
        bytes += value.length; if (bytes > 8 * 1024 * 1024) throw new Failure('image_too_large'); chunks.push(value);
      }
    } finally { await reader.cancel().catch(() => {}); }
    check(signal);
    if (!bytes) throw new Failure("image_download_failed");
    return { mime, bytes: Buffer.concat(chunks) };
  }
}
