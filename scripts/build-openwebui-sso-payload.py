#!/usr/bin/env python3
"""Package reviewed migration helpers; no remote execution or private credential inputs."""
import base64
import gzip
import hashlib
import json
from pathlib import Path

root = Path(__file__).resolve().parents[1]
files = {name: (root / 'deploy/openwebui' / name).read_bytes() for name in ('sso.py', 'provision.py', 'operations.py')}
manifest = {name: hashlib.sha256(data).hexdigest() for name, data in files.items()}
blob = gzip.compress(json.dumps({name: base64.b64encode(data).decode() for name, data in files.items()}).encode(), mtime=0)
name = 'sso-stage-' + hashlib.sha256(blob).hexdigest()[:12]
script = '''set -euo pipefail
umask 077
python3 -I - <<'PY'
import base64,gzip,json,pathlib,hashlib
root=pathlib.Path('/opt/openwebui')
values=json.loads(gzip.decompress(base64.b64decode(''' + repr(base64.b64encode(blob).decode()) + ''')))
stage=root/''' + repr(name) + '''
assert not stage.exists();stage.mkdir(mode=0o700)
expected=''' + repr(manifest) + '''
for n,encoded in values.items():
 assert n in ['sso.py','provision.py','operations.py'];b=base64.b64decode(encoded);assert hashlib.sha256(b).hexdigest()==expected[n]
 compile(b,n,'exec');(stage/n).write_bytes(b);(stage/n).chmod(0o600)
print(json.dumps({'sso_stage':str(stage),'sha256':expected}))
PY
'''
(root / 'artifacts/openwebui/sso-stage-source.sh').write_text(script)
(root / 'artifacts/openwebui/sso-source-manifest.json').write_text(json.dumps({'stage': name, 'files': manifest}))
print(json.dumps({'script_bytes': len(script), 'stage': name, 'sha256': manifest}))
