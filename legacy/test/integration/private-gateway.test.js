import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_FILE_BYTES } from '../../demo/audit-file.js';
import { startDemo } from '../../demo/local.js';
import { startPrivateGateway } from '../../demo/private-gateway.js';

const jsonFile = async path => JSON.parse(await readFile(path, 'utf8'));

test('private gateway audits the submitted archive with only active server profiles', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'private-audit-'));
  let demo, gateway;
  t.after(async () => {
    if (gateway) await new Promise(resolve => gateway.close(resolve));
    await demo?.close();
    await rm(dir, { recursive: true, force: true });
  });
  const otherTrust = fileURLToPath(new URL('../../examples/aomi-base-sepolia/trust.json', import.meta.url));
  const config = join(dir, 'profiles.json');
  await writeFile(config, JSON.stringify([{ trustFile: otherTrust, rpcUrl: 'http://127.0.0.1:1' }]));
  demo = await startDemo({ port: 0, directory: dir, profileFile: config, deploymentPublisher: null });
  gateway = await startPrivateGateway({ demoPort: Number(new URL(demo.url).port) });
  const base = `http://127.0.0.1:${gateway.address().port}`;
  const headers = { origin: base, 'content-type': 'application/json' };
  const post = (body, overrides = {}) => fetch(`${base}/api/audit-file`, { method: 'POST', headers: { ...headers, ...overrides }, body });
  const audit = async body => { const r = await post(body); assert.equal(r.status, 200); return r.json(); };
  const root = join(demo.runDirectory, 'rejection');
  const { policyHash: profileId } = await jsonFile(join(root, 'trust.json'));
  const file = { format: 'trust404-audit-v1', profileId, blobs: {}, batches: {} };
  for (const id of ['1', '2']) file.batches[id] = await jsonFile(join(root, 'archive', `batch-${id}.json`));
  const key = file.batches['2'][0].decision.payload.stateHash;
  file.blobs[key] = await jsonFile(join(root, 'archive', `blob-${key}.json`));
  const wire = JSON.stringify(file);

  const complete = await audit(wire);
  assert.equal(complete.status, 'VERIFIED'); assert.equal(complete.profileId, profileId);
  const missing = await audit(JSON.stringify({ ...file, batches: { '1': file.batches['1'] } }));
  assert.equal(missing.status, 'INCONCLUSIVE'); assert(missing.issues.some(i => i.code === 'DATA_UNAVAILABLE'));
  const changed = structuredClone(file); changed.batches['2'][0].decision.payload.outcome = 'APPROVED';
  const finding = await audit(JSON.stringify(changed));
  assert.equal(finding.status, 'FINDING'); assert(finding.issues.some(i => i.code === 'TAMPERED_EXPORT'));
  const hints = await audit(JSON.stringify({ ...file, rpcUrl: 'http://127.0.0.1:1', trust: {}, asOf: 'untrusted' }));
  assert.deepEqual(hints, complete);

  const hidden = (await jsonFile(otherTrust)).policyHash;
  assert((await (await fetch(demo.url + '/api/profiles')).json()).some(p => p.id === hidden));
  const visible = await (await fetch(base + '/api/profiles')).json();
  assert(visible.some(p => p.id === profileId)); assert(!visible.some(p => p.id === hidden));
  assert.equal((await post(JSON.stringify({ ...file, profileId: hidden }))).status, 422);
  assert.equal((await post(wire, { origin: 'https://foreign.invalid' })).status, 403);
  const badHost = request(base + '/api/profiles', { headers: { host: 'foreign.invalid' } });
  const hostResponse = once(badHost, 'response'); badHost.end(); const [denied] = await hostResponse;
  assert.equal(denied.statusCode, 403); denied.resume();
  assert.equal((await post(wire, { 'content-type': 'text/plain' })).status, 415);
  for (const invalid of ['{', '{}', JSON.stringify({ ...file, batches: [] }), JSON.stringify({ ...file, blobs: null })]) assert.equal((await post(invalid)).status, 400);
  assert.equal((await fetch(base + '/api/deployment')).status, 404);
  const padded = wire + ' '.repeat(MAX_FILE_BYTES - Buffer.byteLength(wire));
  assert.equal((await audit(padded)).status, 'VERIFIED');
  assert.equal((await post(padded + ' ')).status, 413);
  const streamed = await fetch(base + '/api/audit-file', { method: 'POST', headers, duplex: 'half', body: (async function* () { yield padded; yield ' '; })() });
  assert.equal(streamed.status, 413); assert.equal((await streamed.json()).error, 'FILE_TOO_LARGE');
  const invalidText = await post(JSON.stringify({ ...file, note: '\ud800' }));
  assert.equal(invalidText.status, 400); assert.equal((await invalidText.json()).error, 'INVALID_UNICODE');
  const pending = [];
  try {
    for (let i = 0; i < 2; i++) {
      const received = once(gateway, 'request');
      const stream = request(base + '/api/audit-file', { method: 'POST', headers });
      const response = once(stream, 'response');
      pending.push({ stream, response });
      stream.write('{');
      await received;
    }
    assert.equal((await post(wire)).status, 429);
  } finally {
    for (const { stream } of pending) stream.end(wire.slice(1));
    for (const { response } of pending) { const [r] = await response; r.resume(); assert.equal(r.statusCode, 200); }
  }
  assert.equal((await audit(wire)).status, 'VERIFIED');

  await demo.close(); demo = null;
  assert.equal((await post(wire)).status, 502);
});
