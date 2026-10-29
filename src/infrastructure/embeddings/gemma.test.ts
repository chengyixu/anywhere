import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createServer} from 'node:http';
import {GemmaEmbeddings} from './gemma.js';
test('Gemma HTTP batches with purpose prompts, exact model, validates and normalizes vectors',async()=>{
 let vector=[3,4];const seen:unknown[]=[];
 const server=createServer(async(req,res)=>{let body='';for await(const c of req)body+=c;if(req.url==='/tokenize'){res.end(JSON.stringify({tokens:[2,100,1]}));return;}seen.push(JSON.parse(body));res.end(JSON.stringify({model:'embeddinggemma-pinned',data:[{index:0,embedding:vector}]}));});
 await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
 try{const a=server.address();assert.ok(a&&typeof a!=='string');const model=new GemmaEmbeddings({endpoint:`http://127.0.0.1:${a.port}/v1/embeddings`,model:'embeddinggemma-pinned',dimensions:2});
 assert.deepEqual(await model.embed(['hello'],'query'),[[0.6,0.8]]);assert.deepEqual(seen[0],{model:'embeddinggemma-pinned',input:['task: search result | query: hello'],dimensions:2,encoding_format:'float'});
 await model.embed(['doc'],'document');assert.deepEqual(seen[1],{model:'embeddinggemma-pinned',input:['title: none | text: doc'],dimensions:2,encoding_format:'float'});
 vector=[0,0];await assert.rejects(model.embed(['x'],'query'),/invalid norm/);
 vector=[1];await assert.rejects(model.embed(['x'],'query'),/dimension/);
 }finally{await new Promise<void>((r,j)=>server.close(e=>e?j(e):r()));}
});
test('Gemma requires explicit model, endpoint and dimension',()=>{assert.throws(()=>new GemmaEmbeddings({endpoint:'',model:'',dimensions:0}),/configured/);});
