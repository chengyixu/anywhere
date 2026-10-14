import { readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { spawn } from 'node:child_process';
const root=fileURLToPath(new URL('..',import.meta.url));
const roots=process.argv.includes('--integration')?['tests']:['src'];
async function walk(path){const out=[];for(const entry of await readdir(path,{withFileTypes:true})){const full=resolve(path,entry.name);if(entry.isDirectory())out.push(...await walk(full));else if(entry.name.endsWith('.test.ts'))out.push(full);}return out;}
const files=(await Promise.all(roots.map(path=>walk(resolve(root,path))))).flat().sort();
if(!files.length)throw new Error('No test files discovered');
const child=spawn(process.execPath,['--import','tsx','--test',...files],{cwd:root,stdio:'inherit',env:process.env});
child.once('exit',(code,signal)=>{if(signal){console.error(`Tests ended by ${signal}`);process.exitCode=1;}else process.exitCode=code??1;});
