import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { base58 } from '../core/protocol.mjs';
import { verifyReceipt } from '../core/verifier.mjs';

test('gateway and auditor CLI exchange files with external checkpoints and issuer-provided evidence', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'trust404-test-'));
  const run = (...args) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [fileURLToPath(new URL('../tools/case.mjs', import.meta.url)), ...args],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
      )
    );
  const save = async (name, value) => {
    const path = join(dir, name);
    await writeFile(path, JSON.stringify(value), { mode: 0o600 });
    return path;
  };
  const keys = async (name) => {
    const pair = generateKeyPairSync('ed25519'),
      pub = pair.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
    const raw = Buffer.concat([
      pair.privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32),
      pub,
    ]);
    return { address: base58(pub), file: await save(name, Array.from(raw)) };
  };
  const addr = () => base58(randomBytes(32));
  try {
    const agent = await keys('agent'),
      issuer = await keys('issuer'),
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
    const cfg = await save('cfg', {
      context,
      policy,
      issuer: issuer.address,
      agentKeys: [agent.address],
    });
    const request = {
      agent: 'buyer',
      agentKey: agent.address,
      id: 'pay-1',
      merchant: 'supplier',
      recipient: to,
      amountMinor: '101',
      mint,
      asset: 'TEST',
      decimals: 6,
    };
    const requestFile = await save('request', request);
    const draft = run('request', cfg, requestFile, agent.file, '13');
    const draftFile = await save('draft', draft);
    const observation = (batch, slot) => ({ commitment: 'finalized', context, ...batch, slot });
    const first = await save('first', observation(draft.batch, '80'));
    const decision = run('decide', cfg, draftFile, first, issuer.file, '16');
    const last = await save('last', observation(decision.batch, '82'));
    const profile = run('profile', cfg, first, last);
    assert.equal((await verifyReceipt(decision.receipt, profile)).ok, true);
    assert.equal((await verifyReceipt(decision.receipt)).ok, false);
    const changed = structuredClone(draft);
    changed.receipt.request.amountMinor = '102';
    const forged = await save('forged', changed);
    assert.throws(
      () => run('decide', cfg, forged, first, issuer.file, '16'),
      /Invalid agent signature/
    );
    const different = await save('different', {
      ...observation(draft.batch, '80'),
      context: { ...context, programId: addr() },
    });
    assert.throws(
      () => run('profile', cfg, different, last),
      /another cluster, program or publisher/
    );
    const permissible = await save('ok-request', { ...request, amountMinor: '100' });
    const ok = run('request', cfg, permissible, agent.file, '17');
    const okDraft = await save('ok-draft', ok),
      okObserve = await save('ok-observe', observation(ok.batch, '85'));
    assert.throws(
      () => run('decide', cfg, okDraft, okObserve, issuer.file, '18'),
      /permit this request/
    );

    // Policy passes but the issuer's simulateTransaction run failed.
    const sim = (extra) => ({
      kind: 'payment-simulation',
      genesisHash: context.genesisHash,
      requestLeaf: ok.batch.root,
      feePayer: agent.address,
      slot: '86',
      ok: false,
      error: 'Instruction 1: TokenInsufficientFunds',
      unitsConsumed: 1000,
      logs: [],
      ...extra,
    });
    const simFile = await save('sim', sim());
    const refused = run('decide', cfg, okDraft, okObserve, issuer.file, '18', simFile);
    assert.equal(refused.receipt.decision.reasonCode, 'SIMULATION_FAILED');
    assert.deepEqual(refused.receipt.decision.simulation, {
      slot: '86',
      error: 'Instruction 1: TokenInsufficientFunds',
    });
    const simLast = await save('sim-last', observation(refused.batch, '90'));
    const simProfile = run('profile', cfg, okObserve, simLast);
    const verdict = await verifyReceipt(refused.receipt, simProfile);
    assert.equal(verdict.ok, true);
    assert.equal(verdict.reasonCode, 'SIMULATION_FAILED');
    assert.equal(verdict.evidence, 'issuer-simulation');
    const passing = await save('sim-pass', sim({ ok: true, error: null }));
    assert.throws(
      () => run('decide', cfg, okDraft, okObserve, issuer.file, '18', passing),
      /permit this request/
    );
    const otherRequest = await save('sim-other', sim({ requestLeaf: draft.batch.root }));
    assert.throws(
      () => run('decide', cfg, okDraft, okObserve, issuer.file, '18', otherRequest),
      /does not match/
    );
    // A policy refusal takes precedence over any simulation outcome.
    const limitSim = await save('sim-limit', sim({ requestLeaf: draft.batch.root }));
    assert.equal(
      run('decide', cfg, draftFile, first, issuer.file, '16', limitSim).receipt.decision.reasonCode,
      'LIMIT_EXCEEDED'
    );

    // A request in a token the policy does not accept is refused, not rejected as input.
    const otherMint = await save('other-mint', { ...request, amountMinor: '5', mint: addr() });
    const wrong = run('request', cfg, otherMint, agent.file, '19');
    const wrongDraft = await save('wrong-draft', wrong);
    const wrongObserve = await save('wrong-observe', observation(wrong.batch, '91'));
    const assetRefusal = run('decide', cfg, wrongDraft, wrongObserve, issuer.file, '20');
    assert.equal(assetRefusal.receipt.decision.reasonCode, 'ASSET_NOT_ALLOWED');
    const assetLast = await save('asset-last', observation(assetRefusal.batch, '95'));
    const assetProfile = run('profile', cfg, wrongObserve, assetLast);
    assert.equal((await verifyReceipt(assetRefusal.receipt, assetProfile)).reasonCode, 'ASSET_NOT_ALLOWED');

    // The registry's last ID must be covered by the listed batches.
    const registry = (lastBatchId) =>
      save('registry', { context, commitment: 'finalized', slot: '99', lastBatchId });
    assert.throws(() => run('profile', cfg, first, last, '/nonexistent'));
    assert.throws(
      () => run('profile', cfg, wrongObserve, assetLast, '_'),
      /ENOENT|no such file/
    );
    const lateRegistry = await registry('21');
    assert.throws(
      () => run('profile', cfg, wrongObserve, assetLast, lateRegistry),
      /does not list/
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
