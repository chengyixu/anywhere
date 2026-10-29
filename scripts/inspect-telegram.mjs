import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import pg from '../node_modules/pg/lib/index.js';
import {Api} from 'grammy';
import {PostgresStore} from '../dist/infrastructure/postgres/store.js';
import {PostgresChannelSecrets} from '../dist/infrastructure/channel-state/index.js';

const root=process.env.ANYWHERE_ROOT??'/opt/anywhere';
const env={};
for(const line of (await readFile(`${root}/private/core.env`,'utf8')).split('\n')){
 if(!line||line.startsWith('#'))continue;
 const index=line.indexOf('=');
 env[line.slice(0,index)]=line.slice(index+1).replace(/\r$/,'');
}
const pool=new pg.Pool({connectionString:env.ANYWHERE_DATABASE_URL});
try{
 const store=new PostgresStore(pool,{schema:env.ANYWHERE_DB_SCHEMA});
 const schema=store.schema;
 const connectionId='f3a11758-d45b-4f5b-97dd-91aa026b1727';
 const connection=(await pool.query(`SELECT data FROM ${schema}.resources WHERE id=$1`,[connectionId])).rows[0].data;
 if(process.argv[2]==='peek'){
  assert.equal(connection.enabled,false,'Never compete with the live receiver');
  const secrets=new PostgresChannelSecrets(pool,{schema:env.ANYWHERE_DB_SCHEMA,key:Buffer.from(env.ANYWHERE_CHANNEL_KEY,'base64'),environment:env});
  const token=await secrets.resolve(connection.config.credentialRef);
  assert.ok(token);
  const api=new Api(token,{timeoutSeconds:15,baseFetchConfig:{redirect:'error'}});
  const me=await api.getMe();
  assert.equal(String(me.id),connection.config.accountId);
  assert.equal(me.username,'nexora_anywhere_bot');
  const webhook=await api.getWebhookInfo();
  assert.equal(webhook.url,'','Polling requires no active webhook');
  const updates=await api.getUpdates({timeout:0,allowed_updates:['message'],limit:100});
  const direct=updates.filter(u=>u.message?.from?.id===7575867154&&u.message.chat.type==='private').map(u=>({eventId:String(u.update_id),messageId:String(u.message.message_id),senderId:String(u.message.from.id),chatId:String(u.message.chat.id),text:u.message.text}));
  console.log(JSON.stringify({identity:{id:String(me.id),username:me.username},webhookActive:false,direct}));
 }else if(process.argv[2]==='evidence'){
  const inputs=(await pool.query(`SELECT s.run_id,s.data,r.data AS run,d.state AS delivery_state,d.external_id,d.error AS delivery_error FROM ${schema}.social_inputs s JOIN ${schema}.runs r ON r.id=s.run_id LEFT JOIN ${schema}.deliveries d ON d.run_id=s.run_id WHERE s.connection_id=$1 ORDER BY r.created_at`,[connectionId])).rows;
  const routes=(await pool.query(`SELECT data FROM ${schema}.resources WHERE data->'config'->>'connectionId'=$1`,[connectionId])).rows.map(r=>r.data);
  console.log(JSON.stringify({connection:{id:connection.id,enabled:connection.enabled,revision:connection.revision,outboundEnabled:connection.config.outboundEnabled},routes,inputs}));
 }else throw new Error('Use peek or evidence');
}catch{
 console.error('Telegram inspection failed; credential and request details suppressed.');process.exitCode=1;
}finally{await pool.end();}
