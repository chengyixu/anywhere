import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import type { ArchivePart, SessionBinding } from '../../contracts/index.js';
import { MagpieArchiveReader, normalizeMagpieTranscript } from './archive.js';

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
test('part identity survives unrelated prefix edits and rolling while identical repeats remain distinct', () => {
  const prefix:ArchivePart={role:'user',text:'earlier note'};
  const repeat:ArchivePart={role:'user',kind:'text',text:'repeat'};
  const tail:ArchivePart={role:'assistant',text:'retained answer'};
  const parts=[prefix,repeat,tail,repeat];
  const read=(parts:ArchivePart[],captured=1)=>normalizeMagpieTranscript({source:'gateway',cut:false,captured,parts},binding);
  const first=read(parts), ids=first.map(item=>item.archiveId);
  assert.equal(new Set(ids).size,4);
  assert.deepEqual(read([...parts,{role:'system',text:'appended'},repeat],2).slice(0,4).map(item=>item.archiveId),ids);
  assert.notEqual(read([...parts,repeat])[4]?.archiveId,ids[1]);
  assert.notEqual(read([...parts,repeat])[4]?.archiveId,ids[3]);
  for(const nextPrefix of [[{...prefix,text:'edited earlier note'}],[],[{role:'system' as const,text:'inserted'},prefix]]){
    const next=read([...nextPrefix,...parts.slice(1)],3);
    assert.deepEqual(next.slice(nextPrefix.length).map(item=>item.archiveId),ids.slice(1));
  }
});

test('derived identity scopes owner, source, agent and gateway session and preserves every part field', () => {
  const part:ArchivePart={role:'tool',kind:'tool_result',name:'search',text:'retained result',cut:0};
  const read=(part:ArchivePart,scope=binding)=>normalizeMagpieTranscript({source:'gateway',parts:[part]},scope)[0]!;
  const first=read(part);
  for(const scope of [{ownerId:'other-owner'},{sourceId:'other-source'},{agent:'other-agent'},{gatewaySessionId:'other-session'}]){
    assert.notEqual(read(part,{...binding,...scope}).archiveId,first.archiveId);
  }
  for(const change of [{role:'assistant' as const},{kind:'text'},{name:'fetch'},{text:'changed result'},{cut:1}]){
    const next={...part,...change}, exchange=read(next);
    assert.notEqual(exchange.archiveId,first.archiveId);
    assert.deepEqual([...exchange.input,...exchange.output],[next]);
  }
  for(const field of ['kind','name','cut'] as const){
    const next={...part};delete next[field];
    assert.notEqual(read(next).archiveId,first.archiveId);
  }
});

test('snapshot occurrence provenance exposes repeat ambiguity without claiming original event identity or time', () => {
  const part:ArchivePart={role:'user',text:'repeat',cut:3};
  const exchanges=normalizeMagpieTranscript({source:'gateway',captured:2,cut:true,parts:[part,{role:'assistant',text:'between'},part]},binding,{transport:'ssh_admin_api'});
  for(const [index,exchange] of exchanges.entries()){
    assert.match(exchange.archiveId,/^magpie-snapshot-v2:/);
    assert.equal(exchange.metadata.identityKind,'derived_snapshot_part_content');
    assert.equal(exchange.metadata.ordinal,index===2?1:0);
    assert.equal(exchange.metadata.ordinalKind,'identical_part_occurrence_in_snapshot');
    assert.equal(exchange.metadata.eventIdentity,'unknown');
    assert.equal(exchange.metadata.repeatedPartIdentity,'ambiguous_across_snapshots');
    assert.equal(exchange.metadata.timestampKind,'observed');
    assert.equal(exchange.metadata.timestampSource,'reader_observation');
    assert.equal(exchange.metadata.observedAt,exchange.occurredAt);
    assert.equal(exchange.metadata.occurrenceTime,'unknown');
    assert.equal(exchange.metadata.completeness,'bounded_snapshot');
    assert.equal(exchange.metadata.retention,'bounded');
    assert.equal(exchange.metadata.upstreamRetention,'rolling');
    assert.equal(exchange.metadata.retainedEvidence,true);
    assert.equal(exchange.metadata.captured,2);
    assert.equal(exchange.metadata.transport,'ssh_admin_api');
    assert.equal(exchange.cut,true);
  }
  assert.equal(exchanges[0]?.input[0]?.cut,3);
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
