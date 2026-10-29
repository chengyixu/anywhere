import {z} from 'zod';
import {IdSchema} from './primitives.js';

const AbsolutePath=z.string().min(1).refine(value=>value.startsWith('/')||/^[A-Za-z]:[\\/]/.test(value));
export const ConnectorConfigSchema=z.object({
 sourceId:IdSchema,
 binary:AbsolutePath,
 targets:z.array(z.object({id:IdSchema,agentId:IdSchema,expectedTerminalId:IdSchema.optional(),cwd:AbsolutePath.optional()}).strict()).min(1).max(100),
 timeoutMs:z.number().int().positive().max(300_000).optional(),
 memoryDiscovery:z.boolean().optional(),
 env:z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),z.string()).optional(),
}).strict().refine(value=>new Set(value.targets.map(target=>target.id)).size===value.targets.length);
export type ConnectorConfig=z.infer<typeof ConnectorConfigSchema>;
