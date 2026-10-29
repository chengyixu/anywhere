import {useEffect,useRef,useState} from 'react';
import {z} from 'zod';
import {toDataURL} from 'qrcode';
import {TelegramCredentialInputSchema,WeChatLoginSchema,type Resource} from '../../../src/contracts/index.js';
import {AnywhereApi,errorMessage} from '../shared/api.js';
import {Dialog,Field,Notice} from '../ui.js';

type Login=z.infer<typeof WeChatLoginSchema>;
type Props={api:AnywhereApi;resource:Resource;onSaved:(resource:Resource)=>void};

export function SocialConnection(props:Props){
 const[open,setOpen]=useState(false);
 return <><button className="quiet" onClick={()=>setOpen(true)} aria-label={`Manage connection ${props.resource.name}`}>Connection</button>{open&&<ConnectionDialog key={props.resource.id} {...props} onClose={()=>setOpen(false)}/>}</>;
}

function ConnectionDialog({api,resource,onSaved,onClose}:Props&{onClose:()=>void}){
 const[status,setStatus]=useState('Not checked');const[error,setError]=useState('');const[busy,setBusy]=useState(false);
 const[login,setLogin]=useState<Login|null>(null);const[qr,setQr]=useState('');const[code,setCode]=useState('');
 const[token,setToken]=useState('');const[refreshPending,setRefreshPending]=useState(false);
 const active=useRef(true);const working=useRef(false);const loginId=useRef<string|null>(null);
 function cancel(id:string){void api.cancelWeChat(resource.id,id).catch(()=>{/* Closing still clears local private state if the server is unreachable. */});}
 function clearPairing(){const id=loginId.current;loginId.current=null;if(id)cancel(id);}
 useEffect(()=>{active.current=true;return()=>{active.current=false;clearPairing();};},[api,resource.id]);
 function close(){active.current=false;clearPairing();setToken('');setCode('');setLogin(null);setQr('');onClose();}
 async function refreshSaved(){
  const saved=(await api.resources('social')).find(value=>value.id===resource.id);
  if(!active.current)return;
  if(!saved)throw new Error('Saved connection is unavailable. Refresh the connection before editing it.');
  onSaved(saved);setRefreshPending(false);
 }
 async function action(kind:'status'|'reconnect'|'login'|'poll'|'refresh'|'credential'){
  if(working.current)return;working.current=true;setBusy(true);setError('');
  try{
   if(kind==='credential'){
    const submitted=token;setToken('');
    if(!TelegramCredentialInputSchema.safeParse({token:submitted}).success)throw new Error('Enter a valid Telegram bot token.');
    const saved=await api.saveTelegramCredential(resource.id,submitted);
    if(!active.current)return;onSaved(saved);setStatus('Credential saved securely');
   }else if(kind==='status'||kind==='reconnect'){
    const result=kind==='status'?await api.socialStatus(resource.id):await api.reconnectSocial(resource.id);
    if(active.current)setStatus(`${result.state}${result.code?` · ${result.code}`:''}`);
   }else if(kind==='refresh'){
    await refreshSaved();
   }else{
    if(kind==='login'){clearPairing();setLogin(null);setQr('');setCode('');setRefreshPending(false);}
    const submittedCode=code;if(kind==='poll')setCode('');
    const result=kind==='login'?await api.beginWeChat(resource.id):await api.pollWeChat(resource.id,loginId.current!,submittedCode||undefined);
    if(!active.current){if(kind==='login')cancel(result.loginId);return;}
    loginId.current=result.loginId;setLogin(result);setStatus(result.status);
    if(result.status==='confirmed'){
     setQr('');setRefreshPending(true);await refreshSaved();
    }else if(['expired','verify_code_blocked','binded_redirect'].includes(result.status)){
     setQr('');
    }else if(result.qrcodeUrl){
     const image=await toDataURL(result.qrcodeUrl,{width:280,margin:4,errorCorrectionLevel:'M'});
     if(active.current)setQr(image);
    }
   }
  }catch(cause){if(active.current)setError(kind==='credential'?'Telegram credential could not be saved. Check the token and try again.':errorMessage(cause));}
  finally{if(active.current){working.current=false;setBusy(false);}}
 }
 return <Dialog title={`${resource.name} connection`} onClose={close}><div className="editor-form">
  <p role="status">{status}</p><p>Account login and conversation access are separate. Approve the sender and conversation after connecting the account.</p>
  {error&&<Notice error>{error}</Notice>}
  <div className="resource-actions"><button disabled={busy} onClick={()=>void action('status')}>Check status</button><button disabled={busy||!resource.enabled} onClick={()=>void action('reconnect')}>Reconnect</button>{resource.config.platform==='wechat'&&<button disabled={busy} onClick={()=>void action('login')}>Start WeChat login</button>}</div>
  {login&&<><p>Pairing status: {login.status}</p>{qr&&<><img src={qr} alt="WeChat pairing QR code" width="280" height="280" style={{maxWidth:'100%',height:'auto'}}/><p>Scan with WeChat. This private pairing code expires and is cleared when you close this dialog.</p></>}
   {login.status==='need_verifycode'&&<Field label="WeChat verification code"><input inputMode="numeric" autoComplete="off" value={code} disabled={busy} onChange={event=>setCode(event.target.value)}/></Field>}
   {!['confirmed','expired','verify_code_blocked','binded_redirect'].includes(login.status)&&<button disabled={busy} onClick={()=>void action('poll')}>Check pairing</button>}
   {login.status==='confirmed'&&<><Notice>Account saved securely. Enable the connection and approve its sender/thread binding to begin conversation.</Notice>{refreshPending&&<button disabled={busy} onClick={()=>void action('refresh')}>Refresh saved connection</button>}</>}
  </>}
  {resource.config.platform==='telegram'&&<form autoComplete="off" onSubmit={event=>{event.preventDefault();void action('credential');}}>
   <Field label="Telegram bot token" help="The token is sent only to the protected core credential endpoint and is cleared on submit or close."><input type="password" autoComplete="new-password" spellCheck={false} value={token} disabled={busy||resource.enabled} onChange={event=>setToken(event.target.value)}/></Field>
   {resource.enabled&&<p>Disable the connection before saving a credential.</p>}
   <button type="submit" disabled={busy||resource.enabled||!token.trim()}>Save credential</button>
   <p>Saving verifies the bot identity and stores its credential securely. Enable intake and outbound delivery separately. This check never sends a test message.</p>
  </form>}
 </div></Dialog>;
}
