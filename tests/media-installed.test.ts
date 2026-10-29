import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { LocalMediaExtractor } from '../src/infrastructure/attachments/extractor.js';
import { runLocalProcess } from '../src/infrastructure/attachments/process.js';

const env = process.env;
const pdf = env.ANYWHERE_MEDIA_TEST_PDFTOTEXT_PATH && env.ANYWHERE_MEDIA_TEST_PDFINFO_PATH ? { pdftotextPath: env.ANYWHERE_MEDIA_TEST_PDFTOTEXT_PATH, pdfinfoPath: env.ANYWHERE_MEDIA_TEST_PDFINFO_PATH } : undefined;
const ocr = env.ANYWHERE_MEDIA_TEST_TESSERACT_PATH && env.ANYWHERE_MEDIA_TEST_TESSDATA_PATH ? { tesseractPath: env.ANYWHERE_MEDIA_TEST_TESSERACT_PATH, tessdataPath: env.ANYWHERE_MEDIA_TEST_TESSDATA_PATH, languages: ['eng','chi_sim','chi_tra'] } : undefined;
const speech = env.ANYWHERE_MEDIA_TEST_FFMPEG_PATH && env.ANYWHERE_MEDIA_TEST_FFPROBE_PATH && env.ANYWHERE_MEDIA_TEST_WHISPER_PATH && env.ANYWHERE_MEDIA_TEST_MODEL_PATH ? { ffmpegPath: env.ANYWHERE_MEDIA_TEST_FFMPEG_PATH, ffprobePath: env.ANYWHERE_MEDIA_TEST_FFPROBE_PATH, whisperPath: env.ANYWHERE_MEDIA_TEST_WHISPER_PATH, modelPath: env.ANYWHERE_MEDIA_TEST_MODEL_PATH, language: 'en' as const } : undefined;

function pdfFixture(pages = 1) {
  const objects: string[] = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${Array.from({ length: pages },(_, i) => `${4 + i * 2} 0 R`).join(' ')}] /Count ${pages} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  for (let i = 0; i < pages; i++) {
    const content = `BT /F1 22 Tf 72 720 Td (Anywhere PDF budget note page ${i + 1}) Tj ET`;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`);
    objects.push(`<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`);
  }
  let output = '%PDF-1.4\n';
  const offsets = [0];
  for (const [index,object] of objects.entries()) { offsets.push(Buffer.byteLength(output)); output += `${index + 1} 0 obj\n${object}\nendobj\n`; }
  const xref = Buffer.byteLength(output);
  output += `xref\n0 ${offsets.length}\n0000000000 65535 f \n${offsets.slice(1).map(offset => `${String(offset).padStart(10,'0')} 00000 n \n`).join('')}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(output);
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(),'anywhere-installed-media-'));
  return { root,jobs: join(root,'jobs'),cleanup: () => rm(root,{ recursive: true,force: true }) };
}
async function command(root: string, executable: string, args: string[]) {
  return runLocalProcess({ executable,args,cwd: root,timeoutMs: 45000,maxOutputBytes: 1048576,signal: new AbortController().signal });
}

test('installed Poppler extracts generated PDF text and records actual page truncation', { skip: !pdf }, async () => {
  const f = await fixture();
  try {
    const extractor = new LocalMediaExtractor({ tempRoot: f.jobs,pdf,limits: { maxPages: 1 } });
    const result = await extractor.extract({ bytes: pdfFixture(2),mimeType: 'application/pdf' });
    assert.match(result.text ?? '',/Anywhere PDF budget note page 1/);
    assert.doesNotMatch(result.text ?? '',/page 2/);
    assert.equal(result.extractionInfo.truncated,true);
    assert.match(result.extractionInfo.notice ?? '',/first 1 of 2/);
    assert.deepEqual(await readdir(f.jobs),[]);
    const broken = await extractor.extract({ bytes: Buffer.from('%PDF-1.4\nbroken'),mimeType: 'application/pdf' });
    assert.equal(broken.text,undefined);
    assert.match(broken.extractionInfo.notice ?? '',/failed/);
    assert.deepEqual(await readdir(f.jobs),[]);
  } finally { await f.cleanup(); }
});

test('installed Tesseract reads a generated English and Chinese screenshot with existing language data', { skip: !ocr || !env.ANYWHERE_MEDIA_TEST_PYTHON_PATH || !env.ANYWHERE_MEDIA_TEST_LATIN_FONT_PATH || !env.ANYWHERE_MEDIA_TEST_CHINESE_FONT_PATH }, async () => {
  const f = await fixture();
  try {
    const png = join(f.root,'screenshot.png');
    const script = 'from PIL import Image,ImageDraw,ImageFont\nimport sys\nim=Image.new("RGB",(1500,420),"white")\nd=ImageDraw.Draw(im)\nd.text((70,65),"Anywhere project budget 2500",font=ImageFont.truetype(sys.argv[2],54),fill="black")\nd.text((70,175),"项目预算 2500 保持风险",font=ImageFont.truetype(sys.argv[3],56),fill="black")\nim.save(sys.argv[1])';
    await command(f.root,env.ANYWHERE_MEDIA_TEST_PYTHON_PATH!,['-I','-c',script,png,env.ANYWHERE_MEDIA_TEST_LATIN_FONT_PATH!,env.ANYWHERE_MEDIA_TEST_CHINESE_FONT_PATH!]);
    const extractor = new LocalMediaExtractor({ tempRoot: f.jobs,ocr });
    const result = await extractor.extract({ bytes: await readFile(png),mimeType: 'image/png' });
    assert.match(result.text ?? '',/Anywhere.*project.*budget/i);
    assert.match(result.text ?? '',/项\s*目.*预\s*算/);
    assert.equal(result.extractionInfo.method,'ocr');
    assert.equal(result.extractionInfo.truncated,false);
    assert.match(result.extractionInfo.notice ?? '',/recognition errors/);
    assert.deepEqual(await readdir(f.jobs),[]);
  } finally { await f.cleanup(); }
});

test('installed speech tools either transcribe the generated sample or verify explicitly expected model unavailability', { skip: !speech || !env.ANYWHERE_MEDIA_TEST_SAY_PATH || !env.ANYWHERE_MEDIA_TEST_SAY_VOICE }, async () => {
  const f = await fixture();
  try {
    const aiff = join(f.root,'voice.aiff'), wav = join(f.root,'voice.wav');
    await command(f.root,env.ANYWHERE_MEDIA_TEST_SAY_PATH!,['-v',env.ANYWHERE_MEDIA_TEST_SAY_VOICE!,'-r','150','-o',aiff,'Please keep the project budget at two thousand dollars. Review the plan tomorrow.']);
    await command(f.root,speech!.ffmpegPath,['-v','error','-nostdin','-y','-protocol_whitelist','file,pipe','-i',aiff,'-ac','1','-ar','16000','-c:a','pcm_s16le',wav]);
    const extractor = new LocalMediaExtractor({ tempRoot: f.jobs,speech,limits: { maxAudioSeconds: 20 } });
    const result = await extractor.extract({ bytes: await readFile(wav),mimeType: 'audio/wav' });
    assert.equal(result.extractionInfo.method,'speech');
    assert.equal(result.extractionInfo.truncated,false);
    if (env.ANYWHERE_MEDIA_TEST_SPEECH_EXPECT_UNAVAILABLE === '1') {
      assert.equal(result.text,undefined);
      assert.match(result.extractionInfo.notice ?? '',/failed.*Original file retained/);
    } else {
      assert.match(result.text ?? '',/project.*budget/i);
      assert.match(result.text ?? '',/tomorrow/i);
      assert.match(result.extractionInfo.notice ?? '',/recognition errors/);
    }
    assert.deepEqual(await readdir(f.jobs),[]);
  } finally { await f.cleanup(); }
});
