#!/usr/bin/env python3
"""Prepare an additive cancellation-only native core release and detached fenced cutover.

The existing management run must finish before the cutover fences the run queue.
This generates a script; it never sends or executes deployment work itself.
"""
import base64
import gzip
import hashlib
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
STATE = ROOT.parent.parent / 'state/openwebui-deploy'
originals = json.loads((STATE / 'deployed-modules.json').read_text())
modules = {name: (ROOT / name).read_bytes() for name in originals}
# Keep earlier, separately pending context-sizing work out of this release.
# Transplant only the tested provider-dispatch cancellation guard into the live runner.
runner_name = 'dist/infrastructure/pi/runner.js'
live_runner = originals[runner_name]
local_runner = modules[runner_name].decode()
old_provider = "                streamSimple: (model, context, options) => streamMagpie({ ...model, api: 'openai-completions' }, context, { ...options, fetch: magpieFetch, maxRetries: 0 }),"
start = local_runner.index('                streamSimple: (model, context, options) =>')
end = local_runner.index('                headers:', start)
if live_runner.count(old_provider) != 1:
    raise SystemExit('Live provider seam differs; inspect before building the scoped runner')
modules[runner_name] = live_runner.replace(old_provider + '\n', local_runner[start:end]).encode()
expected_before = {name: hashlib.sha256(text.encode()).hexdigest() for name, text in originals.items()}
expected_after = {name: hashlib.sha256(content).hexdigest() for name, content in modules.items()}
activation = (ROOT / 'deploy/activate-memory-retrieval.mjs').read_text()
old = 'const release=`${root}/releases/memory-wechat-bullets-20261019`;'
if activation.count(old) != 1:
    raise SystemExit('Existing fenced helper changed; inspect before preparing activation')
activation = activation.replace(old, 'const release=`${root}/releases/openwebui-cancel-20261028`;')
files = {name: base64.b64encode(gzip.compress(content, mtime=0)).decode() for name, content in modules.items()}
files['activate.mjs'] = base64.b64encode(gzip.compress(activation.encode(), mtime=0)).decode()
script = '''set -euo pipefail
umask 077
python3 -I - <<'PY'
import base64,gzip,hashlib,json,pathlib,shutil,subprocess
base=pathlib.Path('/opt/anywhere')
previous=pathlib.Path('/opt/anywhere/releases/owner-router-20261020-final')
assert (base/'current').resolve()==previous
before=''' + repr(expected_before) + '''
after=''' + repr(expected_after) + '''
for name,checksum in before.items():assert hashlib.sha256((previous/name).read_bytes()).hexdigest()==checksum
release=base/'releases/openwebui-cancel-20261028'
assert not release.exists(),'Inspect existing staged release rather than overwrite'
shutil.copytree(previous,release,symlinks=True)
files=''' + repr(files) + '''
for name,checksum in after.items():
 content=gzip.decompress(base64.b64decode(files[name]));assert hashlib.sha256(content).hexdigest()==checksum
 target=release/name;assert target.is_file() and not target.is_symlink();target.write_bytes(content)
helper=release/'activate-openwebui.mjs'
helper.write_bytes(gzip.decompress(base64.b64decode(files['activate.mjs'])))
backup=base/'backups/openwebui-cancellation-20261028'
backup.mkdir(mode=0o700)
for name in before:
 target=backup/name;target.parent.mkdir(parents=True,exist_ok=True);shutil.copyfile(previous/name,target)
(backup/'manifest.json').write_text(json.dumps({'previous':str(previous),'release':str(release),'before_sha256':before,'after_sha256':after}))
nodes=[]
for proc in pathlib.Path('/proc').iterdir():
 if not proc.name.isdigit():continue
 try:
  argv=(proc/'cmdline').read_bytes().split(bytes([0]))
  if len(argv)>1 and argv[1].decode()==str(previous/'dist/interfaces/server.js'):nodes.append(argv[0].decode())
 except (OSError,UnicodeError):pass
assert len(nodes)==1 and pathlib.Path(nodes[0]).is_absolute(),'Inspect exact native Node identity'
node=nodes[0]
assert subprocess.check_output([node,'--version'],text=True).startswith('v24.')
for name in after:subprocess.run([node,'--check',str(release/name)],check=True)
# pg is already part of the native selected release. No install or global config.
subprocess.run([node,'--check',str(helper)],check=True)
launcher=release/'activate-when-idle.mjs'
launcher.write_text(r"""import fs from 'node:fs/promises';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);const pg=require('pg');
const values={};for(const line of(await fs.readFile('/opt/anywhere/private/core.env','utf8')).split('\\n')){if(!line||line.startsWith('#'))continue;const i=line.indexOf('=');if(i>0)values[line.slice(0,i)]=line.slice(i+1).replace(/\\r$/,'');}
const pool=new pg.Pool({connectionString:values.ANYWHERE_DATABASE_URL});
const {schemaName}=await import('./dist/infrastructure/postgres/migrations.js');const schema=schemaName(values.ANYWHERE_DB_SCHEMA);
try{const end=Date.now()+180000;while(true){const {rows}=await pool.query(`SELECT count(*) AS n FROM ${schema}.runs WHERE state IN ('queued','running')`);if(Number(rows[0].n)===0)break;if(Date.now()>end)throw new Error('Existing work remained active; no cutover');await new Promise(r=>setTimeout(r,1000));}}finally{await pool.end();}
await import('./activate-openwebui.mjs');
""")
subprocess.run([node,'--check',str(launcher)],check=True)
subprocess.run(['systemd-run','--unit=anywhere-openwebui-cancellation-20261028','--property=Type=oneshot','--property=TimeoutStartSec=600','--working-directory='+str(release),node,str(launcher)],check=True)
print(json.dumps({'staged_release':str(release),'changed_modules':list(after),'activation':'detached task-owned unit waits for all existing application work, then uses original fenced helper'}))
PY
'''
out = ROOT / 'artifacts/openwebui/stage-core-cancellation.sh'
out.write_text(script)
print(json.dumps({'script': str(out), 'after_sha256': expected_after, 'before_sha256': expected_before}))
