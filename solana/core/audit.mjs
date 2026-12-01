// Omission audit over a complete trust profile. The registry's last batch ID (read at
// finalized commitment) tells the auditor how many batches the issuer anchored. Every
// anchored leaf must be explained by a disclosed receipt; anything left over is a
// record the issuer committed to but did not show, such as a refusal it withheld.
import { verifyReceipt } from './verifier.mjs';
import { validTrustProfile } from './trust.mjs';

export async function auditCoverage(trust, receipts) {
  if (!validTrustProfile(trust) || !Object.hasOwn(trust, 'lastBatchId'))
    throw new Error('A complete trust profile with lastBatchId is required');
  if (!Array.isArray(receipts)) throw new Error('Receipts must be an array');
  const covered = new Map(trust.batches.map((b) => [b.batchId, new Set()]));
  const results = [];
  for (const [i, receipt] of receipts.entries()) {
    const verdict = await verifyReceipt(receipt, trust);
    results.push({ index: i, ok: verdict.ok, reasonCode: verdict.reasonCode });
    if (!verdict.ok) continue;
    covered.get(receipt.proofs.request.batchId).add('request:' + receipt.proofs.request.index);
    covered.get(receipt.proofs.decision.batchId).add('decision:' + receipt.proofs.decision.index);
  }
  const unexplained = trust.batches
    .map((b) => ({ batchId: b.batchId, count: b.count, explained: covered.get(b.batchId).size }))
    .filter((b) => b.explained < b.count)
    .map((b) => ({ ...b, missing: b.count - b.explained }));
  return {
    ok: results.every((r) => r.ok) && unexplained.length === 0,
    lastBatchId: trust.lastBatchId,
    receipts: results,
    unexplained,
  };
}
