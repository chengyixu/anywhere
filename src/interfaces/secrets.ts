import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import {AppError} from '../domain/ports.js';

const secretNames=['ANYWHERE_DATABASE_URL','ANYWHERE_BOOTSTRAP_TOKEN','ANYWHERE_CHANNEL_KEY','MAGPIE_API_KEY','MAGPIE_ADMIN_KEY','GEMMA_API_KEY','TELEGRAM_BOT_TOKEN'] as const;

/** Explicit server secrets only. Never discover provider credentials from host configuration. */
export async function loadServerEnvironment(env:NodeJS.ProcessEnv):Promise<NodeJS.ProcessEnv>{
 const result={...env};
 for(const name of secretNames){
  const path=env[`${name}_FILE`];if(!path)continue;
  if(env[name]?.trim())throw new AppError('INVALID_SECRET_FILE',`Choose either ${name} or its protected file`);
  let handle;
  try{
   handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
   const stat=await handle.stat();
   if(!stat.isFile()||stat.uid!==process.getuid?.()||(stat.mode&0o077)!==0||stat.size>65536)throw new Error();
   // Bounded read also handles a file that grows after stat().
   const buffer=Buffer.alloc(65537);let bytes=0;
   while(bytes<buffer.length){const read=await handle.read(buffer,bytes,buffer.length-bytes,null);if(!read.bytesRead)break;bytes+=read.bytesRead;}
   const value=buffer.subarray(0,bytes).toString('utf8').trim();
   if(bytes>65536||!value||/[\r\n\x00]/.test(value))throw new Error();
   result[name]=value;
  }catch{throw new AppError('INVALID_SECRET_FILE',`Cannot read ${name} from a private current-user regular file`);}
  finally{await handle?.close();}
 }
 return result;
}
