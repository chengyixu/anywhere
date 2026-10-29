import { cp, mkdir, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
const root=fileURLToPath(new URL('..',import.meta.url));
await mkdir(resolve(root,'dist/infrastructure/postgres'),{recursive:true});
for(const file of await readdir(resolve(root,'src/infrastructure/postgres'))){
  if(/^\d{3}-[a-z0-9-]+\.sql$/.test(file))await cp(resolve(root,'src/infrastructure/postgres',file),resolve(root,'dist/infrastructure/postgres',file));
}
