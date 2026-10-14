import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { migrate } from '../src/infrastructure/postgres/migrations.js';
const url=process.env.ANYWHERE_TEST_DATABASE_URL;
assert.ok(url,'ANYWHERE_TEST_DATABASE_URL is required');

test('channel checkpoint writes are fenced by an unexpired account lease',async()=>{
  const {PostgresChannelState}=await import('../src/infrastructure/channel-state/index.js');
  const pool=new Pool({connectionString:url});const schema=`channel_${randomUUID().replaceAll('-','')}`;
  try{
    await migrate(pool,{schema});const state=new PostgresChannelState(pool,{schema});
    assert.equal(await state.confirmIdentity('c1','bot1'),true);
    assert.equal(await state.confirmIdentity('c1','bot2'),false);
    assert.equal(await state.acquireLease('telegram:bot1','worker1',60_000),true);
    assert.equal(await state.acquireLease('telegram:bot1','worker2',60_000),false);
    await assert.rejects(state.commitCheckpoint('telegram:bot1','worker2',{cursor:'5'}));
    await state.commitCheckpoint('telegram:bot1','worker1',{cursor:'5'});
    assert.deepEqual(await state.loadCheckpoint('telegram:bot1'),{cursor:'5'});
    await state.releaseLease('telegram:bot1','worker1');
    assert.equal(await state.acquireLease('telegram:bot1','worker2',60_000),true);
    assert.equal(await state.renewLease('telegram:bot1','worker1',60_000),false);
  }finally{await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await pool.end();}
});

test('channel secrets encrypt peer/account state and resolve explicit environment references',async()=>{
  const {PostgresChannelSecrets}=await import('../src/infrastructure/channel-state/index.js');
  const pool=new Pool({connectionString:url});const schema=`secret_${randomUUID().replaceAll('-','')}`;
  try{
    await migrate(pool,{schema});const secrets=new PostgresChannelSecrets(pool,{schema,key:Buffer.alloc(32,3),environment:{BOT_TOKEN:'controlled-test-token'}});
    assert.equal(await secrets.resolve('BOT_TOKEN'),'controlled-test-token');
    assert.equal(await secrets.resolve('MISSING'),null);
    await secrets.savePeerToken('wechat:a','peer','private-reply-token');
    assert.equal(await secrets.loadPeerToken('wechat:a','peer'),'private-reply-token');
    assert.equal(await secrets.loadPeerToken('wechat:b','peer'),null);
    const row=(await pool.query(`SELECT value FROM "${schema}".channel_secrets LIMIT 1`)).rows[0];
    assert.ok(row);assert.equal(row.value.includes('private-reply-token'),false);
    await secrets.saveWeixinAccount('WECHAT_ACCOUNT',{accountId:'account',token:'account-secret',baseUrl:'https://ilinkai.weixin.qq.com'});
    assert.equal(await secrets.resolve('WECHAT_ACCOUNT'),'account-secret');
    assert.deepEqual(await secrets.loadWeixinAccount('WECHAT_ACCOUNT'),{accountId:'account',token:'account-secret',baseUrl:'https://ilinkai.weixin.qq.com'});
  }finally{await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);await pool.end();}
});
