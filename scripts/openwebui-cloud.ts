import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { AnywhereClient } from '../src/client/index.js';
import { loadClientConfig } from '../src/client/config.js';
import { AttachmentSchema } from '../src/contracts/index.js';

// Task-scoped management through the already deployed, owner-authorized hosted worker.
// Every accepted run is recorded before observing it; an uncertain POST is never repeated.
const root = resolve(dirname(new URL(import.meta.url).pathname), '..');
const state = resolve(root, '../../state/openwebui-deploy');
const clientConfig = await loadClientConfig({}, resolve(root, '../../state/cloud-client.json'));
const client = new AnywhereClient(clientConfig);
const projectId = '69ef2253-e89d-4ec9-ad20-0d13b6893e51';
// Each management step gets its own session so deployment logs never accumulate in a model prompt.
const [action, name, file] = process.argv.slice(2);
if (!['submit', 'observe', 'get'].includes(action!) || !name || !/^[a-z0-9-]{1,80}$/.test(name)) throw new Error('Usage: openwebui-cloud.ts submit|observe|get step-name [script]');
await mkdir(state, { recursive: true, mode: 0o700 });
const recordPath = resolve(state, `${name}.json`);
let record: { runId?: string; threadId?: string; requestId: string; scriptHash?: string; uncertain?: boolean };
if (action === 'submit') {
  if (!file) throw new Error('A reviewed shell script is required');
  const script = await readFile(resolve(file), 'utf8');
  if (script.length > 85000) throw new Error('Script exceeds the bounded run input');
  try { await readFile(recordPath); throw new Error('Step was already submitted or has an uncertain outcome; inspect it instead'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const requestId = `openwebui-20261028-${name}`;
  record = { requestId, scriptHash: createHash('sha256').update(script).digest('hex'), uncertain: true };
  await writeFile(recordPath, JSON.stringify(record), { mode: 0o600, flag: 'wx' });
  const thread = await client.createResource({ kind: 'thread', name: `Open WebUI deployment: ${name}`, parentId: projectId, config: { deploymentStep: requestId } });
  const threadId = thread.id;
  record = { ...record, threadId };
  await writeFile(recordPath, JSON.stringify(record), { mode: 0o600 });
  const form = new FormData();
  form.set('projectId', projectId); form.set('threadId', threadId);
  form.set('file', new File([script], `${name}.sh`, { type: 'text/plain' }));
  const upload = await fetch(new URL('/api/attachments', clientConfig.baseUrl), {
    method: 'POST', headers: { authorization: `Bearer ${clientConfig.token}` }, body: form, redirect: 'error', signal: AbortSignal.timeout(60000),
  });
  if (!upload.ok) throw new Error(`Task script upload HTTP ${upload.status}; outcome may be unknown`);
  const attachment = AttachmentSchema.parse(await upload.json());
  const command = `python3 -I - <<'PY'\nimport json,urllib.request,hashlib,pathlib,subprocess\nc=json.loads(pathlib.Path('/opt/openwebui/private/owner-client.json').read_text())\nr=urllib.request.Request('http://127.0.0.1:4875/api/attachments/${attachment.id}/file',headers={'Authorization':'Bearer '+c['token']})\nwith urllib.request.build_opener(urllib.request.ProxyHandler({})).open(r,timeout=30) as s:b=s.read(90000)\nassert hashlib.sha256(b).hexdigest()=='${record.scriptHash}'\np=pathlib.Path('/opt/openwebui/private/job-${name}.sh')\nassert not p.exists(),'Inspect previously staged job before executing again'\np.write_bytes(b);p.chmod(0o600)\nraise SystemExit(subprocess.run(['/bin/bash',str(p)]).returncode)\nPY`;
  const run = await client.submitRun({ projectId, threadId, mode: 'work', requestId,
    input: `The owner authorized Open WebUI deployment. Execute exactly this single Bash tool command to fetch and verify the task-owned reviewed script from Anywhere's private attachment API, then run it once. No substitutions, retries or unrelated changes. Return stdout and exit status; never print credentials.\n\n${command}` });
  record = { ...record, runId: run.id, uncertain: false };
  await writeFile(recordPath, JSON.stringify(record), { mode: 0o600 });
  console.log(JSON.stringify({ step: name, runId: run.id, state: run.state }));
} else {
  record = JSON.parse(await readFile(recordPath, 'utf8'));
  if (!record.runId) throw new Error('Submission outcome unknown; reconcile the exact request ID before any new execution');
  if (action === 'get') console.log(JSON.stringify(await client.getRun(record.runId)));
  else {
    const response = await fetch(new URL(`/api/runs/${encodeURIComponent(record.runId)}/events`, clientConfig.baseUrl), {
      headers: { authorization: `Bearer ${clientConfig.token}` }, redirect: 'error', signal: AbortSignal.timeout(240000),
    });
    if (!response.ok || !response.body) throw new Error(`Observation HTTP ${response.status}; run continues independently`);
    const reader = response.body.getReader(), decoder = new TextDecoder();
    let buffer = '', terminal = false;
    try {
      while (!terminal) {
        const { value, done } = await reader.read();
        if (done) throw new Error('Observation closed before a terminal state; inspect the recorded run');
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split('\n\n'); buffer = frames.pop()!;
        for (const frame of frames) for (const line of frame.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const data = JSON.parse(line.slice(5));
          if (data.error && !data.state) throw new Error('Observation authorization or protocol error');
          if (!['completed', 'failed', 'cancelled', 'unknown'].includes(data.state)) continue;
          await writeFile(resolve(state, `${name}-result.json`), JSON.stringify(data, null, 2), { mode: 0o600 });
          console.log(JSON.stringify(data));
          process.exitCode = data.state === 'completed' ? 0 : 1;
          terminal = true;
        }
      }
    } finally { await reader.cancel(); }
  }
}
