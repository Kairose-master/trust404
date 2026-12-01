import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Archive, EvidenceStore } from '../../src/storage/store.js';
import { createEvidenceServer } from '../../src/server/server.js';
import { canonical } from '../../src/common/crypto.js';
import { verifyOne, auditAll } from '../../src/verifier/verify.js';
import { fixture, FakeChain } from './fixtures.js';

test('SQLite 저장소: 프로세스 재시작 시 멱등성 유지, 동결된 배치 및 독립 아카이브 보존', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trust404-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = fixture(), chain = new FakeChain(), archive = new Archive(join(dir, 'archive')), db = join(dir, 'records.sqlite');
  let store = new EvidenceStore(db, archive, f.trust);
  const request = f.request(); store.submit(request);
  const first = await store.prepare(chain); store.close();
  store = new EvidenceStore(db, archive, f.trust);
  assert.equal(store.submit(request).duplicate, true); assert.deepEqual(await store.prepare(chain), first);
  await assert.rejects(store.decide(request.requestId, chain, 'company', f.institution.privateKey), /BATCH_UNAVAILABLE/);
  chain.add(archive.batch('1'));
  await assert.rejects(store.decide(request.requestId, chain, 'company', f.requester.privateKey), /INVALID_SIGNATURE/);
  const decision = await store.decide(request.requestId, chain, 'company', f.institution.privateKey);
  assert.deepEqual(await store.decide(request.requestId, chain, 'company', f.institution.privateKey), decision);
  await store.prepare(chain); chain.add(archive.batch('2'), 110);
  assert.equal((await verifyOne(store.bundle(request.requestId), f.trust, chain)).ok, true);
  store.close(); assert.equal((await auditAll(archive, f.trust, chain)).ok, true);
});
test('HTTP API: 쓰기 요청 시 인증(Bearer) 및 정규 페이로드 필수 검증', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trust404-http-'));
  const f = fixture(), store = new EvidenceStore(join(dir, 'records.sqlite'), new Archive(join(dir, 'archive')), f.trust);
  const token = 'a'.repeat(32), server = createEvidenceServer({ store, reader: {}, writeToken: token });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/v3/requests`, record = f.request();
  assert.equal((await fetch(url, { method: 'POST', body: canonical(record) })).status, 401);
  const headers = { authorization: `Bearer ${token}` };
  assert.equal((await fetch(url, { method: 'POST', headers, body: canonical(record) })).status, 200);
  assert.equal((await fetch(url, { method: 'POST', headers, body: JSON.stringify(record, null, 2) })).status, 400);
});

test('체인 포크/등록자(Publisher) 불일치 시 후속 배치 준비 차단 검증', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trust404-fork-'));
  const f = fixture(), chain = new FakeChain(), archive = new Archive(join(dir, 'archive'));
  const store = new EvidenceStore(join(dir, 'records.sqlite'), new Archive(join(dir, 'archive')), f.trust);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.submit(f.request()); await store.prepare(chain);
  chain.add([f.request('70000000')]);
  store.submit(f.request('50000000', '2'));
  await assert.rejects(store.prepare(chain), /ANCHOR_MISMATCH/);
});
