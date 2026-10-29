import test from 'node:test';
import assert from 'node:assert/strict';
import {startWorkerSupervisor} from './worker.js';
import {startMaintenance} from './maintenance.js';

test('pending inference never blocks run claims or social maintenance and owned stop aborts it',async()=>{
 const {startIndexSupervisor}=await import('./indexer.js');
 let entered!:()=>void;const indexing=new Promise<void>(r=>{entered=r;});let aborted=false;let active=0,maxActive=0;
 const indexer=startIndexSupervisor({async indexPending(limit,signal){assert.equal(limit,1);active++;maxActive=Math.max(maxActive,active);entered();await new Promise<void>((resolve)=>{signal!.addEventListener('abort',()=>{aborted=true;resolve();},{once:true});});active--;return 0;}},{intervalMs:2});
 await indexing;
 let runs=0,socials=0;let progressed!:()=>void;const progress=new Promise<void>(r=>{progressed=r;});
 const worker=startWorkerSupervisor({async recover(){return 0;},async tick(){runs++;if(runs&&socials)progressed();return false;}},{intervalMs:2});
 const maintenance=startMaintenance({async refreshArchive(){},async socials(){socials++;if(runs&&socials)progressed();}},{intervalMs:2});
 try{await Promise.race([progress,new Promise<void>((_,reject)=>setTimeout(()=>reject(new Error('Run/social progress blocked by inference')),1000))]);assert.ok(runs&&socials);}
 finally{await Promise.all([worker.stop(),maintenance.stop(),indexer.stop()]);}
 assert.equal(aborted,true);assert.equal(active,0);assert.equal(maxActive,1);
});
