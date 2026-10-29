import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import type { ChannelStateStore, ChannelSecretStore, PollCheckpoint, WeixinAccount } from '../../channels/types.js';
import { AppError } from '../../domain/ports.js';
import { schemaName, type PostgresOptions } from '../postgres/migrations.js';

class Tables {
  readonly schema:string;
  #ready:Promise<void>|undefined;
  constructor(protected readonly pool:Pool,options:PostgresOptions){this.schema=schemaName(options.schema);}
  protected ready(){return this.#ready??=this.pool.query(`SELECT 1 FROM ${this.schema}.channel_identity LIMIT 0`).then(()=>{});}
}
export class PostgresChannelState extends Tables implements ChannelStateStore {
  constructor(pool:Pool,options:PostgresOptions={}){super(pool,options);}
  async confirmIdentity(connectionId:string,accountId:string):Promise<boolean>{await this.ready();await this.pool.query(`INSERT INTO ${this.schema}.channel_identity(connection_id,account_id) VALUES($1,$2) ON CONFLICT DO NOTHING`,[connectionId,accountId]);return (await this.pool.query(`SELECT account_id FROM ${this.schema}.channel_identity WHERE connection_id=$1`,[connectionId])).rows[0]?.account_id===accountId;}
  async acquireLease(key:string,holder:string,ttlMs:number):Promise<boolean>{await this.ready();if(!Number.isSafeInteger(ttlMs)||ttlMs<1)throw new AppError('INVALID_LEASE','Positive lease lifetime required');const r=await this.pool.query(`INSERT INTO ${this.schema}.channel_leases(key,holder,expires_at) VALUES($1,$2,now()+$3*interval '1 millisecond') ON CONFLICT(key) DO UPDATE SET holder=EXCLUDED.holder,expires_at=EXCLUDED.expires_at WHERE channel_leases.expires_at<=now() OR channel_leases.holder=EXCLUDED.holder RETURNING holder`,[key,holder,ttlMs]);return !!r.rowCount;}
  async renewLease(key:string,holder:string,ttlMs:number):Promise<boolean>{await this.ready();const r=await this.pool.query(`UPDATE ${this.schema}.channel_leases SET expires_at=now()+$3*interval '1 millisecond' WHERE key=$1 AND holder=$2 AND expires_at>now() RETURNING holder`,[key,holder,ttlMs]);return !!r.rowCount;}
  async releaseLease(key:string,holder:string):Promise<void>{await this.ready();await this.pool.query(`DELETE FROM ${this.schema}.channel_leases WHERE key=$1 AND holder=$2`,[key,holder]);}
  async loadCheckpoint(key:string):Promise<PollCheckpoint|null>{await this.ready();return (await this.pool.query(`SELECT data FROM ${this.schema}.channel_checkpoints WHERE key=$1`,[key])).rows[0]?.data??null;}
  async commitCheckpoint(key:string,holder:string,checkpoint:PollCheckpoint):Promise<void>{await this.ready();const client=await this.pool.connect();try{await client.query('BEGIN');const lease=await client.query(`SELECT 1 FROM ${this.schema}.channel_leases WHERE key=$1 AND holder=$2 AND expires_at>now() FOR UPDATE`,[key,holder]);if(!lease.rowCount)throw new AppError('LEASE_LOST','Receiver no longer owns the platform account',409);await client.query(`INSERT INTO ${this.schema}.channel_checkpoints(key,data) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET data=EXCLUDED.data`,[key,checkpoint]);await client.query('COMMIT');}catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}}
}
export class PostgresChannelSecrets extends Tables implements ChannelSecretStore {
  readonly #key:Buffer;
  readonly #environment:NodeJS.ProcessEnv;
  constructor(pool:Pool,options:PostgresOptions&{key:Buffer;environment?:NodeJS.ProcessEnv}){super(pool,options);if(options.key.length!==32)throw new AppError('INVALID_SECRET_KEY','Channel encryption key must be exactly 32 bytes');this.#key=Buffer.from(options.key);this.#environment=options.environment??process.env;}
  private validateReference(ref:string){if(!/^[A-Z][A-Z0-9_]{0,127}$/.test(ref))throw new AppError('INVALID_SECRET_REFERENCE','Use a protected credential reference');}
  async saveCredential(ref:string,value:string):Promise<void>{this.validateReference(ref);await this.write(`credential:${ref}`,value);}
  async resolve(ref:string):Promise<string|null>{this.validateReference(ref);const credential=await this.read(`credential:${ref}`);if(credential!==null)return credential;const stored=await this.loadWeixinAccount(ref);return stored?.token??this.#environment[ref]??null;}
  async loadWeixinAccount(ref:string):Promise<WeixinAccount|null>{this.validateReference(ref);const value=await this.read(`account:${ref}`);if(!value)return null;try{const account=JSON.parse(value) as WeixinAccount;if(typeof account.token!=='string'||typeof account.accountId!=='string'||typeof account.baseUrl!=='string')throw new Error();return account;}catch{throw new AppError('SECRET_UNAVAILABLE','Stored Weixin account is invalid',503);}}
  private encrypt(value:string){const iv=randomBytes(12);const cipher=createCipheriv('aes-256-gcm',this.#key,iv);const data=Buffer.concat([cipher.update(value,'utf8'),cipher.final()]);return [iv.toString('base64url'),cipher.getAuthTag().toString('base64url'),data.toString('base64url')].join('.');}
  private decrypt(value:string){const [iv,tag,data]=value.split('.');if(!iv||!tag||data===undefined)throw new AppError('SECRET_UNAVAILABLE','Encrypted channel secret is invalid',503);try{const cipher=createDecipheriv('aes-256-gcm',this.#key,Buffer.from(iv,'base64url'));cipher.setAuthTag(Buffer.from(tag,'base64url'));return Buffer.concat([cipher.update(Buffer.from(data,'base64url')),cipher.final()]).toString('utf8');}catch{throw new AppError('SECRET_UNAVAILABLE','Channel secret could not be decrypted',503);}}
  private async read(key:string):Promise<string|null>{await this.ready();const result=(await this.pool.query(`SELECT value FROM ${this.schema}.channel_secrets WHERE key=$1`,[key])).rows[0]?.value;return typeof result==='string'?this.decrypt(result):null;}
  private async write(key:string,value:string){await this.ready();await this.pool.query(`INSERT INTO ${this.schema}.channel_secrets(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,[key,this.encrypt(value)]);}
  loadPeerToken(accountKey:string,peerId:string){return this.read(`peer:${JSON.stringify([accountKey,peerId])}`);}
  async savePeerToken(accountKey:string,peerId:string,token:string){await this.write(`peer:${JSON.stringify([accountKey,peerId])}`,token);}
  async saveWeixinAccount(ref:string,account:WeixinAccount){this.validateReference(ref);await this.write(`account:${ref}`,JSON.stringify(account));}
}
