import test from'node:test';import assert from'node:assert/strict';

test('API authentication carries the active token grant ID into durable run admission',async()=>{
 const{createApp}=await import('./app.js');const principal={ownerId:'o',subjectId:'phone',admin:false,projectIds:['p'],grantId:'grant-1'};let seen:unknown;
 const store={async authenticate(){return principal;}} as unknown as import('../domain/ports.js').Store;
 const service={async health(){return{status:'degraded',version:'test',database:'ready',agent:'unconfigured',archive:'unconfigured',embeddings:'unconfigured'};},async syncArchive(){return{imported:0,bindings:0,errors:[]};},async search(){return{hits:[],semantic:'unavailable'};},async createRun(p:unknown,input:unknown){seen=p;return{...input as object,id:'r',ownerId:'o',output:'',state:'queued',createdAt:'2026-10-14T00:00:00.000Z',updatedAt:'2026-10-14T00:00:00.000Z'};},async cancelRun(){throw new Error('not used');}} as unknown as import('./app.js').ApiService;
 const response=await createApp({store,service}).request('/api/runs',{method:'POST',headers:{authorization:'Bearer token','content-type':'application/json'},body:JSON.stringify({projectId:'p',threadId:'t',requestId:'req',input:'private'})});assert.equal(response.status,202);assert.deepEqual(seen,principal);
});
