import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalMediaExtractor } from '../src/infrastructure/attachments/extractor.js';
import { runLocalProcess, type ProcessRunner, type ProcessRequest } from '../src/infrastructure/attachments/process.js';

function png(width: number, height: number) {
  const bytes = Buffer.alloc(33);
  Buffer.from([137,80,78,71,13,10,26,10]).copy(bytes);
  bytes.writeUInt32BE(13, 8); bytes.write('IHDR', 12);
  bytes.writeUInt32BE(width, 16); bytes.writeUInt32BE(height, 20);
  return bytes;
}
const paths = {
  pdf: { pdftotextPath: '/configured/pdftotext', pdfinfoPath: '/configured/pdfinfo' },
  ocr: { tesseractPath: '/configured/tesseract', tessdataPath: '/configured/data', languages: ['eng','chi_sim','chi_tra'] },
  speech: { ffmpegPath: '/configured/ffmpeg', ffprobePath: '/configured/ffprobe', whisperPath: '/configured/whisper-cli', modelPath: '/configured/ggml-small.bin' },
};

test('PDF pipeline bounds pages, passes literal private paths, truncates text and cleans jobs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'anywhere-pdf-test-'));
  const calls: ProcessRequest[] = [];
  const run: ProcessRunner = async request => {
    calls.push(request);
    return { stdout: request.executable.endsWith('pdfinfo') ? 'Pages: 9\n' : 'Some extracted PDF text exceeding the limit\n', stderr: '' };
  };
  try {
    const extractor = new LocalMediaExtractor({ tempRoot: root, pdf: paths.pdf, limits: { maxPages: 2, maxTextChars: 10 } }, run);
    const result = await extractor.extract({ bytes: Buffer.from('%PDF-1.4\nbytes'), mimeType: 'application/pdf' });
    assert.equal(result.text, 'Some extra');
    assert.equal(result.extractionInfo.method, 'pdf');
    assert.equal(result.extractionInfo.truncated, true);
    assert.match(result.extractionInfo.notice ?? '', /first 2.*pages/i);
    assert.match(result.extractionInfo.notice ?? '', /text limit/i);
    assert.deepEqual(calls.map(c => c.executable), ['/configured/pdfinfo','/configured/pdftotext']);
    assert.ok(calls[1]?.args.includes('2'));
    assert.equal(calls[1]?.args.at(-1), '-');
    assert.ok(calls.every(c => c.cwd.startsWith(root) && c.timeoutMs <= 45000 && c.maxOutputBytes <= 2097152));
    assert.deepEqual(await readdir(root), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('media text limits preserve complete Unicode characters at the boundary', async () => {
  const root = await mkdtemp(join(tmpdir(), 'anywhere-unicode-test-'));
  try {
    for (const [text, expected] of [
      ['x'.repeat(99999) + '😀', 'x'.repeat(99999)],
      ['x'.repeat(99998) + '😀tail', 'x'.repeat(99998) + '😀'],
    ]) {
      const extractor = new LocalMediaExtractor({ tempRoot: root, pdf: paths.pdf }, async request => ({ stdout: request.executable.endsWith('pdfinfo') ? 'Pages: 1\n' : text!, stderr: '' }));
      const result = await extractor.extract({ bytes: Buffer.from('%PDF-1.4'), mimeType: 'application/pdf' });
      assert.doesNotMatch(result.text ?? '', /[\uD800-\uDFFF]/u);
      assert.equal(result.text?.length, expected?.length);
      assert.equal(result.text?.slice(-2), expected?.slice(-2));
      assert.equal(result.extractionInfo.truncated, true);
      assert.match(result.extractionInfo.notice ?? '', /text limit/);
    }
    assert.deepEqual(await readdir(root), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('OCR bounds declared pixels before launching a decoder and uses explicitly selected language data', async () => {
  const root = await mkdtemp(join(tmpdir(), 'anywhere-ocr-test-'));
  const calls: ProcessRequest[] = [];
  try {
    const extractor = new LocalMediaExtractor({ tempRoot: root, ocr: paths.ocr, limits: { maxPixels: 10000 } }, async request => {
      calls.push(request); return { stdout: 'Project note 项目笔记', stderr: '' };
    });
    const tooLarge = await extractor.extract({ bytes: png(10000, 10000), mimeType: 'image/png' });
    assert.equal(tooLarge.text, undefined);
    assert.match(tooLarge.extractionInfo.notice ?? '', /pixel limit/i);
    assert.equal(calls.length, 0);
    const result = await extractor.extract({ bytes: png(100, 50), mimeType: 'image/png' });
    assert.match(result.text ?? '', /项目笔记/);
    assert.deepEqual(result.extractionInfo, { method: 'ocr', truncated: false, notice: 'OCR text may contain recognition errors.' });
    assert.deepEqual(calls[0]?.args.slice(1), ['stdout','--tessdata-dir','/configured/data','-l','eng+chi_sim+chi_tra','--psm','3']);
    assert.deepEqual(await readdir(root), []);
    const jpeg = Buffer.from([0xff,0xd8,0xff,0xc0,0,8,8,0,50,0,100,1,0xff,0xd9]);
    const jpegResult = await extractor.extract({ bytes: jpeg, mimeType: 'image/jpeg' });
    assert.match(jpegResult.text ?? '', /项目笔记/);
    const brokenJpeg = await extractor.extract({ bytes: Buffer.from([0xff,0xd8,0xff,0xc0,0xff,0xff]), mimeType: 'image/jpeg' });
    assert.equal(brokenJpeg.text, undefined);
    assert.match(brokenJpeg.extractionInfo.notice ?? '', /dimensions/);
    assert.equal(calls.length, 2);
    assert.deepEqual(await readdir(root), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('speech pipeline bounds duration, permits only local media protocols and uses the configured weights', async () => {
  const root = await mkdtemp(join(tmpdir(), 'anywhere-speech-test-'));
  const calls: ProcessRequest[] = [];
  try {
    const extractor = new LocalMediaExtractor({ tempRoot: root, speech: paths.speech, limits: { maxAudioSeconds: 15 } }, async request => {
      calls.push(request);
      if (request.executable.endsWith('ffprobe')) return { stdout: JSON.stringify({ streams: [{ codec_type: 'audio' }], format: { duration: '30' } }), stderr: '' };
      if (request.executable.endsWith('ffmpeg')) { await writeFile(request.args.at(-1)!, Buffer.alloc(100)); return { stdout: '', stderr: '' }; }
      return { stdout: 'Please keep the budget unchanged.', stderr: '' };
    });
    const result = await extractor.extract({ bytes: Buffer.from('controlled audio'), mimeType: 'audio/mp4' });
    assert.equal(result.extractionInfo.method, 'speech');
    assert.equal(result.extractionInfo.truncated, true);
    assert.match(result.extractionInfo.notice ?? '', /first 15 seconds/);
    assert.match(result.extractionInfo.notice ?? '', /recognition errors/);
    assert.match(result.text ?? '', /budget/);
    assert.ok(calls[0]?.args.includes('file,pipe'));
    assert.ok(calls[1]?.args.includes('file,pipe'));
    assert.equal(calls[1]?.args[calls[1]?.args.indexOf('-t') + 1], '15');
    assert.equal(calls[2]?.args[calls[2]?.args.indexOf('-m') + 1], paths.speech.modelPath);
    assert.equal(calls[2]?.args[calls[2]?.args.indexOf('-d') + 1], '15000');
    assert.deepEqual(await readdir(root), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('failure, blank output and malformed probe data produce honest notices without raw errors or leaked paths', async () => {
  const root = await mkdtemp(join(tmpdir(), 'anywhere-failure-test-'));
  try {
    for (const run of [
      async () => { throw new Error('secret /Users/private/file network credentials'); },
      async () => ({ stdout: '', stderr: 'confidential' }),
    ]) {
      const extractor = new LocalMediaExtractor({ tempRoot: root, pdf: paths.pdf, ocr: paths.ocr, speech: paths.speech }, run);
      for (const input of [
        { bytes: Buffer.from('%PDF-1.4\nbytes'), mimeType: 'application/pdf' as const },
        { bytes: png(20, 20), mimeType: 'image/png' as const },
        { bytes: Buffer.from('audio'), mimeType: 'audio/wav' as const },
      ]) {
        const result = await extractor.extract(input);
        assert.equal(result.text, undefined);
        assert.ok(result.extractionInfo.notice);
        assert.doesNotMatch(JSON.stringify(result), /secret|private\/file|confidential/);
      }
      assert.deepEqual(await readdir(root), []);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a total job deadline aborts active work and cleans private files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'anywhere-deadline-test-'));
  try {
    const extractor = new LocalMediaExtractor({ tempRoot: root, pdf: paths.pdf, limits: { deadlineMs: 30 } }, request => new Promise((_resolve, reject) => {
      request.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }));
    const result = await extractor.extract({ bytes: Buffer.from('%PDF-1.4'), mimeType: 'application/pdf' });
    assert.equal(result.text, undefined);
    assert.match(result.extractionInfo.notice ?? '', /deadline/);
    assert.deepEqual(await readdir(root), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('blank and encrypted PDFs never claim extracted text', async () => {
  const root = await mkdtemp(join(tmpdir(), 'anywhere-blank-pdf-test-'));
  try {
    for (const encrypted of [false, true]) {
      const extractor = new LocalMediaExtractor({ tempRoot: root, pdf: paths.pdf }, async request => ({ stdout: request.executable.endsWith('pdfinfo') ? `Pages: 1\nEncrypted: ${encrypted ? 'yes' : 'no'}\n` : ' \f\n', stderr: '' }));
      const result = await extractor.extract({ bytes: Buffer.from('%PDF-1.4'), mimeType: 'application/pdf' });
      assert.equal(result.text, undefined);
      assert.match(result.extractionInfo.notice ?? '', encrypted ? /Encrypted PDF/ : /scanned PDFs require OCR/);
    }
    assert.deepEqual(await readdir(root), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('unconfigured methods do not launch tools and relative executable/data paths are rejected', async () => {
  const root = await mkdtemp(join(tmpdir(), 'anywhere-config-test-'));
  try {
    const extractor = new LocalMediaExtractor({ tempRoot: root }, async () => { assert.fail('unexpected process'); });
    const result = await extractor.extract({ bytes: Buffer.from('%PDF-1.4'), mimeType: 'application/pdf' });
    assert.match(result.extractionInfo.notice ?? '', /not configured/);
    assert.throws(() => new LocalMediaExtractor({ tempRoot: 'relative' }));
    assert.throws(() => new LocalMediaExtractor({ tempRoot: root, pdf: { ...paths.pdf, pdftotextPath: 'pdftotext' } }));
    assert.throws(() => new LocalMediaExtractor({ tempRoot: root, speech: { ...paths.speech, modelPath: 'models/ggml-small.bin' } }));
    assert.throws(() => new LocalMediaExtractor({ tempRoot: root, limits: { deadlineMs: 45001 } }));
    assert.throws(() => new LocalMediaExtractor({ tempRoot: root, ocr: { ...paths.ocr, languages: ['eng;touch secret'] } }));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('bounded concurrency rejects new work promptly while an active job can be cancelled and cleaned', async () => {
  const root = await mkdtemp(join(tmpdir(), 'anywhere-concurrency-test-'));
  const controller = new AbortController();
  let start!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  try {
    const extractor = new LocalMediaExtractor({ tempRoot: root, pdf: paths.pdf, limits: { maxConcurrentJobs: 1 } }, request => {
      start();
      return new Promise((_resolve, reject) => request.signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
    });
    const pending = extractor.extract({ bytes: Buffer.from('%PDF-1.4'), mimeType: 'application/pdf' }, { signal: controller.signal });
    await started;
    const busy = await extractor.extract({ bytes: Buffer.from('%PDF-1.4'), mimeType: 'application/pdf' });
    assert.equal(busy.text, undefined);
    assert.match(busy.extractionInfo.notice ?? '', /capacity/);
    controller.abort();
    const cancelled = await pending;
    assert.match(cancelled.extractionInfo.notice ?? '', /cancelled/);
    assert.deepEqual(await readdir(root), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('controlled process boundary uses literal argv and kills on deadline, cancellation, and output overflow', async () => {
  const root = await mkdtemp(join(tmpdir(), 'anywhere-process-test-'));
  const base = { executable: process.execPath, cwd: root, timeoutMs: 1000, maxOutputBytes: 1024, signal: new AbortController().signal };
  try {
    const literal = '$(touch should-not-exist); `touch also-not`; spaces';
    const result = await runLocalProcess({ ...base, args: ['-e','process.stdout.write(process.argv[1])', literal] });
    assert.equal(result.stdout, literal);
    assert.deepEqual(await readdir(root), []);
    await assert.rejects(runLocalProcess({ ...base, timeoutMs: 30, args: ['-e','setInterval(() => {}, 1000)'] }), /deadline/i);
    await assert.rejects(runLocalProcess({ ...base, args: ['-e','process.stdout.write("x".repeat(100000))'] }), /output limit/i);
    await assert.rejects(runLocalProcess({ ...base, args: ['-e','process.stderr.write("x".repeat(100000))'] }), /output limit/i);
    const controller = new AbortController();
    const pending = runLocalProcess({ ...base, signal: controller.signal, args: ['-e','setInterval(() => {}, 1000)'] });
    setTimeout(() => controller.abort(), 30);
    await assert.rejects(pending, /cancelled/i);
    await assert.rejects(runLocalProcess({ ...base, executable: '/no/such/configured/tool', args: [] }), /unavailable/i);
  } finally { await rm(root, { recursive: true, force: true }); }
});
