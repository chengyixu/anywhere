import test from 'node:test';import assert from 'node:assert/strict';

test('maintenance refreshes central evidence before indexing and isolates unavailable social delivery',async()=>{
 const {startMaintenance}=await import('./maintenance.js');
 const events:string[]=[];let notify!:()=>void;const ready=new Promise<void>(r=>{notify=r;});
 const maintenance=startMaintenance({async refreshArchive(){events.push('archive');},async index(){events.push('index');},async socials(){events.push('social');notify();throw new Error('controlled unavailable');}},{intervalMs:5,onError(){events.push('error');}});
 await ready;await maintenance.stop();assert.deepEqual(events.slice(0,4),['archive','index','social','error']);const before=events.length;await new Promise(r=>setTimeout(r,10));assert.equal(events.length,before);
});
