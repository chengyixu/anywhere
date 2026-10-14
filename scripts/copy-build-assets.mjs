import { cp, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
const root=fileURLToPath(new URL('..',import.meta.url));
await mkdir(resolve(root,'dist/infrastructure/postgres'),{recursive:true});
await cp(resolve(root,'src/infrastructure/postgres/001-initial.sql'),resolve(root,'dist/infrastructure/postgres/001-initial.sql'));
