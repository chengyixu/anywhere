import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {loadClientConfig} from '../dist/client/config.js';
import {AnywhereClient} from '../dist/client/index.js';

// Explicit existing protected local connection + labelled acceptance conversation.
const [configPath,identityPath,outputPath]=process.argv.slice(2);
if(!configPath||!identityPath||!outputPath)throw new Error('Supply private client config, acceptance IDs and report path');
const config=await loadClientConfig({ANYWHERE_CONFIG:resolve(configPath)});
if(!['127.0.0.1','localhost'].includes(new URL(config.baseUrl).hostname))throw new Error('Local acceptance requires loopback');
const client=new AnywhereClient(config);
const identity=JSON.parse(await readFile(identityPath,'utf8'));
const health=await client.health();const principal=await client.me();
const request=async(path,init={})=>{const response=await fetch(`${config.baseUrl}/api${path}`,{...init,redirect:'error',headers:{authorization:`Bearer ${config.token}`,...init.headers}});if(!response.ok)throw new Error(`Local acceptance HTTP ${response.status}`);return response;};
const content='BT /F1 22 Tf 72 720 Td (Anywhere completion PDF budget 2500) Tj ET';
const objects=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [4 0 R] /Count 1 >>','<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>','<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>',`<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`];
let pdf='%PDF-1.4\n';const offsets=[0];for(const[i,object]of objects.entries()){offsets.push(Buffer.byteLength(pdf));pdf+=`${i+1} 0 obj\n${object}\nendobj\n`;}
const xref=Buffer.byteLength(pdf);pdf+=`xref\n0 ${offsets.length}\n0000000000 65535 f \n${offsets.slice(1).map(v=>`${String(v).padStart(10,'0')} 00000 n \n`).join('')}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
const bytes=Buffer.from(pdf),form=new FormData();form.set('projectId',identity.projectId);form.set('threadId',identity.threadId);form.set('file',new Blob([bytes],{type:'application/pdf'}),'completion-verification.pdf');
const file=await(await request('/attachments',{method:'POST',body:form})).json();
if(file.extraction!=='text'||!file.text?.includes('Anywhere completion PDF budget 2500')||file.extractionInfo?.method!=='pdf')throw new Error('Actual HTTP PDF extraction failed');
const downloaded=Buffer.from(await(await request(`/attachments/${file.id}/file`)).arrayBuffer());
if(!bytes.equals(downloaded)||file.sha256!==createHash('sha256').update(downloaded).digest('hex'))throw new Error('Original bytes failed round trip');
const status=await(await request(`/context/index/status?projectId=${encodeURIComponent(identity.projectId)}`)).json();
const recall=await client.search({query:'手机上的验证回复 ANYWHERE_LIVE_MAGPIE_OK',projectId:identity.projectId,mode:'semantic',limit:12});
if(recall.semantic!=='ready'||!recall.hits.some(hit=>hit.item.text.includes('ANYWHERE_LIVE_MAGPIE_OK')))throw new Error('Semantic original recall failed');
const report={at:new Date().toISOString(),health,authenticated:principal.ownerId===file.ownerId,pdf:{id:file.id,method:file.extractionInfo.method,extractedExpectedText:true,originalRoundTrip:true},index:status,semantic:{ready:true,hitCount:recall.hits.length,originalReplyFound:true}};
await writeFile(outputPath,JSON.stringify(report,null,2)+'\n',{mode:0o600,flag:'wx'});console.log('Actual local HTTP extraction, original download and semantic recall passed');
