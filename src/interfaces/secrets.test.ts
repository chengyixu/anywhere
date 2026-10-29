import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,chmod,symlink,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

test('server reads only explicit private secret files without changing its caller environment',async()=>{
 const {loadServerEnvironment}=await import('./secrets.js');
 const root=await mkdtemp(join(tmpdir(),'anywhere-secrets-'));
 try{
  const file=join(root,'key');await writeFile(file,'private-configured-key\n',{mode:0o600});
  const env={MAGPIE_API_KEY_FILE:file,ANYWHERE_DATABASE_URL:'postgresql://localhost/anywhere',OPENAI_API_KEY_FILE:'/not-read',MAGPIE_MODEL:'selected'};
  const loaded=await loadServerEnvironment(env);
  assert.equal(loaded.MAGPIE_API_KEY,'private-configured-key');assert.equal(loaded.MAGPIE_MODEL,'selected');
  assert.equal(loaded.OPENAI_API_KEY,undefined);assert.equal('MAGPIE_API_KEY' in env,false);
  await assert.rejects(loadServerEnvironment({...env,MAGPIE_API_KEY:'another-key'}),{code:'INVALID_SECRET_FILE'});
 }finally{await rm(root,{recursive:true,force:true});}
});

test('server rejects symlinks, public files, empty and oversized secrets with safe errors',async()=>{
 const {loadServerEnvironment}=await import('./secrets.js');
 const root=await mkdtemp(join(tmpdir(),'anywhere-secrets-'));
 try{
  const file=join(root,'key'),link=join(root,'link');await writeFile(file,'private-secret-do-not-reflect',{mode:0o600});await symlink(file,link);
  await assert.rejects(loadServerEnvironment({MAGPIE_API_KEY_FILE:link}),error=>error instanceof Error&&'code' in error&&error.code==='INVALID_SECRET_FILE'&&!error.message.includes('private-secret'));
  await chmod(file,0o644);await assert.rejects(loadServerEnvironment({MAGPIE_API_KEY_FILE:file}),{code:'INVALID_SECRET_FILE'});
  await chmod(file,0o600);await writeFile(file,'');await assert.rejects(loadServerEnvironment({MAGPIE_API_KEY_FILE:file}),{code:'INVALID_SECRET_FILE'});
  await writeFile(file,'x'.repeat(65537));await assert.rejects(loadServerEnvironment({MAGPIE_API_KEY_FILE:file}),{code:'INVALID_SECRET_FILE'});
  await assert.rejects(loadServerEnvironment({MAGPIE_API_KEY_FILE:root}),{code:'INVALID_SECRET_FILE'});
 }finally{await rm(root,{recursive:true,force:true});}
});
