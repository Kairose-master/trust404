// Adversarial review of the verifier's trust, latency, simulation and omission-audit
// features. Every receipt here is freshly built and signed with throwaway Ed25519 keys,
// so an attacker who controls the issuer key (but not the anchored roots) is modelled.
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  base58,
  decisionMessage,
  decisionRecord,
  evaluate,
  hex,
  leaf,
  objectDigest,
  requestMessage,
  requestRecord,
  signedBytes,
  tree,
  version,
} from '../core/protocol.mjs';
import { verifyReceipt } from '../core/verifier.mjs';
import { validTrustProfile } from '../core/trust.mjs';
import { auditCoverage } from '../core/audit.mjs';
import { parseEvidenceJSON } from '../core/json.mjs';

// ---------------------------------------------------------------- fixture builder
const keys = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return {
    privateKey,
    pub,
    seed: privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32),
    address: base58(pub),
  };
};
const addr = () => base58(randomBytes(32));
const signAs = (pair, kind, msg) => hex(sign(null, signedBytes(kind, msg), pair.privateKey));
const firstFail = (v) => v.checks.find((c) => c.ok === false)?.id;

// Amounts: <=100 approved by policy, >100 LIMIT_EXCEEDED.
async function world() {
  const agent = keys(),
    issuer = keys(),
    allowed = addr();
  const context = { genesisHash: addr(), programId: addr(), publisher: issuer.address };
  const policy = {
    id: 'agent-payments-v1',
    asset: 'USDC',
    mint: addr(),
    decimals: 6,
    perPaymentLimitMinor: '100',
    allowedRecipients: [allowed],
  };
  return { agent, issuer, allowed, context, policy, policyHash: await objectDigest(policy) };
}

function draft(w, overrides = {}, i = 0) {
  const r = {
    schema: version,
    context: w.context,
    issuer: w.issuer.address,
    policy: w.policy,
    request: {
      id: 'PAY-' + i,
      agent: 'Atlas',
      agentKey: w.agent.address,
      merchant: 'Northstar',
      recipient: w.allowed,
      amountMinor: '150',
      asset: w.policy.asset,
      mint: w.policy.mint,
      decimals: w.policy.decimals,
      ...overrides,
    },
    decision: { policyHash: w.policyHash, issuedAt: '2026-11-23T03:20:00Z' },
    proofs: {},
  };
  r.requestSignature = signAs(w.agent, 'request', requestMessage(r));
  return r;
}

// Build a request batch and a decision batch. `decide(r, i)` returns the decision
// fields { reasonCode, simulation? } the (possibly malicious) issuer chooses to sign.
async function anchor(w, receipts, decide, opts = {}) {
  const reqBatchId = opts.reqBatchId ?? '1',
    decBatchId = opts.decBatchId ?? '2';
  const reqSlot = opts.reqSlot ?? '1000',
    decSlot = opts.decSlot ?? '1010';
  const reqTree = await tree(receipts.map(requestRecord));
  const reqBatch = { batchId: reqBatchId, slot: reqSlot, count: receipts.length, root: reqTree.root };
  for (const [i, r] of receipts.entries()) {
    r.proofs.request = { batchId: reqBatchId, index: i, siblings: reqTree.paths[i] };
    const fields = decide(r, i);
    r.decision.reasonCode = fields.reasonCode;
    r.decision.requestLeaf = await leaf(requestRecord(r));
    r.decision.requestRef = { batchId: reqBatchId, slot: reqSlot, root: reqTree.root, index: i };
    if (fields.simulation) r.decision.simulation = fields.simulation;
    r.signature = signAs(w.issuer, 'decision', decisionMessage(r));
  }
  const extra = opts.extraDecisionLeaves ?? [];
  const decTree = await tree([...receipts.map(decisionRecord), ...extra]);
  const decBatch = {
    batchId: decBatchId,
    slot: decSlot,
    count: receipts.length + extra.length,
    root: decTree.root,
  };
  for (const [i, r] of receipts.entries())
    r.proofs.decision = { batchId: decBatchId, index: i, siblings: decTree.paths[i] };
  const trust = {
    source: 'adversarial-test',
    context: w.context,
    issuer: w.issuer.address,
    agentKeys: [w.agent.address],
    policyHash: w.policyHash,
    batches: [reqBatch, decBatch],
  };
  return { receipts, trust, reqBatch, decBatch };
}
const honest = (r) => ({ reasonCode: evaluate(r.request, r.policy) });
const simulated = (slot, error = 'TokenInsufficientFunds') => () => ({
  reasonCode: 'SIMULATION_FAILED',
  simulation: { slot, error },
});

// ------------------------------------------------------------ baseline sanity
test('fixture: an honest policy refusal and an in-window simulation refusal both verify', async () => {
  const w = await world();
  const { receipts, trust } = await anchor(w, [draft(w)], honest);
  const v = await verifyReceipt(receipts[0], trust);
  assert.equal(v.ok, true);
  assert.equal(v.reasonCode, 'LIMIT_EXCEEDED');
  assert.equal(v.evidence, 'policy-replay');

  const s = await anchor(w, [draft(w, { amountMinor: '100' })], simulated('1005'));
  const sv = await verifyReceipt(s.receipts[0], s.trust);
  assert.equal(sv.ok, true);
  assert.equal(sv.reasonCode, 'SIMULATION_FAILED');
  assert.equal(sv.evidence, 'issuer-simulation');
});

// ------------------------------------------------------------ no default trust
test('no default trust: undefined, null, the receipt itself, and non-objects are refused', async () => {
  const w = await world();
  const { receipts, trust } = await anchor(w, [draft(w)], honest);
  const r = receipts[0];
  for (const t of [undefined, null, r, {}, [], 'trust', 0, false, [trust]]) {
    const v = await verifyReceipt(r, t);
    assert.equal(v.ok, false);
    assert.equal(firstFail(v), 'profile');
    assert.equal(v.reasonCode, null);
  }
  // A receipt that embeds a profile cannot use it.
  const v = await verifyReceipt({ ...r, trust }, undefined);
  assert.equal(firstFail(v), 'profile');
});

test('a profile pinned to a different issuer key rejects a correctly self-anchored receipt', async () => {
  const w = await world();
  const { receipts, trust } = await anchor(w, [draft(w)], honest);
  const other = { ...trust, issuer: keys().address };
  assert.equal(firstFail(await verifyReceipt(receipts[0], other)), 'profile');
});

// ---------------------------------------------------- SIMULATION_FAILED attacks
test('simulation slot must lie in [request slot, decision slot], inclusive', async () => {
  const w = await world();
  for (const [slot, ok] of [
    ['999', false], // before the request anchor
    ['1000', true], // exactly the request slot
    ['1005', true],
    ['1010', true], // exactly the decision slot
    ['1011', false], // after the decision anchor
    ['0', false],
    ['18446744073709551615', false],
  ]) {
    const { receipts, trust } = await anchor(w, [draft(w, { amountMinor: '1' })], simulated(slot));
    const v = await verifyReceipt(receipts[0], trust);
    assert.equal(v.ok, ok, 'slot ' + slot);
    if (!ok) {
      assert.equal(firstFail(v), 'replay', 'slot ' + slot);
      assert.match(v.checks[5].detail, /밖입니다/);
    }
  }
});

test('SIMULATION_FAILED is rejected when the policy itself would refuse', async () => {
  const w = await world();
  for (const overrides of [
    { amountMinor: '101' }, // LIMIT_EXCEEDED
    { recipient: addr() }, // MERCHANT_NOT_ALLOWED
    { mint: addr() }, // ASSET_NOT_ALLOWED
  ]) {
    const { receipts, trust } = await anchor(w, [draft(w, overrides)], simulated('1005'));
    const v = await verifyReceipt(receipts[0], trust);
    assert.equal(v.ok, false, JSON.stringify(overrides));
    assert.equal(firstFail(v), 'replay');
    assert.equal(v.evidence, 'policy-replay');
    assert.notEqual(v.reasonCode, 'SIMULATION_FAILED');
  }
});

test('a policy refusal carrying a simulation field is rejected even when signed and anchored', async () => {
  const w = await world();
  const { receipts, trust } = await anchor(w, [draft(w)], () => ({
    reasonCode: 'LIMIT_EXCEEDED',
    simulation: { slot: '1005', error: 'x' },
  }));
  assert.equal(firstFail(await verifyReceipt(receipts[0], trust)), 'profile');
});

test('SIMULATION_FAILED without a well-formed simulation object is rejected', async () => {
  const w = await world();
  for (const simulation of [
    undefined,
    null,
    {},
    { slot: '1005' },
    { error: 'x' },
    { slot: 1005, error: 'x' },
    { slot: '01005', error: 'x' },
    { slot: '1005', error: '' },
    { slot: '1005', error: 'a'.repeat(97) },
    { slot: '1005', error: 'line\nbreak' },
    { slot: '1005', error: 'x', logs: [] },
    { slot: '1005', error: 42 },
    ['1005', 'x'],
  ]) {
    const { receipts, trust } = await anchor(w, [draft(w, { amountMinor: '1' })], () => ({
      reasonCode: 'SIMULATION_FAILED',
      ...(simulation === undefined ? {} : { simulation }),
    }));
    const v = await verifyReceipt(receipts[0], trust);
    assert.equal(firstFail(v), 'profile', JSON.stringify(simulation));
  }
  // 96 characters is the documented maximum and is accepted.
  const ok = await anchor(w, [draft(w, { amountMinor: '1' })], simulated('1005', 'e'.repeat(96)));
  assert.equal((await verifyReceipt(ok.receipts[0], ok.trust)).ok, true);
});

test('an APPROVED reason code, or a policy code on an approvable request, never verifies', async () => {
  const w = await world();
  const approved = await anchor(w, [draft(w, { amountMinor: '1' })], () => ({ reasonCode: 'APPROVED' }));
  assert.equal(firstFail(await verifyReceipt(approved.receipts[0], approved.trust)), 'profile');
  for (const reasonCode of ['LIMIT_EXCEEDED', 'MERCHANT_NOT_ALLOWED', 'ASSET_NOT_ALLOWED']) {
    const { receipts, trust } = await anchor(w, [draft(w, { amountMinor: '1' })], () => ({ reasonCode }));
    const v = await verifyReceipt(receipts[0], trust);
    assert.equal(firstFail(v), 'replay', reasonCode);
    assert.equal(v.reasonCode, 'APPROVED');
  }
});

test('issuer swapping the reason code after anchoring breaks the decision inclusion', async () => {
  const w = await world();
  const { receipts, trust } = await anchor(w, [draft(w, { amountMinor: '1' })], simulated('1005'));
  const r = structuredClone(receipts[0]);
  // Re-sign with the genuine issuer key but a different story: the anchored leaf no longer matches.
  for (const mutate of [
    (d) => (d.simulation.error = 'BlockhashNotFound'),
    (d) => (d.simulation.slot = '1006'),
  ]) {
    const x = structuredClone(r);
    mutate(x.decision);
    x.signature = signAs(w.issuer, 'decision', decisionMessage(x));
    assert.equal(firstFail(await verifyReceipt(x, trust)), 'decision');
  }
  // Swap SIMULATION_FAILED -> LIMIT_EXCEEDED (drop the simulation): also not anchored.
  const swapped = structuredClone(r);
  delete swapped.decision.simulation;
  swapped.decision.reasonCode = 'LIMIT_EXCEEDED';
  swapped.signature = signAs(w.issuer, 'decision', decisionMessage(swapped));
  assert.equal(firstFail(await verifyReceipt(swapped, trust)), 'decision');
  // Without re-signing, the issuer signature check catches it first.
  const unsigned = structuredClone(r);
  unsigned.decision.simulation.error = 'other';
  assert.equal(firstFail(await verifyReceipt(unsigned, trust)), 'issuer');
});

// ---------------------------------------------------------- ASSET_NOT_ALLOWED
test('ASSET_NOT_ALLOWED replays for mint, ticker and decimals mismatches and takes precedence', async () => {
  const w = await world();
  for (const overrides of [
    { mint: addr() },
    { asset: 'USDT' },
    { decimals: 9 },
    { mint: addr(), recipient: addr(), amountMinor: '99999' }, // all three rules fail
  ]) {
    const { receipts, trust } = await anchor(w, [draft(w, overrides)], honest);
    const v = await verifyReceipt(receipts[0], trust);
    assert.equal(v.ok, true, JSON.stringify(overrides));
    assert.equal(v.reasonCode, 'ASSET_NOT_ALLOWED');
  }
  // Claiming a lower-precedence refusal for an asset mismatch fails replay.
  const lie = await anchor(w, [draft(w, { mint: addr(), amountMinor: '999' })], () => ({
    reasonCode: 'LIMIT_EXCEEDED',
  }));
  const v = await verifyReceipt(lie.receipts[0], lie.trust);
  assert.equal(firstFail(v), 'replay');
  assert.equal(v.reasonCode, 'ASSET_NOT_ALLOWED');
});

// ---------------------------------------------------------- maxDecisionSlots
test('default latency bound is 225 slots, inclusive', async () => {
  const w = await world();
  for (const [decSlot, ok] of [
    ['1225', true],
    ['1226', false],
  ]) {
    const { receipts, trust } = await anchor(w, [draft(w)], honest, { decSlot });
    const v = await verifyReceipt(receipts[0], trust);
    assert.equal(v.ok, ok, decSlot);
    if (!ok) assert.equal(firstFail(v), 'decision');
  }
});

test('huge and minimal maxDecisionSlots values behave without overflow', async () => {
  const w = await world();
  const { receipts, trust } = await anchor(w, [draft(w)], honest, {
    reqSlot: '0',
    decSlot: '18446744073709551615',
  });
  assert.equal(
    (await verifyReceipt(receipts[0], { ...trust, maxDecisionSlots: '18446744073709551615' })).ok,
    true
  );
  assert.equal(firstFail(await verifyReceipt(receipts[0], trust)), 'decision');
  const near = await anchor(w, [draft(w)], honest, { reqSlot: '5', decSlot: '6' });
  assert.equal((await verifyReceipt(near.receipts[0], { ...near.trust, maxDecisionSlots: '1' })).ok, true);
  for (const bad of ['18446744073709551616', '-1', '1.5', '1e3', ' 225', '0', '00', '', null, 225])
    assert.equal(validTrustProfile({ ...trust, maxDecisionSlots: bad }), false, String(bad));
});

test('a simulation refusal is also subject to the latency bound', async () => {
  const w = await world();
  const { receipts, trust } = await anchor(w, [draft(w, { amountMinor: '1' })], simulated('1500'), {
    decSlot: '2000',
  });
  assert.equal(firstFail(await verifyReceipt(receipts[0], trust)), 'decision');
  assert.equal((await verifyReceipt(receipts[0], { ...trust, maxDecisionSlots: '1000' })).ok, true);
});

// ---------------------------------------------------------------- lastBatchId
test('lastBatchId requires exactly batches 1..lastBatchId', async () => {
  const w = await world();
  const { trust } = await anchor(w, [draft(w)], honest);
  const b = (batchId, slot) => ({ ...trust.batches[0], batchId, slot });
  for (const [batches, last, ok] of [
    [[b('1', '1'), b('2', '2')], '2', true],
    [[b('2', '2'), b('1', '1')], '2', true], // order does not matter
    [[b('1', '1'), b('3', '3')], '2', false], // gap: 2 missing, 3 beyond
    [[b('1', '1'), b('3', '3')], '3', false], // gap: 2 missing
    [[b('2', '2'), b('3', '3')], '2', false], // 1 missing
    [[b('1', '1'), b('2', '2')], '3', false], // registry ahead of profile
    [[b('1', '1'), b('2', '2')], '1', false],
    [[b('1', '1'), b('2', '2')], '02', false],
    [[b('1', '1'), b('2', '2')], 2, false],
    [[b('1', '1')], '18446744073709551615', false],
  ])
    assert.equal(
      validTrustProfile({ ...trust, batches, lastBatchId: last }),
      ok,
      JSON.stringify([batches.map((x) => x.batchId), last])
    );
});

// ------------------------------------------------------------- auditCoverage
test('audit: duplicate receipts do not double count leaves', async () => {
  const w = await world();
  const { receipts, trust } = await anchor(w, [draft(w, {}, 0), draft(w, {}, 1)], honest);
  const complete = { ...trust, lastBatchId: '2' };
  const dup = await auditCoverage(complete, [receipts[0], receipts[0], structuredClone(receipts[0])]);
  assert.equal(dup.ok, false);
  assert.deepEqual(
    dup.unexplained.map((b) => [b.batchId, b.explained, b.missing]),
    [
      ['1', 1, 1],
      ['2', 1, 1],
    ]
  );
  const full = await auditCoverage(complete, [...receipts, receipts[1]]);
  assert.equal(full.ok, true);
  assert.deepEqual(full.unexplained, []);
});

test('audit: -0 proof index cannot be used to claim an extra leaf', async () => {
  const w = await world();
  const { receipts, trust } = await anchor(w, [draft(w, {}, 0), draft(w, {}, 1)], honest);
  const neg = parseEvidenceJSON(
    JSON.stringify(receipts[0]).replace('"index":0,"siblings"', '"index":-0,"siblings"')
  );
  const res = await auditCoverage({ ...trust, lastBatchId: '2' }, [receipts[0], neg]);
  assert.deepEqual(
    res.unexplained.map((b) => [b.batchId, b.explained]),
    [
      ['1', 1],
      ['2', 1],
    ]
  );
});

test('audit: an extra anchored leaf the issuer did not disclose is reported', async () => {
  const w = await world();
  const hidden = { domain: version + '/decision', message: { withheld: true }, signature: '00' };
  const { receipts, trust } = await anchor(w, [draft(w)], honest, { extraDecisionLeaves: [hidden] });
  const res = await auditCoverage({ ...trust, lastBatchId: '2' }, receipts);
  assert.equal(res.ok, false);
  assert.deepEqual(res.unexplained, [{ batchId: '2', count: 2, explained: 1, missing: 1 }]);
});

test('audit: a receipt anchored in a batch the profile does not list fails and explains nothing', async () => {
  const w = await world();
  const listed = await anchor(w, [draft(w, {}, 0)], honest);
  const foreign = await anchor(w, [draft(w, {}, 1)], honest, { reqBatchId: '3', decBatchId: '4' });
  const res = await auditCoverage({ ...listed.trust, lastBatchId: '2' }, [
    ...listed.receipts,
    ...foreign.receipts,
  ]);
  assert.equal(res.ok, false);
  assert.deepEqual(
    res.receipts.map((r) => r.ok),
    [true, false]
  );
  assert.deepEqual(res.unexplained, []);
});

test('audit: malformed inputs fail closed rather than throwing mid-audit', async () => {
  const w = await world();
  const { receipts, trust } = await anchor(w, [draft(w)], honest);
  const complete = { ...trust, lastBatchId: '2' };
  await assert.rejects(auditCoverage(trust, receipts), /lastBatchId/);
  await assert.rejects(auditCoverage({ ...trust, lastBatchId: '3' }, receipts), /lastBatchId/);
  await assert.rejects(auditCoverage(complete, { 0: receipts[0], length: 1 }), /array/);
  await assert.rejects(auditCoverage(complete, null), /array/);
  // eslint-disable-next-line no-sparse-arrays
  const res = await auditCoverage(complete, [null, 'x', , {}, receipts[0]]);
  assert.equal(res.ok, false);
  assert.deepEqual(
    res.receipts.map((r) => r.ok),
    [false, false, false, false, true]
  );
  assert.deepEqual(res.unexplained, []);
  // A completely empty disclosure leaves every anchored leaf unexplained.
  const empty = await auditCoverage(complete, []);
  assert.equal(empty.ok, false);
  assert.equal(empty.unexplained.reduce((n, b) => n + b.missing, 0), 2);
});

// ------------------------------------------------------- prototype-style keys
test('__proto__, constructor and prototype keys in JSON are own fields and fail closed', async () => {
  const w = await world();
  const { receipts, trust } = await anchor(w, [draft(w)], honest);
  const r = receipts[0];
  const inject = (obj, key, at) => {
    const text = JSON.stringify(obj);
    return parseEvidenceJSON(text.replace(at, at + JSON.stringify(key) + ':{"x":1},'));
  };
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    const t = inject(trust, key, '{');
    assert.equal(Object.hasOwn(t, key), true);
    assert.equal(validTrustProfile(t), false, 'trust ' + key);
    assert.equal(firstFail(await verifyReceipt(r, t)), 'profile');
    const tc = inject(trust, key, '"context":{');
    assert.equal(validTrustProfile(tc), false, 'trust.context ' + key);
    const tb = inject(trust, key, '"batches":[{');
    assert.equal(validTrustProfile(tb), false, 'trust.batches ' + key);
    for (const at of ['{', '"request":{', '"decision":{', '"proofs":{', '"context":{', '"policy":{']) {
      const x = inject(r, key, at);
      assert.equal(firstFail(await verifyReceipt(x, trust)), 'profile', key + ' at ' + at);
    }
  }
  // The pollution attempt did not leak onto Object.prototype.
  assert.equal({}.x, undefined);
  // Duplicate __proto__ keys are also rejected by the importer.
  assert.throws(() => parseEvidenceJSON('{"__proto__":1,"__proto__":2}'), /Duplicate/);
  assert.throws(() => parseEvidenceJSON('{"__proto__":1,"\\u005f_proto__":2}'), /Duplicate/);
});

test('a __proto__ field that sets maxDecisionSlots via JSON does not relax the latency bound', async () => {
  const w = await world();
  const { receipts, trust } = await anchor(w, [draft(w)], honest, { decSlot: '5000' });
  const t = parseEvidenceJSON(
    JSON.stringify(trust).replace('{', '{"__proto__":{"maxDecisionSlots":"999999"},')
  );
  assert.equal(firstFail(await verifyReceipt(receipts[0], t)), 'profile');
});

test(
  'fixed: an inherited (non-own) maxDecisionSlots relaxes the latency bound that validation never saw',
  async () => {
    const w = await world();
    const { receipts, trust } = await anchor(w, [draft(w)], honest, { decSlot: '5000' });
    // validTrustProfile only inspects own keys, so this object is "valid" with the default bound.
    const t = Object.assign(Object.create({ maxDecisionSlots: '999999' }), trust);
    assert.equal(validTrustProfile(t), true);
    // Expected: the default 225-slot bound applies and the 4000-slot delay is rejected.
    assert.equal(firstFail(await verifyReceipt(receipts[0], t)), 'decision');
  }
);

// ------------------------------------------------------------------ case.mjs
const caseTool = fileURLToPath(new URL('../tools/case.mjs', import.meta.url));
async function caseWorld() {
  const dir = await mkdtemp(join(tmpdir(), 'trust404-adv-'));
  const save = async (name, value) => {
    const path = join(dir, name);
    await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
    return path;
  };
  const run = (...args) =>
    JSON.parse(
      execFileSync(process.execPath, [caseTool, ...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    );
  const kp = async (name) => {
    const k = keys();
    return { ...k, file: await save(name, Array.from(Buffer.concat([k.seed, k.pub]))) };
  };
  const agent = await kp('agent'),
    issuer = await kp('issuer'),
    to = addr(),
    mint = addr();
  const context = { genesisHash: addr(), programId: addr(), publisher: issuer.address };
  const policy = {
    id: 'agent-payments-v1',
    asset: 'TEST',
    mint,
    decimals: 6,
    perPaymentLimitMinor: '100',
    allowedRecipients: [to],
  };
  const config = { context, policy, issuer: issuer.address, agentKeys: [agent.address] };
  const cfg = await save('cfg', config);
  const request = {
    agent: 'buyer',
    agentKey: agent.address,
    id: 'pay-1',
    merchant: 'supplier',
    recipient: to,
    amountMinor: '100',
    mint,
    asset: 'TEST',
    decimals: 6,
  };
  const draftOut = run('request', cfg, await save('request', request), agent.file, '1');
  const draftFile = await save('draft', draftOut);
  const observation = (batch, slot) => ({ commitment: 'finalized', context, ...batch, slot });
  const first = await save('first', observation(draftOut.batch, '80'));
  let n = 0;
  const sim = (extra, drop = []) => {
    const value = {
      kind: 'payment-simulation',
      genesisHash: context.genesisHash,
      requestLeaf: draftOut.batch.root,
      slot: '81',
      ok: false,
      error: 'TokenInsufficientFunds',
      ...extra,
    };
    for (const k of drop) delete value[k];
    return save('sim-' + n++, value);
  };
  return {
    dir,
    save,
    run,
    cfg,
    config,
    context,
    issuer,
    draftFile,
    first,
    observation,
    sim,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

test('case decide: simulation observations are bound to cluster, request and request slot', async () => {
  const c = await caseWorld();
  try {
    const decide = (simFile) => c.run('decide', c.cfg, c.draftFile, c.first, c.issuer.file, '2', simFile);
    for (const [extra, pattern] of [
      [{ slot: '79' }, /does not match/], // before the request anchor
      [{ genesisHash: addr() }, /does not match/],
      [{ kind: 'other' }, /does not match/],
      [{ slot: '081' }, /does not match/],
      [{ error: '' }, /Malformed simulation error/],
      [{ error: 'e'.repeat(97) }, /Malformed simulation error/],
      [{ error: 7 }, /Malformed simulation error/],
    ])
    {
      const file = await c.sim(extra);
      assert.throws(() => decide(file), pattern, JSON.stringify(extra));
    }
  } finally {
    await c.cleanup();
  }
});

test('case decide + profile: a simulation refusal round-trips through registry-backed profile and audit', async () => {
  const c = await caseWorld();
  try {
    const out = c.run('decide', c.cfg, c.draftFile, c.first, c.issuer.file, '2', await c.sim({ slot: '80' }));
    const last = await c.save('last', c.observation(out.batch, '82'));
    const registry = await c.save('registry', {
      context: c.context,
      commitment: 'finalized',
      slot: '90',
      lastBatchId: '2',
    });
    const profile = c.run('profile', c.cfg, c.first, last, registry);
    assert.equal(profile.lastBatchId, '2');
    const v = await verifyReceipt(out.receipt, profile);
    assert.equal(v.ok, true);
    assert.equal(v.reasonCode, 'SIMULATION_FAILED');
    const audit = await auditCoverage(profile, [out.receipt]);
    assert.equal(audit.ok, true);
    // A registry from a different program or a non-finalized read is refused.
    for (const bad of [
      { context: { ...c.context, programId: addr() }, commitment: 'finalized', lastBatchId: '2' },
      { context: c.context, commitment: 'confirmed', lastBatchId: '2' },
      { context: c.context, commitment: 'finalized', lastBatchId: '1' },
      { context: c.context, commitment: 'finalized', lastBatchId: '02' },
    ]) {
      const file = await c.save('registry-bad', bad);
      assert.throws(() => c.run('profile', c.cfg, c.first, last, file), /observation|finalized|does not list/i, JSON.stringify(bad));
    }
  } finally {
    await c.cleanup();
  }
});

test('case profile: an invalid maxDecisionSlots in the config yields a profile the verifier refuses', async () => {
  const c = await caseWorld();
  try {
    const out = c.run('decide', c.cfg, c.draftFile, c.first, c.issuer.file, '2', await c.sim({}));
    const last = await c.save('last', c.observation(out.batch, '82'));
    const cfg = await c.save('cfg2', { ...c.config, maxDecisionSlots: 225 });
    const profile = c.run('profile', cfg, c.first, last);
    assert.equal(validTrustProfile(profile), false);
    assert.equal(firstFail(await verifyReceipt(out.receipt, profile)), 'profile');
  } finally {
    await c.cleanup();
  }
});

// The issuer CLI must not sign and print a SIMULATION_FAILED receipt that no verifier
// can accept. Each case below is accepted by case.mjs but fails validDecisionShape.
for (const [name, extra] of [
  ['slot above u64::MAX', { slot: '99999999999999999999' }],
  ['control character in error', { error: 'Instruction 1:\nTokenInsufficientFunds' }],
  ['JSON number slot', { slot: 81 }],
]) {
  test(
    `fixed: case decide signs an unverifiable SIMULATION_FAILED receipt (${name})`,
    async () => {
      const c = await caseWorld();
      try {
        const file = await c.sim(extra);
        assert.throws(
          () => c.run('decide', c.cfg, c.draftFile, c.first, c.issuer.file, '2', file),
          /simulation/i
        );
      } finally {
        await c.cleanup();
      }
    }
  );
}

test(
  'fixed: case decide treats a simulation observation without a boolean ok as a failure',
  async () => {
    const c = await caseWorld();
    try {
      // `ok` is absent: the observation never said the simulation failed.
      const path = await c.sim({ error: 'whatever' }, ['ok']);
      assert.throws(
        () => c.run('decide', c.cfg, c.draftFile, c.first, c.issuer.file, '2', path),
        /simulation/i
      );
    } finally {
      await c.cleanup();
    }
  }
);
