import assert from 'node:assert/strict';
import {readFile,mkdtemp,rm} from 'node:fs/promises';
import {LocalMediaExtractor} from '../dist/infrastructure/attachments/extractor.js';
const root=process.env.ANYWHERE_ROOT??'/opt/anywhere';
const env={};
for(const line of (await readFile(`${root}/private/core.env`,'utf8')).split('\n')){if(!line||line.startsWith('#'))continue;const i=line.indexOf('=');env[line.slice(0,i)]=line.slice(i+1).replace(/\r$/,'');}
const content='BT /F1 22 Tf 72 720 Td (Anywhere native PDF budget 2500) Tj ET';
const objects=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [4 0 R] /Count 1 >>','<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>','<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>',`<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`];
let pdf='%PDF-1.4\n';const offsets=[0];for(const[i,object]of objects.entries()){offsets.push(Buffer.byteLength(pdf));pdf+=`${i+1} 0 obj\n${object}\nendobj\n`;}
const xref=Buffer.byteLength(pdf);pdf+=`xref\n0 ${offsets.length}\n0000000000 65535 f \n${offsets.slice(1).map(v=>`${String(v).padStart(10,'0')} 00000 n \n`).join('')}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
const temp=await mkdtemp(`${root}/state/native-media-acceptance-`);
try{
  const extractor=new LocalMediaExtractor({tempRoot:temp,pdf:{pdftotextPath:env.ANYWHERE_PDFTOTEXT_PATH,pdfinfoPath:env.ANYWHERE_PDFINFO_PATH},ocr:{tesseractPath:env.ANYWHERE_TESSERACT_PATH,tessdataPath:'/usr/share/tesseract-ocr/5/tessdata',languages:['eng','chi_sim','chi_tra']},speech:{ffmpegPath:env.ANYWHERE_FFMPEG_PATH,ffprobePath:env.ANYWHERE_FFPROBE_PATH,whisperPath:`${root}/bin/whisper-cli`,modelPath:env.ANYWHERE_WHISPER_MODEL_PATH.replace(/^\/models\//,`${root}/models/`),language:'en'}});
  const doc=await extractor.extract({bytes:Buffer.from(pdf),mimeType:'application/pdf'});assert.match(doc.text??'',/Anywhere native PDF budget 2500/);assert.equal(doc.extractionInfo.method,'pdf');
  const image=await extractor.extract({bytes:await readFile(`${root}/test-fixtures/cloud-bilingual-ocr.png`),mimeType:'image/png'});assert.match(image.text??'',/Anywhere cloud budget 2500/i);assert.match(image.text??'',/[项項]\s*目.*[预預]\s*算/);assert.equal(image.extractionInfo.method,'ocr');
  const speech=await extractor.extract({bytes:await readFile(`${root}/test-fixtures/budget.wav`),mimeType:'audio/wav'});assert.match(speech.text??'',/project.*budget/i);assert.equal(speech.extractionInfo.method,'speech');
  console.log(JSON.stringify({nativePdf:doc.extractionInfo,nativeBilingualOcr:image.extractionInfo,nativeSpeech:speech.extractionInfo}));
}finally{await rm(temp,{recursive:true,force:true});}
