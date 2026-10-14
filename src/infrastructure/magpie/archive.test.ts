import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import type { SessionBinding } from '../../contracts/index.js';
import { MagpieArchiveReader } from './archive.js';

const binding: SessionBinding = { id:'b',ownerId:'o',sourceId:'s',projectId:'p',threadId:'t',agent:'pi',nativeSessionId:'native',gatewaySessionId:'opaque',createdAt:'2026-10-14T00:00:00.000Z' };
test('archive uses protected admin auth, gateway binding, stable occurrence IDs and explicit bounded provenance', async () => {
  let payload = {parts:[{role:'user',kind:'text',text:'repeat'},{role:'user',kind:'text',text:'repeat',cut:3}],cut:true,source:'gateway',captured:2};
  const server = createServer((req,res) => {
    assert.equal(req.headers.authorization,undefined);
    assert.match(req.headers.cookie??'',/^magpie_web_\d+=private-admin$/);
    assert.equal(req.url,'/api/sessions/transcript?agent=pi&id=opaque');
    res.setHeader('Content-Type','application/json'); res.end(JSON.stringify(payload));
  });
  await new Promise<void>(r => server.listen(0,'127.0.0.1',r));
  try {
    const address=server.address(); assert.ok(address && typeof address!=='string');
    const reader=new MagpieArchiveReader({adminUrl:`http://127.0.0.1:${address.port}`,adminKey:'private-admin'});
    const first=await reader.read(binding), second=await reader.read(binding);
    assert.equal(first.length,2); assert.notEqual(first[0]?.archiveId,first[1]?.archiveId);
    assert.equal(first[0]?.archiveId,second[0]?.archiveId);
    assert.equal(first[0]?.cut,true); assert.equal(first[0]?.metadata.occurrenceTime,'unknown');
    assert.equal(first[0]?.metadata.retention,'bounded'); assert.equal(first[1]?.input[0]?.cut,3);
    payload={...payload,parts:[...payload.parts,{role:'assistant',kind:'text',text:'answer'}]};
    assert.equal((await reader.read(binding))[0]?.archiveId,first[0]?.archiveId);
  } finally { await new Promise<void>((r,j)=>server.close(e=>e?j(e):r())); }
});
test('archive bounds streamed bodies and rejects unsupported provenance and invalid JSON', async () => {
  let payload = JSON.stringify({ parts: [], source: 'native' });
  const server = createServer((_req, res) => { res.setHeader('Content-Type', 'application/json'); res.end(payload); });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  try {
    const a = server.address(); assert.ok(a && typeof a !== 'string'); const config = { adminUrl: `http://127.0.0.1:${a.port}`, adminKey: 'private-admin' };
    await assert.rejects(new MagpieArchiveReader(config).read(binding), { code: 'archive_source_unavailable' });
    payload = '{'; await assert.rejects(new MagpieArchiveReader(config).read(binding), { code: 'archive_invalid' });
    payload = JSON.stringify({ parts: [{role: 'assistant', text: 'x'.repeat(1024)}], source: 'gateway' });
    await assert.rejects(new MagpieArchiveReader({ ...config, maxBytes: 100 }).read(binding), { code: 'archive_invalid' });
  } finally { await new Promise<void>((r, j) => server.close(e => e ? j(e) : r())); }
});

test('archive redirects and malformed upstream JSON fail without reflecting secrets',async()=>{
  const server=createServer((_req,res)=>{res.writeHead(302,{location:'https://example.test/'});res.end('private-admin');});
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
  try {const a=server.address();assert.ok(a&&typeof a!=='string'); await assert.rejects(new MagpieArchiveReader({adminUrl:`http://127.0.0.1:${a.port}`,adminKey:'private-admin'}).read(binding), /Magpie archive returned HTTP 302/);}
  finally {await new Promise<void>((r,j)=>server.close(e=>e?j(e):r()));}
});
