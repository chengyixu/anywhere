import test from 'node:test';import assert from 'node:assert/strict';

test('owner simulation validates selected input without inference, dispatch or persistence side effects',async()=>{
 const{simulateOwner,ownerContract}=await import('./simulation.js');
 const contract=ownerContract();assert.equal(contract.owner,'anywhere');assert.equal(contract.version,1);
 const result=simulateOwner({operation:'run',input:{projectId:'p',threadId:'t',requestId:'r',input:'idea',mode:'discuss'}});
 assert.equal(result.valid,true);assert.equal(result.effects,'none');assert.equal(result.operation,'run');
 assert.equal(simulateOwner({operation:'run',input:{projectId:'p',threadId:'t',requestId:'r',input:'work',mode:'work'}}).valid,true);
 assert.equal(simulateOwner({operation:'run',input:{projectId:'p',threadId:'t',requestId:'r',input:'attach',mode:'attach'}}).valid,false);
 const patch=simulateOwner({operation:'resource.patch',input:{patch:{name:'Renamed'},revision:2}});
 assert.deepEqual(patch.normalized,{patch:{name:'Renamed'},revision:2});
});
