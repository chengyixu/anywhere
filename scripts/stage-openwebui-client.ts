import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
const base = new URL('../../../state/openwebui-deploy/', import.meta.url).pathname;
const encrypted = await readFile(resolve(base, 'owner-client.json.age'));
const script = `set -euo pipefail
umask 077
python3 -I - <<'PY'
import base64,pathlib,subprocess,json
root=pathlib.Path('/opt/openwebui/private')
cipher=base64.b64decode('${encrypted.toString('base64')}')
result=subprocess.run(['age','-d','-i',str(root/'transport.agekey')],input=cipher,capture_output=True,check=True)
value=json.loads(result.stdout)
assert value['baseUrl']==(process.env.ANYWHERE_PUBLIC_ORIGIN ?? 'https://anywhere.example.com') and isinstance(value['token'],str)
path=root/'owner-client.json'
if path.exists():
 assert path.read_bytes()==result.stdout,'Different existing grant; inspect before overwriting'
else:
 fd=path.open('xb');fd.write(result.stdout);fd.close();path.chmod(0o600)
print(json.dumps({'owner_grant_staged':True,'permissions':oct(path.stat().st_mode&0o777)}))
PY
`;
await writeFile(resolve(new URL('../artifacts/openwebui/stage-owner-client.sh', import.meta.url).pathname), script);
