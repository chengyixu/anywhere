import test,{before,after} from 'node:test';import assert from 'node:assert/strict';
import{chromium,type Browser,type Page}from'@playwright/test';
import{createServer,type ViteDevServer}from'vite';
import{fileURLToPath}from'node:url';
import{ResourceSchema,type Resource}from'../../src/contracts/index.js';
import{AnywhereApi}from'../src/shared/api.js';

const connection=ResourceSchema.parse({id:'c',ownerId:'owner',kind:'social',name:'WeChat',enabled:false,revision:1,createdAt:'2026-10-14T00:00:00Z',updatedAt:'2026-10-14T00:00:00Z',config:{platform:'wechat',credentialRef:'WX_TOKEN',appId:'bot',clientVersion:'2.4.10'}});
const savedConnection:Resource={...connection,revision:2,config:{...connection.config,accountId:'paired-account',baseUrl:'https://ilinkai.weixin.qq.com'}};
const telegram:Resource={...connection,name:'Telegram',config:{platform:'telegram',credentialRef:'TG_LEGACY',outboundEnabled:false}};
let server:ViteDevServer;let browser:Browser;let origin:string;
before(async()=>{
 server=await createServer({configFile:fileURLToPath(new URL('../vite.config.ts',import.meta.url)),logLevel:'silent',server:{port:0,host:'127.0.0.1'},plugins:[{
  name:'social-controls-test',
  configureServer(vite){vite.middlewares.use('/social-controls-test',(_request,response)=>{response.setHeader('Content-Type','text/html');response.end('<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="/@id/virtual:social-controls-test"></script></body></html>');});},
  resolveId(id){if(id==='virtual:social-controls-test')return '\0social-controls-test';},
  load(id){if(id==='\0social-controls-test')return `import {createElement,useState} from 'react';import {createRoot} from 'react-dom/client';import {SocialConnection} from '/src/pages/SocialConnection.tsx';import {AnywhereApi} from '/src/shared/api.ts';const api=new AnywhereApi(location.origin,'test-token');function Harness(){const[saved,setSaved]=useState(null);const[visible,setVisible]=useState(true);const current=saved??(location.search.includes('telegram')?${JSON.stringify(telegram)}:${JSON.stringify(connection)});return createElement('div',null,visible&&createElement(SocialConnection,{api,resource:current,onSaved:setSaved}),createElement('output',{'data-testid':'saved-resource'},JSON.stringify(saved)),createElement('button',{onClick:()=>api.updateResource(current,{enabled:true}).then(setSaved)},'Enable current resource'),createElement('button',{onClick:()=>setVisible(false)},'Unmount connection'));}createRoot(document.getElementById('root')).render(createElement(Harness));`;},
 }]});
 await server.listen();origin=server.resolvedUrls!.local[0]!;browser=await chromium.launch({...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE?{executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE}:{})});
});
after(async()=>{await browser?.close();await server?.close();});

async function pairing(page:Page,options:{status?:string;refresh?:'error'|'missing'}={}){
 const calls:Array<{path:string;method:string;body:unknown}>=[];let refresh=options.refresh;
 await page.route('**/api/**',async route=>{const request=route.request();const url=new URL(request.url());assert.equal(request.headers().authorization,'Bearer test-token');calls.push({path:url.pathname+url.search,method:request.method(),body:request.postDataJSON()});
  if(url.pathname.endsWith('/login'))return route.fulfill({json:{loginId:'login',status:'wait',qrcodeUrl:'https://pair.test'}});
  if(url.pathname.endsWith('/poll'))return route.fulfill({json:{loginId:'login',status:options.status??'confirmed',accountId:'paired-account',baseUrl:'https://ilinkai.weixin.qq.com'}});
  if(url.pathname.endsWith('/cancel'))return route.fulfill({json:{ok:true}});
  if(url.pathname==='/api/resources'){if(refresh==='error')return route.fulfill({status:503,json:{error:{code:'refresh_unavailable',message:'Saved connection could not be loaded'}}});return route.fulfill({json:refresh==='missing'?[{...savedConnection,id:'other'}]:[{...savedConnection,id:'other'},savedConnection]});}
  if(url.pathname==='/api/resources/c'&&request.method()==='PATCH'){assert.deepEqual(request.postDataJSON(),{patch:{enabled:true},revision:2});return route.fulfill({json:{...savedConnection,enabled:true,revision:3}});}
  throw new Error(`Unexpected request ${request.method()} ${url.pathname}`);
 });
 await page.goto(`${origin}social-controls-test`);await page.getByRole('button',{name:'Manage connection WeChat'}).click();await page.getByRole('button',{name:'Start WeChat login'}).click();await page.getByRole('button',{name:'Check pairing'}).click();
 return{calls,recover(){refresh=undefined;}};
}

test('WeChat shows a scannable QR and cancels private pairing state on close',async()=>{
 const page=await browser.newPage();const calls:string[]=[];try{
  await page.route('**/api/**',route=>{const path=new URL(route.request().url()).pathname;calls.push(path);if(path.endsWith('/login'))return route.fulfill({json:{loginId:'private-login',status:'wait',qrcodeUrl:'https://pair.test/private-qr'}});if(path.endsWith('/cancel'))return route.fulfill({json:{ok:true}});if(path.endsWith('/poll'))return route.fulfill({json:{loginId:'private-login',status:'wait'}});throw new Error(path);});
  await page.goto(`${origin}social-controls-test`);await page.getByRole('button',{name:'Manage connection WeChat'}).click();await page.getByRole('button',{name:'Start WeChat login'}).click();
  const qr=page.getByRole('img',{name:'WeChat pairing QR code'});await qr.waitFor();assert.match((await qr.getAttribute('src'))!,/^data:image\/png;base64,/);assert.equal(await qr.evaluate(img=>(img as HTMLImageElement).naturalWidth>100),true);
  assert.equal((await page.content()).includes('https://pair.test/private-qr'),false);assert.equal(await page.getByRole('link',{name:'Open WeChat pairing'}).count(),0);
  await page.getByRole('button',{name:'Close dialog'}).click();await page.waitForFunction(()=>document.querySelector('dialog')===null);await page.getByRole('button',{name:'Manage connection WeChat'}).click();
  assert.equal(await page.getByRole('img').count(),0);assert.equal(await page.getByText('Pairing status: wait',{exact:true}).count(),0);await page.waitForFunction(()=>true);assert.ok(calls.includes('/api/socials/c/wechat/cancel'));
 }finally{await page.close();}
});

for(const dispose of ['close','unmount'] as const)for(const phase of ['begin','poll','refresh'] as const)test(`${dispose} WeChat ignores a late ${phase} response`,async()=>{
 const page=await browser.newPage();let release!:()=>void;let entered!:()=>void;const blocked=new Promise<void>(resolve=>{release=resolve;});const started=new Promise<void>(resolve=>{entered=resolve;});const calls:string[]=[];
 try{
  await page.route('**/api/**',async route=>{const path=new URL(route.request().url()).pathname;calls.push(path);const hold=(phase==='begin'&&path.endsWith('/login'))||(phase==='poll'&&path.endsWith('/poll'))||(phase==='refresh'&&path==='/api/resources');if(hold){entered();await blocked;}
   if(path.endsWith('/login'))return route.fulfill({json:{loginId:'late-login',status:'wait',qrcodeUrl:'https://pair.test/private-qr'}});if(path.endsWith('/poll'))return route.fulfill({json:{loginId:'late-login',status:'confirmed',accountId:'paired-account',scannerId:'scanner-7'}});if(path.endsWith('/cancel'))return route.fulfill({json:{ok:true}});if(path==='/api/resources')return route.fulfill({json:[savedConnection]});throw new Error(path);
  });
  await page.goto(`${origin}social-controls-test`);await page.getByRole('button',{name:'Manage connection WeChat'}).click();await page.getByRole('button',{name:'Start WeChat login'}).click();if(phase!=='begin')await page.getByRole('button',{name:'Check pairing'}).click();await started;
  if(dispose==='close')await page.getByRole('button',{name:'Close dialog'}).click();else await page.getByRole('button',{name:'Unmount connection'}).evaluate(button=>(button as HTMLButtonElement).click());
  const response=page.waitForResponse(response=>phase==='begin'?response.url().endsWith('/login'):phase==='poll'?response.url().endsWith('/poll'):new URL(response.url()).pathname==='/api/resources');
  const cancelled=phase==='begin'?page.waitForResponse('**/wechat/cancel'):undefined;release();await response;await cancelled;
  if(dispose==='close'){await page.getByRole('button',{name:'Manage connection WeChat'}).click();assert.equal(await page.locator('p[role="status"]').innerText(),'Not checked');}
  assert.equal(await page.getByRole('img').count(),0);assert.equal(await page.getByTestId('saved-resource').innerText(),'null');
  if(phase!=='refresh')assert.equal(calls.includes('/api/resources'),false);assert.ok(calls.includes('/api/socials/c/wechat/cancel'));
 }finally{release?.();await page.close();}
});

test('Telegram password is cleared on submit, sends in protected body, and applies only the authoritative saved resource',async()=>{
 const page=await browser.newPage();let release!:()=>void;let entered!:()=>void;const blocked=new Promise<void>(resolve=>{release=resolve;});const started=new Promise<void>(resolve=>{entered=resolve;});const calls:Array<{url:string;body:unknown}>=[];const saved:Resource={...telegram,revision:2,config:{...telegram.config,credentialRef:'TG_ROTATED',accountId:'12345'}};
 try{
  await page.route('**/api/**',async route=>{const request=route.request();calls.push({url:request.url(),body:request.postDataJSON()});assert.equal(request.headers().authorization,'Bearer test-token');assert.equal(new URL(request.url()).pathname,'/api/socials/c/telegram/credential');assert.equal(request.method(),'POST');assert.deepEqual(request.postDataJSON(),{token:'12345:controlled_secret'});entered();await blocked;return route.fulfill({json:saved});});
  await page.goto(`${origin}social-controls-test?telegram`);await page.getByRole('button',{name:'Manage connection Telegram'}).click();const input=page.getByLabel('Telegram bot token',{exact:true});assert.equal(await input.getAttribute('type'),'password');await input.fill('12345:controlled_secret');await page.getByRole('button',{name:'Save credential',exact:true}).click();await started;assert.equal(await input.inputValue(),'');release();
  await page.waitForFunction(()=>JSON.parse(document.querySelector('[data-testid="saved-resource"]')!.textContent!)?.revision===2);assert.deepEqual(JSON.parse(await page.getByTestId('saved-resource').innerText()),saved);assert.ok(calls.every(call=>!call.url.includes('controlled_secret')));assert.equal((await page.content()).includes('controlled_secret'),false);assert.equal(await page.getByRole('button',{name:'Reconnect',exact:true}).isDisabled(),true);
 }finally{release?.();await page.close();}
});

for(const dispose of ['close','unmount'] as const)test(`${dispose} Telegram clears an unsaved token and ignores a late credential save`,async()=>{
 const page=await browser.newPage();let release!:()=>void;let entered!:()=>void;const blocked=new Promise<void>(resolve=>{release=resolve;});const started=new Promise<void>(resolve=>{entered=resolve;});
 try{
  await page.route('**/api/**',async route=>{entered();await blocked;return route.fulfill({json:{...telegram,revision:2,config:{...telegram.config,accountId:'12345'}}});});
  await page.goto(`${origin}social-controls-test?telegram`);await page.getByRole('button',{name:'Manage connection Telegram'}).click();await page.getByLabel('Telegram bot token',{exact:true}).fill('12345:controlled_secret');
  await page.getByRole('button',{name:'Close dialog'}).click();await page.getByRole('button',{name:'Manage connection Telegram'}).click();assert.equal(await page.getByLabel('Telegram bot token',{exact:true}).inputValue(),'');
  await page.getByLabel('Telegram bot token',{exact:true}).fill('12345:controlled_secret');await page.getByRole('button',{name:'Save credential',exact:true}).click();await started;
  if(dispose==='close')await page.getByRole('button',{name:'Close dialog'}).click();else await page.getByRole('button',{name:'Unmount connection'}).evaluate(button=>(button as HTMLButtonElement).click());
  const response=page.waitForResponse('**/telegram/credential');release();await response;
  if(dispose==='close'){await page.getByRole('button',{name:'Manage connection Telegram'}).click();assert.equal(await page.getByLabel('Telegram bot token',{exact:true}).inputValue(),'');}
  assert.equal(await page.getByTestId('saved-resource').innerText(),'null');
 }finally{release?.();await page.close();}
});

test('Telegram failures hide reflected credentials and leave the current revision unchanged',async()=>{
 const page=await browser.newPage();let calls=0;try{
  await page.route('**/api/**',route=>{calls++;return route.fulfill({status:503,json:{error:{code:'CREDENTIAL_SETUP_FAILED',message:'upstream reflected 12345:controlled_secret'}}});});
  await page.goto(`${origin}social-controls-test?telegram`);await page.getByRole('button',{name:'Manage connection Telegram'}).click();await page.getByLabel('Telegram bot token',{exact:true}).fill('12345:controlled_secret');await page.getByRole('button',{name:'Save credential',exact:true}).click();
  await page.getByRole('alert').waitFor();assert.equal(await page.getByLabel('Telegram bot token',{exact:true}).inputValue(),'');assert.equal((await page.content()).includes('controlled_secret'),false);assert.equal(await page.getByTestId('saved-resource').innerText(),'null');assert.equal(calls,1);
 }finally{await page.close();}
});

test('reopening while an older WeChat begin finishes preserves and polls only the new session',async()=>{
 const page=await browser.newPage();let release!:()=>void;let entered!:()=>void;let begins=0;const cancelled:string[]=[];const polled:string[]=[];
 const blocked=new Promise<void>(resolve=>{release=resolve;});const started=new Promise<void>(resolve=>{entered=resolve;});
 try{
  await page.route('**/api/**',async route=>{const request=route.request();const path=new URL(request.url()).pathname;
   if(path.endsWith('/login')){const count=++begins;if(count===1){entered();await blocked;}return route.fulfill({json:{loginId:count===1?'old':'new',status:'wait',qrcodeUrl:`https://pair.test/${count}`}});}
   if(path.endsWith('/cancel')){cancelled.push(request.postDataJSON().loginId);return route.fulfill({json:{ok:true}});}
   if(path.endsWith('/poll')){polled.push(request.postDataJSON().loginId);return route.fulfill({json:{loginId:'new',status:'scaned'}});}
   throw new Error(path);
  });
  await page.goto(`${origin}social-controls-test`);await page.getByRole('button',{name:'Manage connection WeChat'}).click();await page.getByRole('button',{name:'Start WeChat login'}).click();await started;await page.getByRole('button',{name:'Close dialog'}).click();
  await page.getByRole('button',{name:'Manage connection WeChat'}).click();await page.getByRole('button',{name:'Start WeChat login'}).click();const qr=page.getByRole('img',{name:'WeChat pairing QR code'});await qr.waitFor();const newImage=await qr.getAttribute('src');
  const cancellation=page.waitForResponse('**/wechat/cancel');release();await cancellation;assert.deepEqual(cancelled,['old']);assert.equal(await qr.getAttribute('src'),newImage);
  await page.getByRole('button',{name:'Check pairing'}).click();await page.getByText('Pairing status: scaned',{exact:true}).waitFor();assert.deepEqual(polled,['new']);assert.equal(await page.getByTestId('saved-resource').innerText(),'null');
 }finally{release?.();await page.close();}
});

test('social credential and QR APIs use authenticated bodies without secrets in URLs',async()=>{
 const calls:Array<{url:string;method:string;body:unknown}>=[];
 const api=new AnywhereApi('https://core.test','private',async(input,init)=>{assert.equal(new Headers(init?.headers).get('authorization'),'Bearer private');const url=String(input);calls.push({url,method:init?.method??'GET',body:init?.body?JSON.parse(String(init.body)):null});return Response.json(url.endsWith('/status')||url.endsWith('/reconnect')?{connectionId:'c',platform:'wechat',state:'disabled',capabilities:[]}:url.endsWith('/credential')?telegram:url.endsWith('/cancel')?{ok:true}:{loginId:'login',status:'wait',qrcodeUrl:'https://pair.test'});});
 assert.equal((await api.socialStatus('c')).state,'disabled');await api.reconnectSocial('c');assert.equal((await api.beginWeChat('c')).loginId,'login');await api.pollWeChat('c','login','123456');
 assert.deepEqual(calls.at(-1)?.body,{loginId:'login',verifyCode:'123456'});await api.saveTelegramCredential('c','12345:controlled_secret');assert.deepEqual(calls.at(-1),{url:'https://core.test/api/socials/c/telegram/credential',method:'POST',body:{token:'12345:controlled_secret'}});
 await api.cancelWeChat('c','private-login');assert.deepEqual(calls.at(-1),{url:'https://core.test/api/socials/c/wechat/cancel',method:'POST',body:{loginId:'private-login'}});
 assert.ok(calls.every(call=>!call.url.includes('private')&&!call.url.includes('123456')&&!call.url.includes('controlled_secret')));
});

test('confirmed pairing refreshes the saved connection revision without enabling polling or outbound',async()=>{
 const page=await browser.newPage();try{const{calls}=await pairing(page);
  await page.waitForFunction(()=>JSON.parse(document.querySelector('[data-testid="saved-resource"]')!.textContent!)?.revision===2,{},{timeout:2500});
  assert.deepEqual(JSON.parse(await page.getByTestId('saved-resource').innerText()),savedConnection);
  assert.equal(await page.getByRole('button',{name:'Reconnect',exact:true}).isDisabled(),true);
  assert.equal(await page.locator('p[role="status"]').innerText(),'confirmed');assert.match(await page.getByText('Account saved securely.').innerText(),/Enable the connection/);
  assert.deepEqual(calls.map(call=>call.path),['/api/socials/c/wechat/login','/api/socials/c/wechat/poll','/api/resources?kind=social']);
  await page.getByRole('button',{name:'Close dialog'}).click();await page.getByRole('button',{name:'Enable current resource'}).click();
  await page.waitForFunction(()=>JSON.parse(document.querySelector('[data-testid="saved-resource"]')!.textContent!)?.revision===3);
 }finally{await page.close();}
});

for(const refresh of ['error','missing'] as const)test(`confirmed pairing exposes ${refresh} resource refresh and allows retry`,async()=>{
 const page=await browser.newPage();try{const{calls,recover}=await pairing(page,{refresh});
  await page.getByRole('alert').waitFor({timeout:2500});assert.match(await page.getByRole('alert').innerText(),refresh==='error'?/refresh_unavailable/:/connection.*unavailable/i);
  assert.equal(await page.getByTestId('saved-resource').innerText(),'null');assert.equal(await page.getByRole('button',{name:'Reconnect',exact:true}).isDisabled(),true);
  recover();await page.getByRole('button',{name:'Refresh saved connection'}).click();
  await page.waitForFunction(()=>JSON.parse(document.querySelector('[data-testid="saved-resource"]')!.textContent!)?.revision===2);
  assert.equal(await page.getByRole('alert').count(),0);assert.equal(calls.filter(call=>call.path.endsWith('/poll')).length,1);
 }finally{await page.close();}
});

test('unconfirmed pairing leaves the current resource unchanged',async()=>{
 const page=await browser.newPage();try{const{calls}=await pairing(page,{status:'scaned'});
  await page.getByText('Pairing status: scaned',{exact:true}).waitFor();
  assert.equal(await page.getByTestId('saved-resource').innerText(),'null');assert.equal(calls.filter(call=>call.path.startsWith('/api/resources')).length,0);
  assert.equal(await page.getByRole('button',{name:'Reconnect',exact:true}).isDisabled(),true);
 }finally{await page.close();}
});
