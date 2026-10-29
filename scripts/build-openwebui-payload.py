#!/usr/bin/env python3
"""Build a bounded reviewed-source payload; remote extraction validates every member."""
import argparse
import base64
import gzip
import hashlib
import io
import json
from pathlib import Path
import tarfile

ROOT = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--output', type=Path, required=True)
args = parser.parse_args()
files = ['deploy/openwebui/' + name for name in ('host.py', 'operations.py', 'provision.py', 'compose.yaml', 'nginx.conf')]
files += ['integrations/openwebui/anywhere_pipe.py', 'contracts/schemas.json']
buffer = io.BytesIO()
hashes = {}
with tarfile.open(fileobj=buffer, mode='w') as archive:
    for name in files:
        content = (ROOT / name).read_bytes()
        hashes[name] = hashlib.sha256(content).hexdigest()
        info = tarfile.TarInfo(name)
        info.size, info.mode, info.mtime = len(content), 0o600, 0
        archive.addfile(info, io.BytesIO(content))
payload = gzip.compress(buffer.getvalue(), mtime=0)
expected = hashlib.sha256(payload).hexdigest()
script = '''set -euo pipefail
umask 077
python3 -I - <<'PY'
import base64,gzip,hashlib,io,json,pathlib,tarfile
root=pathlib.Path('/opt/openwebui')
assert (root/'deployment-owner').read_text().strip()=='openwebui-anywhere-20261028'
data=base64.b64decode(''' + repr(base64.b64encode(payload).decode()) + ''')
assert hashlib.sha256(data).hexdigest()==''' + repr(expected) + '''
expected=''' + repr(hashes) + '''
stage=root/('staging-20261028-'+hashlib.sha256(data).hexdigest()[:12])
stage.mkdir(mode=0o700,exist_ok=True)
assert not stage.is_symlink()
with tarfile.open(fileobj=io.BytesIO(gzip.decompress(data)),mode='r:') as archive:
 members=archive.getmembers()
 assert {m.name for m in members}==set(expected)
 for m in members:
  assert m.isfile() and m.size<2000000 and '..' not in pathlib.PurePosixPath(m.name).parts
  content=archive.extractfile(m).read()
  assert hashlib.sha256(content).hexdigest()==expected[m.name]
  target=stage/m.name
  target.parent.mkdir(mode=0o700,parents=True,exist_ok=True)
  assert not target.is_symlink()
  if target.exists():assert target.read_bytes()==content,'Different staged source; inspect'
  else:target.write_bytes(content);target.chmod(0o600)
(stage/'payload-sha256.json').write_text(json.dumps(expected,sort_keys=True))
print(json.dumps({'staged':str(stage),'source_sha256':expected}))
PY
'''
if len(script) > 84000:
    raise SystemExit('Payload exceeds the existing bounded Anywhere attachment dispatch')
args.output.parent.mkdir(parents=True, exist_ok=True)
args.output.write_text(script)
print(json.dumps({'script': str(args.output), 'bytes': len(script), 'archive_sha256': expected, 'files': hashes}))
