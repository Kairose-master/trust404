import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { hash, canonical, sign } from '../../src/common/crypto.js';
import {
  scope,
  validateTrust,
  validateRequest,
  requestRecord,
  receiptRef,
  evaluatePolicy,
  stateSnapshot,
  makeDecision,
  validateDecision
} from '../../src/policy/policy.js';
import { verifyOne, auditAll } from '../../src/verifier/verify.js';
import { FakeChain } from './fixtures.js';

function creditFixture(evaluatorVersion = 2) {
  const requester = generateKeyPairSync('ed25519');
  const institution = generateKeyPairSync('ed25519');
  const pub = key => key.export({ type: 'spki', format: 'pem' });

  const anchorAddress = '0x' + '11'.repeat(20);
  const creditStateAddress = '0x' + '22'.repeat(20);
  const alice = '0x' + 'aa'.repeat(20);

  const policy = {
    version: 3,
    logId: 'credit-log-1',
    chainId: '31337',
    anchorAddress,
    policyId: 'credit-ltv-v1',
    ruleVersion: 1,
    evaluatorVersion,
    institutionId: 'trust-lending',
    creditStateAddress,
    maxLtvBps: '7000', // 70.00%
    decisionWindowSeconds: 90,
    stateRule: 'RECEIPT_BLOCK_END'
  };

  const trust = {
    policy,
    policyHash: hash('policy-v3', policy),
    publisher: anchorAddress,
    codeHash: '0x' + '33'.repeat(32),
    requesterKeys: { alice: pub(requester.publicKey) },
    institutionKeys: { 'trust-lending': pub(institution.publicKey) }
  };

  const createRequest = (borrowAmount = '80', createdAt = '1000') =>
    requestRecord(
      {
        ...scope(policy),
        requesterId: 'alice',
        institutionId: policy.institutionId,
        subject: alice,
        creditStateAddress,
        borrowAmountAtomic: borrowAmount,
        createdAtMs: createdAt,
        policyHash: trust.policyHash
      },
      'alice',
      requester.privateKey
    );

  return { trust, requester, institution, alice, createRequest, creditStateAddress };
}

test('[TASK-02] LTV 신용 정책 평가: 결정론적 대출 자격 적격/부적격 평가 검증', () => {
  const policy = { maxLtvBps: '7000' };

  // 1. Collateral 100, Debt 0, Borrow 80 => LTV 80% > 70% -> REJECTED (LTV_EXCEEDED)
  const res1 = evaluatePolicy({ collateral: '100', debt: '0' }, { borrowAmountAtomic: '80' }, policy);
  assert.equal(res1.outcome, 'REJECTED');
  assert.equal(res1.reason, 'LTV_EXCEEDED');
  assert.equal(res1.derived.postDebt, '80');
  assert.equal(res1.derived.ltvBps, 8000);

  // 2. Collateral 100, Debt 0, Borrow 50 => LTV 50% <= 70% -> APPROVED (POLICY_SATISFIED)
  const res2 = evaluatePolicy({ collateral: '100', debt: '0' }, { borrowAmountAtomic: '50' }, policy);
  assert.equal(res2.outcome, 'APPROVED');
  assert.equal(res2.reason, 'POLICY_SATISFIED');
  assert.equal(res2.derived.postDebt, '50');
  assert.equal(res2.derived.ltvBps, 5000);

  // 3. Exact boundary: Collateral 100, Borrow 70 => LTV 70% <= 70% -> APPROVED
  const res3 = evaluatePolicy({ collateral: '100', debt: '0' }, { borrowAmountAtomic: '70' }, policy);
  assert.equal(res3.outcome, 'APPROVED');
  assert.equal(res3.reason, 'POLICY_SATISFIED');

  // 4. Boundary exceed: Collateral 10000, Borrow 7001 => 70.01% > 70% -> REJECTED
  const res4 = evaluatePolicy({ collateral: '10000', debt: '0' }, { borrowAmountAtomic: '7001' }, policy);
  assert.equal(res4.outcome, 'REJECTED');
  assert.equal(res4.reason, 'LTV_EXCEEDED');

  const aboveByLessThanOneBps = evaluatePolicy({ collateral: '100000', debt: '1' }, { borrowAmountAtomic: '70000' }, policy);
  assert.equal(aboveByLessThanOneBps.reason, 'LTV_EXCEEDED');

  // 5. Zero collateral => REJECTED (NO_COLLATERAL)
  const res5 = evaluatePolicy({ collateral: '0', debt: '0' }, { borrowAmountAtomic: '10' }, policy);
  assert.equal(res5.outcome, 'REJECTED');
  assert.equal(res5.reason, 'NO_COLLATERAL');

  // 6. Determinism: evaluate 100 times, always identical canonical string
  const canonicalRes = canonical(res1);
  for (let i = 0; i < 100; i++) {
    assert.equal(canonical(evaluatePolicy({ collateral: '100', debt: '0' }, { borrowAmountAtomic: '80' }, policy)), canonicalRes);
  }
});

test('[TASK-03] 상태 스냅샷 및 결정 레코드 스키마 무결성 검증', async () => {
  const f = creditFixture();
  const request = f.createRequest('70001');

  // Validate request
  const validatedReq = validateRequest(request, f.trust);
  assert.equal(validatedReq.borrowAmountAtomic, '70001');
  assert.equal(validatedReq.subject, f.alice);

  // State snapshot
  const snapshot = stateSnapshot({
    chainId: '31337',
    blockNumber: '1234',
    blockHash: '0x' + 'bb'.repeat(32),
    targetContract: f.creditStateAddress,
    subject: f.alice,
    collateral: '100000',
    debt: '0'
  });
  assert.equal(snapshot.collateral, '100000');
  assert.equal(snapshot.debt, '0');

  // Mock reader that returns this snapshot
  const mockReader = {
    creditState: async () => ({ collateral: '100000', debt: '0' })
  };

  const ref = receiptRef({ batchId: '1', blockNumber: '1234', blockHash: '0x' + 'bb'.repeat(32) }, 0);
  const { record: decision, snapshot: createdSnapshot } = await makeDecision(
    request,
    ref,
    f.trust,
    mockReader,
    'trust-lending',
    f.institution.privateKey
  );

  assert.equal(decision.kind, 'DECISION');
  assert.equal(decision.decision.payload.outcome, 'REJECTED');
  assert.equal(decision.decision.payload.reason, 'LTV_EXCEEDED');
  assert.equal(decision.decision.payload.derived.ltvBps, 7000);

  // Validate decision
  const validatedDecision = await validateDecision(
    decision,
    request,
    ref,
    createdSnapshot,
    f.trust,
    mockReader
  );
  assert.equal(validatedDecision.outcome, 'REJECTED');
});

test('기존 LTV v1 증거는 당시 비교 규칙으로 검증하지만 신규 판정은 서명하지 않는다', async () => {
  const f = creditFixture(1);
  const request = f.createRequest('70001');
  const chain = new FakeChain();
  const state = { collateral: '100000', debt: '0' };
  chain.creditState = async () => ({ ...state });
  const ref = receiptRef(chain.add([request]), 0);
  const snapshot = stateSnapshot({
    ...state, ...ref, chainId: f.trust.policy.chainId,
    subject: f.alice, targetContract: f.creditStateAddress
  });
  const payload = {
    ...scope(f.trust.policy),
    requestId: request.requestId,
    policyHash: f.trust.policyHash,
    receiptRef: ref,
    stateHash: hash('state-v3', snapshot),
    outcome: 'APPROVED',
    reason: 'POLICY_SATISFIED',
    derived: { collateral: '100000', currentDebt: '0', requestedDebt: '70001', postDebt: '70001', ltvBps: 7000, maxLtvBps: 7000 }
  };
  const decision = { kind: 'DECISION', decision: sign('decision-v3', 'trust-lending', payload, f.institution.privateKey) };
  chain.add([decision], 110);

  const bundle = {
    request: { batchId: '1', record: request, count: 1, index: 0, proof: [] },
    decision: { batchId: '2', record: decision, count: 1, index: 0, proof: [] },
    snapshot
  };
  assert.equal((await verifyOne(bundle, f.trust, chain)).outcome, 'APPROVED');
  await assert.rejects(makeDecision(request, ref, f.trust, chain, 'trust-lending', f.institution.privateKey), /EVALUATOR_UPGRADE_REQUIRED/);
});

async function ltvPair(collateral = '100000', borrow = '70000') {
  const f = creditFixture();
  const request = f.createRequest(borrow);
  const chain = new FakeChain();
  chain.creditCalls = 0;
  chain.creditState = async () => { chain.creditCalls++; return { collateral, debt: '0' }; };
  const requestMeta = chain.add([request]);
  const ref = receiptRef(requestMeta, 0);
  const { record: decision, snapshot } = await makeDecision(request, ref, f.trust, chain, 'trust-lending', f.institution.privateKey);
  chain.add([decision], 110);
  chain.creditCalls = 0;
  const bundle = {
    request: { batchId: '1', record: request, count: 1, index: 0, proof: [] },
    decision: { batchId: '2', record: decision, count: 1, index: 0, proof: [] },
    snapshot
  };
  const batches = [[request], [decision]];
  const archive = { batch: id => batches[Number(id) - 1], blob: () => snapshot };
  return { ...f, request, decision, snapshot, ref, chain, bundle, archive };
}

test('LTV validateDecision은 reader 미지원/상태 누락을 STATE_UNAVAILABLE로 거부한다', async () => {
  const p = await ltvPair();
  const args = [p.decision, p.request, p.ref, p.snapshot, p.trust];
  await assert.rejects(validateDecision(...args, null), /STATE_UNAVAILABLE/);
  await assert.rejects(validateDecision(...args, {}), /STATE_UNAVAILABLE/);
  await assert.rejects(validateDecision(...args, { creditState: async () => null }), /STATE_UNAVAILABLE/);
  await assert.rejects(validateDecision(...args, { creditState: async () => ({ debt: '0' }) }), /STATE_UNAVAILABLE/);
  await assert.rejects(validateDecision(...args, { creditState: async () => { throw new Error('RPC_UNAVAILABLE'); } }), /RPC_UNAVAILABLE/);
  await assert.rejects(validateDecision(...args, { creditState: async () => ({ collateral: '1', debt: '0' }) }), /STATE_MISMATCH/);
});

test('verifyOne(runtime 없음)은 상태를 정확히 1회만 조회하고 reader 부재는 STATE_UNAVAILABLE', async () => {
  const p = await ltvPair();
  const result = await verifyOne(p.bundle, p.trust, p.chain);
  assert.equal(result.replay.state, 'MATCH');
  assert.equal(p.chain.creditCalls, 1);

  const noReader = Object.create(p.chain);
  noReader.creditState = undefined;
  await assert.rejects(verifyOne(p.bundle, p.trust, noReader), /STATE_UNAVAILABLE/);

  const mismatch = Object.create(p.chain);
  mismatch.creditState = async () => ({ collateral: '5', debt: '0' });
  await assert.rejects(verifyOne(p.bundle, p.trust, mismatch), /STATE_MISMATCH/);
});

test('verifyOne(runtime)은 독립 replayStateAtBlock 결과를 블록/해시/값으로 대조한다', async () => {
  const p = await ltvPair();
  const mk = over => ({
    replayStateAtBlock: async () => ({
      collateral: p.snapshot.collateral, debt: p.snapshot.debt,
      blockNumber: p.ref.blockNumber, blockHash: p.ref.blockHash, ...over
    })
  });
  assert.equal((await verifyOne(p.bundle, p.trust, p.chain, mk({}))).replay.state, 'MATCH');
  await assert.rejects(verifyOne(p.bundle, p.trust, p.chain, mk({ collateral: '1' })), /STATE_MISMATCH/);
  await assert.rejects(verifyOne(p.bundle, p.trust, p.chain, mk({ blockHash: '0x' + 'ee'.repeat(32) })), /REORG/);
  await assert.rejects(verifyOne(p.bundle, p.trust, p.chain, mk({ blockNumber: '99' })), /REORG/);
  let reorg = false;
  p.chain.assertCanonical = async () => { if (reorg) throw new Error('REORG'); };
  const runtime = { replayStateAtBlock: async () => { reorg = true; return mk({}).replayStateAtBlock(); } };
  await assert.rejects(verifyOne(p.bundle, p.trust, p.chain, runtime), /REORG/);
});

test('auditAll은 LTV 결정마다 reader 상태를 1회 조회하며 reader 부재는 INCONCLUSIVE', async () => {
  const p = await ltvPair();
  const report = await auditAll(p.archive, p.trust, p.chain);
  assert.equal(report.status, 'VERIFIED');
  assert.equal(p.chain.creditCalls, 1);

  const noReader = Object.create(p.chain);
  noReader.creditState = undefined;
  const broken = await auditAll(p.archive, p.trust, noReader);
  assert.equal(broken.status, 'INCONCLUSIVE');
  assert.ok(broken.issues.some(i => i.code === 'STATE_UNAVAILABLE'));
  assert.equal(broken.complete, false);
});
