import test from 'node:test';import assert from 'node:assert/strict';
import{AnywhereApi}from'../src/shared/api.js';

test('social QR API uses authenticated connection routes and does not put credentials in URLs',async()=>{
 const calls:Array<{url:string;body:unknown}>=[];
 const api=new AnywhereApi('https://core.test','private',async(input,init)=>{assert.equal(new Headers(init?.headers).get('authorization'),'Bearer private');const url=String(input);calls.push({url,body:init?.body?JSON.parse(String(init.body)):null});return Response.json(url.endsWith('/status')||url.endsWith('/reconnect')?{connectionId:'c',platform:'wechat',state:'disabled',capabilities:[]}:{loginId:'login',status:'wait',qrcodeUrl:'https://pair.test'});});
 assert.equal((await api.socialStatus('c')).state,'disabled');await api.reconnectSocial('c');assert.equal((await api.beginWeChat('c')).loginId,'login');await api.pollWeChat('c','login','123456');
 assert.deepEqual(calls.at(-1)?.body,{loginId:'login',verifyCode:'123456'});assert.ok(calls.every(call=>!call.url.includes('private')&&!call.url.includes('123456')));
});
