import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const root=fileURLToPath(new URL('..',import.meta.url));
async function files(dir){const out=[];for(const entry of await readdir(resolve(root,dir),{withFileTypes:true})){const path=`${dir}/${entry.name}`;if(entry.isDirectory())out.push(...await files(path));else if(/\.(ts|tsx|swift)$/.test(path))out.push(path);}return out;}
const all=(await Promise.all(['src','web/src','ios/Sources'].map(files))).flat();
const errors=[];
for(const path of all){if(path.endsWith('.test.ts'))continue;const source=await readFile(resolve(root,path),'utf8');
  if(path.startsWith('src/domain/')&&/from ['"](?:hono|pg|@earendil|react|.*infrastructure)/.test(source))errors.push(`${path}: domain imports an outer layer`);
  if(path.startsWith('src/application/')&&/from ['"].*infrastructure/.test(source))errors.push(`${path}: application imports infrastructure internals`);
  if(/(?:test|it|describe)\.only\s*\(/.test(source))errors.push(`${path}: focused test`);
  if(/^[<]{7} |^[>]{7} /m.test(source))errors.push(`${path}: unresolved merge conflict`);
  if(path.startsWith('web/')&&/(?:MAGPIE_API_KEY|MAGPIE_ADMIN_KEY|process\.env\.[A-Z_]*TOKEN)/.test(source))errors.push(`${path}: server credential reference in web bundle`);
}
if(errors.length){console.error(errors.join('\n'));process.exitCode=1;}else console.log(`Architecture guards passed over ${all.length} source files.`);
