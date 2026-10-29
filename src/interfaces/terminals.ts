import type {Hono} from 'hono';
import {bodyLimit} from 'hono/body-limit';
import {z} from 'zod';
import {IdSchema,type Principal} from '../contracts/index.js';
import {TerminalOpenInputSchema,TerminalInputSchema,TerminalExchangeSchema,TERMINAL_LIMITS} from '../contracts/terminal.js';
import {AppError} from '../domain/ports.js';
import type {TerminalBroker} from '../application/terminals.js';

type Env={Variables:{principal:Principal;tokenHash:string}};
export function registerTerminalRoutes(app:Hono<Env>,broker:TerminalBroker){
 const caller=(c:{get:(name:'principal')=>Principal}&{get:(name:'tokenHash')=>string})=>({principal:c.get('principal'),tokenHash:c.get('tokenHash')});
 app.use('/api/runtime/:sourceId/terminals/:id/exchange',bodyLimit({maxSize:TERMINAL_LIMITS.maxExchangeBodyBytes,onError:c=>c.json({error:{code:'TERMINAL_BODY_TOO_LARGE',message:'Terminal exchange exceeds its byte limit'}},413)}));
 const json=async<S extends z.ZodType>(c:{req:{json:()=>Promise<unknown>}},schema:S):Promise<z.output<S>>=>{let value:unknown;try{value=await c.req.json();}catch{throw new AppError('INVALID_JSON','Request must be valid JSON');}return schema.parse(value);};
 app.post('/api/terminals',async c=>{c.header('Cache-Control','no-store');return c.json(await broker.open(caller(c),await json(c,TerminalOpenInputSchema)),201);});
 app.get('/api/terminals/:id',async c=>{const raw=c.req.query('after')??'0';if(!/^\d+$/.test(raw))throw new AppError('INVALID_INPUT','Terminal cursor must be a nonnegative integer');c.header('Cache-Control','no-store');return c.json(await broker.read(caller(c),IdSchema.parse(c.req.param('id')),z.number().int().safe().nonnegative().parse(Number(raw))));});
 app.post('/api/terminals/:id/input',async c=>c.json(await broker.input(caller(c),IdSchema.parse(c.req.param('id')),await json(c,TerminalInputSchema))));
 app.post('/api/terminals/:id/close',async c=>c.json(await broker.close(caller(c),IdSchema.parse(c.req.param('id')))));
 app.post('/api/runtime/:sourceId/terminals/claim',async c=>{c.header('Cache-Control','no-store');return c.json(await broker.claim(caller(c),IdSchema.parse(c.req.param('sourceId'))));});
 app.post('/api/runtime/:sourceId/terminals/:id/exchange',async c=>{c.header('Cache-Control','no-store');return c.json(await broker.exchange(caller(c),IdSchema.parse(c.req.param('sourceId')),IdSchema.parse(c.req.param('id')),await json(c,TerminalExchangeSchema)));});
}
