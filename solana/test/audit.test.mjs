import assert from 'node:assert/strict';
import test from 'node:test';
import { DEMO_TRUST } from '../core/demo-trust.mjs';
import { SCENARIOS } from '../core/scenarios.mjs';
import { auditCoverage } from '../core/audit.mjs';

const receipt = (id) => structuredClone(SCENARIOS.find((s) => s.id === id).receipt);
const complete = { ...DEMO_TRUST, lastBatchId: '2' };

test('omission audit requires a complete profile', async () => {
  await assert.rejects(auditCoverage(DEMO_TRUST, []), /lastBatchId/);
});

test('withheld receipts show up as unexplained anchored leaves', async () => {
  const partial = await auditCoverage(complete, [receipt('limit')]);
  assert.equal(partial.ok, false);
  assert.deepEqual(
    partial.unexplained.map((b) => [b.batchId, b.missing]),
    [
      ['1', 2],
      ['2', 2],
    ],
  );
});

test('a false refusal does not explain its leaves', async () => {
  const result = await auditCoverage(complete, [
    receipt('limit'),
    receipt('merchant'),
    receipt('false-reason'),
  ]);
  assert.equal(result.ok, false);
  assert.deepEqual(
    result.receipts.map((r) => r.ok),
    [true, true, false],
  );
  assert.deepEqual(
    result.unexplained.map((b) => [b.batchId, b.missing]),
    [
      ['1', 1],
      ['2', 1],
    ],
  );
});
