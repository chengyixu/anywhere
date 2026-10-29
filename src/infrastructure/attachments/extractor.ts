import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { Attachment, AttachmentInput } from '../../contracts/index.js';
import { LocalProcessError, runLocalProcess, type ProcessRunner } from './process.js';

export type ExtractionInfo = NonNullable<Attachment['extractionInfo']>;
export interface ExtractionInput { bytes: Buffer; mimeType: AttachmentInput['mimeType'] }
export interface ExtractionResult { text?: string; extractionInfo: ExtractionInfo }
export interface Extractor { extract(input: ExtractionInput, options?: { signal?: AbortSignal }): Promise<ExtractionResult> }
export interface LocalMediaExtractorOptions {
  tempRoot: string;
  pdf?: { pdftotextPath: string; pdfinfoPath: string };
  ocr?: { tesseractPath: string; tessdataPath: string; languages: string[] };
  speech?: { ffmpegPath: string; ffprobePath: string; whisperPath: string; modelPath: string; language?: 'auto' | 'en' | 'zh' };
  limits?: {
    deadlineMs?: number; maxPages?: number; maxPixels?: number; maxAudioSeconds?: number;
    maxTextChars?: number; maxOutputBytes?: number; maxConcurrentJobs?: number;
  };
}

export function mediaMethod(mimeType: string): 'pdf' | 'ocr' | 'speech' | undefined {
  if (mimeType === 'application/pdf') return 'pdf';
  if (mimeType === 'image/png' || mimeType === 'image/jpeg') return 'ocr';
  if (['audio/mpeg', 'audio/mp4', 'audio/wav', 'audio/ogg'].includes(mimeType)) return 'speech';
  return undefined;
}
/** Keep the existing UTF-16 size budget without leaving half a code point. */
export function truncateExtractionText(text: string, maxLength: number): string {
  let end = Math.min(text.length, maxLength);
  if (end > 0 && end < text.length) {
    const previous = text.charCodeAt(end - 1);
    const next = text.charCodeAt(end);
    if (previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end--;
  }
  return text.slice(0, end);
}
function unavailable(method: ExtractionInfo['method'], notice: string): ExtractionResult {
  return { extractionInfo: { method, truncated: false, notice } };
}
function bounded(value: number | undefined, fallback: number, maximum: number, name: string) {
  const result = value ?? fallback;
  if (!Number.isInteger(result) || result < 1 || result > maximum) throw new Error(`Invalid media extraction ${name}`);
  return result;
}
function absolute(value: string) {
  if (!isAbsolute(value) || value.includes('\0')) throw new Error('Media extraction paths must be explicit and absolute');
}
function dimensions(bytes: Buffer, mimeType: string): { width: number; height: number } | undefined {
  if (mimeType === 'image/png') {
    if (bytes.length < 33 || !bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])) || bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii',12,16) !== 'IHDR') return;
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return;
  let offset = 2;
  while (offset + 3 < bytes.length) {
    if (bytes[offset++] !== 0xff) return;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === undefined || marker === 0xda || marker === 0xd9 || marker === 0x00) return;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length) return;
    const size = bytes.readUInt16BE(offset);
    if (size < 2 || offset + size > bytes.length) return;
    if ([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker)) {
      if (size < 8) return;
      return { width: bytes.readUInt16BE(offset + 5), height: bytes.readUInt16BE(offset + 3) };
    }
    offset += size;
  }
}

/** Explicit installed tools only. Original bytes never leave this machine. */
export class LocalMediaExtractor implements Extractor {
  readonly #options: LocalMediaExtractorOptions;
  readonly #limits: Required<NonNullable<LocalMediaExtractorOptions['limits']>>;
  #active = 0;
  constructor(options: LocalMediaExtractorOptions, private readonly run: ProcessRunner = runLocalProcess) {
    absolute(options.tempRoot);
    if (options.pdf) { absolute(options.pdf.pdftotextPath); absolute(options.pdf.pdfinfoPath); }
    if (options.ocr) {
      absolute(options.ocr.tesseractPath); absolute(options.ocr.tessdataPath);
      if (!options.ocr.languages.length || options.ocr.languages.length > 3 || options.ocr.languages.some(value => !['eng','chi_sim','chi_tra'].includes(value))) throw new Error('OCR requires explicitly selected installed English/Chinese data');
    }
    if (options.speech) {
      for (const path of [options.speech.ffmpegPath,options.speech.ffprobePath,options.speech.whisperPath,options.speech.modelPath]) absolute(path);
      if (options.speech.language !== undefined && !['auto','en','zh'].includes(options.speech.language)) throw new Error('Invalid speech extraction language');
    }
    const limits = options.limits;
    this.#limits = {
      deadlineMs: bounded(limits?.deadlineMs,45000,45000,'deadline'),
      maxPages: bounded(limits?.maxPages,20,100,'page limit'),
      maxPixels: bounded(limits?.maxPixels,16000000,40000000,'pixel limit'),
      maxAudioSeconds: bounded(limits?.maxAudioSeconds,60,120,'audio duration'),
      maxTextChars: bounded(limits?.maxTextChars,100000,100000,'text limit'),
      maxOutputBytes: bounded(limits?.maxOutputBytes,1048576,2097152,'output limit'),
      maxConcurrentJobs: bounded(limits?.maxConcurrentJobs,2,8,'concurrency'),
    };
    // Snapshot operator configuration so callers cannot mutate a validated path later.
    this.#options = structuredClone(options);
  }
  async extract(input: ExtractionInput, options: { signal?: AbortSignal } = {}): Promise<ExtractionResult> {
    const method = mediaMethod(input.mimeType) ?? 'utf8';
    if (method === 'utf8' || (method === 'pdf' && !this.#options.pdf) || (method === 'ocr' && !this.#options.ocr) || (method === 'speech' && !this.#options.speech)) return unavailable(method,'Local text extraction for this media type is not configured. Original file retained.');
    if (options.signal?.aborted) return unavailable(method,'Text extraction cancelled. Original file retained.');
    if (!input.bytes.length || input.bytes.length > 10 * 1024 * 1024) return unavailable(method,'Media extraction input exceeds the byte limit. Original file retained.');
    if (this.#active >= this.#limits.maxConcurrentJobs) return unavailable(method,'Local extraction capacity is busy. Original file retained; text extraction was not performed.');
    if (method === 'ocr') {
      const size = dimensions(input.bytes,input.mimeType);
      if (!size || !size.width || !size.height) return unavailable(method,'Image dimensions could not be validated. Original file retained.');
      if (size.width > 32768 || size.height > 32768 || size.width * size.height > this.#limits.maxPixels) return unavailable(method,'Image exceeds the configured pixel limit. Original file retained; OCR was not performed.');
    }
    this.#active++;
    const controller = new AbortController();
    const started = performance.now();
    const deadline = setTimeout(() => controller.abort('deadline'),this.#limits.deadlineMs);
    const cancel = () => controller.abort('cancelled');
    options.signal?.addEventListener('abort',cancel,{ once: true });
    if (options.signal?.aborted) cancel();
    let job: string | undefined;
    let truncated = false;
    const notices: string[] = [];
    try {
      await mkdir(this.#options.tempRoot,{ recursive: true, mode: 0o700 });
      job = await mkdtemp(join(this.#options.tempRoot,'extract-'));
      await chmod(job,0o700);
      const extensions = { 'application/pdf': 'pdf', 'image/png': 'png', 'image/jpeg': 'jpg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/wav': 'wav', 'audio/ogg': 'ogg' };
      const extension = extensions[input.mimeType as keyof typeof extensions];
      const file = join(job,`input.${extension}`);
      await writeFile(file,input.bytes,{ mode: 0o600, flag: 'wx' });
      const run = async (executable: string, args: string[]) => {
        if (controller.signal.aborted) throw new LocalProcessError(controller.signal.reason === 'deadline' ? 'deadline' : 'cancelled');
        const remaining = Math.floor(this.#limits.deadlineMs - (performance.now() - started));
        if (remaining < 1) throw new LocalProcessError('deadline');
        return this.run({ executable,args,cwd: job!,timeoutMs: remaining,maxOutputBytes: this.#limits.maxOutputBytes,signal: controller.signal });
      };
      let text: string;
      if (method === 'pdf') {
        const config = this.#options.pdf!;
        const info = await run(config.pdfinfoPath,['-f','1','-l','1',file]);
        const pages = Number(/^Pages:\s*(\d+)\s*$/m.exec(info.stdout)?.[1]);
        if (!Number.isSafeInteger(pages) || pages < 1) return unavailable(method,'PDF page count could not be validated. Original file retained.');
        if (/^Encrypted:\s*yes/m.test(info.stdout)) return unavailable(method,'Encrypted PDF text extraction is unavailable. Original file retained.');
        if (pages > this.#limits.maxPages) { truncated = true; notices.push(`Only the first ${this.#limits.maxPages} of ${pages} PDF pages were extracted.`); }
        text = (await run(config.pdftotextPath,['-f','1','-l',String(Math.min(pages,this.#limits.maxPages)),'-enc','UTF-8','-layout',file,'-'])).stdout;
      } else if (method === 'ocr') {
        const config = this.#options.ocr!;
        text = (await run(config.tesseractPath,[file,'stdout','--tessdata-dir',config.tessdataPath,'-l',config.languages.join('+'),'--psm','3'])).stdout;
        notices.push('OCR text may contain recognition errors.');
      } else {
        const config = this.#options.speech!;
        // Restrict demuxers as well as protocols: uploaded playlists cannot fetch
        // remote media or act as a list of arbitrary local files.
        const formats = { 'audio/mpeg': 'mp3', 'audio/mp4': 'mov', 'audio/wav': 'wav', 'audio/ogg': 'ogg' };
        const format = formats[input.mimeType as keyof typeof formats];
        const localInput = ['-protocol_whitelist','file,pipe','-format_whitelist',format];
        const probe = await run(config.ffprobePath,['-v','error',...localInput,'-show_entries','format=duration:stream=codec_type,duration','-of','json',file]);
        const info = JSON.parse(probe.stdout) as { format?: { duration?: unknown }; streams?: { codec_type?: string; duration?: unknown }[] };
        const audio = Array.isArray(info.streams) ? info.streams.filter(value => value.codec_type === 'audio') : [];
        const durations = [info.format?.duration,...audio.map(value => value.duration)].map(Number).filter(value => Number.isFinite(value) && value > 0);
        if (!audio.length || !durations.length) return unavailable(method,'Audio duration could not be validated. Original file retained; transcription was not performed.');
        const duration = Math.max(...durations);
        if (duration > this.#limits.maxAudioSeconds) { truncated = true; notices.push(`Only the first ${this.#limits.maxAudioSeconds} seconds of audio were transcribed.`); }
        const wav = join(job,'speech.wav');
        await run(config.ffmpegPath,['-v','error','-nostdin','-y',...localInput,'-threads','2','-i',file,'-map','0:a:0','-vn','-sn','-dn','-t',String(this.#limits.maxAudioSeconds),'-ac','1','-ar','16000','-c:a','pcm_s16le','-threads','2','-fs',String(this.#limits.maxAudioSeconds * 16000 * 2 + 65536),'-f','wav',wav]);
        await chmod(wav,0o600);
        const wavSize = (await stat(wav)).size;
        if (wavSize < 44 || wavSize > this.#limits.maxAudioSeconds * 16000 * 2 + 65536) return unavailable(method,'Normalized audio exceeds the extraction limit. Original file retained.');
        text = (await run(config.whisperPath,['-m',config.modelPath,'-f',wav,'-l',config.language ?? 'auto','-t','2','-p','1','-d',String(this.#limits.maxAudioSeconds * 1000),'-ng','-nt','-np','-nf','-bo','1','-bs','1'])).stdout;
        notices.push('Speech transcript may contain recognition errors.');
      }
      if (controller.signal.aborted) throw new LocalProcessError(controller.signal.reason === 'deadline' ? 'deadline' : 'cancelled');
      text = text.replaceAll('\f','\n').replaceAll('\r\n','\n').trim();
      if (!text || text.includes('\0') || text.includes('�')) return { extractionInfo: { method,truncated,notice: [...notices,method === 'pdf' ? 'No usable embedded PDF text was found in the selected pages; scanned PDFs require OCR. Original file retained.' : 'No usable text was recognized. Original file retained.'].join(' ') } };
      if (text.length > this.#limits.maxTextChars) { text = truncateExtractionText(text,this.#limits.maxTextChars); truncated = true; notices.push('Extracted text was truncated at the conversation text limit.'); }
      return { text,extractionInfo: { method,truncated,...(notices.length ? { notice: notices.join(' ') } : {}) } };
    } catch (error) {
      const reason = controller.signal.aborted ? (controller.signal.reason === 'deadline' ? 'deadline' : 'cancelled') : error instanceof LocalProcessError ? error.reason : 'failed';
      const notice = {
        deadline: 'Text extraction exceeded the job deadline. Original file retained.',
        cancelled: 'Text extraction cancelled. Original file retained.',
        output: 'Text extraction exceeded the process output limit. Original file retained.',
        unavailable: 'A configured local extraction tool is unavailable. Original file retained.',
        failed: 'Local text extraction failed. Original file retained.',
      }[reason];
      return { extractionInfo: { method,truncated,notice: [...notices,notice].join(' ') } };
    } finally {
      clearTimeout(deadline);
      options.signal?.removeEventListener('abort',cancel);
      try { if (job) await rm(job,{ recursive: true, force: true }); } finally { this.#active--; }
    }
  }
}
