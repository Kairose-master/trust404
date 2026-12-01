import test from 'node:test';
import assert from 'node:assert/strict';
import { PublicKey } from '@solana/web3.js';
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  associatedTokenAddress,
  paymentInstructions,
  paymentTransaction,
  simulatePayment,
  simulationError,
} from '../payment.mjs';

const agent = new PublicKey(Buffer.alloc(32, 3)).toBase58();
const merchant = new PublicKey(Buffer.alloc(32, 4)).toBase58();
const mint = new PublicKey(Buffer.alloc(32, 5)).toBase58();
const request = {
  id: 'PAY-1',
  agent: 'a',
  agentKey: agent,
  merchant: 'm',
  recipient: merchant,
  amountMinor: '185000000',
  asset: 'USDC',
  mint,
  decimals: 6,
};

test('payment is an idempotent merchant ATA plus a TransferChecked between ATAs', () => {
  const payer = new PublicKey(agent);
  const [ata, transfer] = paymentInstructions(request, payer);
  assert.ok(ata.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID));
  assert.deepEqual(ata.data, Buffer.from([1]));
  assert.ok(transfer.programId.equals(TOKEN_PROGRAM_ID));
  const amount = Buffer.alloc(8);
  amount.writeBigUInt64LE(185000000n);
  assert.deepEqual(transfer.data, Buffer.concat([Buffer.from([12]), amount, Buffer.from([6])]));
  const [source, m, destination, owner] = transfer.keys;
  assert.ok(source.pubkey.equals(associatedTokenAddress(payer, new PublicKey(mint))));
  assert.ok(m.pubkey.equals(new PublicKey(mint)));
  assert.ok(
    destination.pubkey.equals(associatedTokenAddress(new PublicKey(merchant), new PublicKey(mint))),
  );
  assert.ok(owner.pubkey.equals(payer) && owner.isSigner);
  assert.throws(() => paymentInstructions({ ...request, amountMinor: '0' }, payer));
});

test('simulation errors become short stable labels', () => {
  assert.equal(simulationError(null), null);
  assert.equal(simulationError('AccountNotFound'), 'AccountNotFound');
  assert.equal(
    simulationError({ InstructionError: [1, { Custom: 1 }] }),
    'Instruction 1: TokenInsufficientFunds',
  );
  assert.equal(
    simulationError({ InstructionError: [0, 'InvalidAccountData'] }),
    'Instruction 0: InvalidAccountData',
  );
  assert.ok(simulationError({ InstructionError: [0, { Custom: 999 }] }).endsWith('Custom 999'));
  assert.ok(simulationError({ x: 'y'.repeat(200) }).length <= 96);
});

test('simulatePayment dry-runs without signatures and reports the RPC slot', async () => {
  let seen;
  const connection = {
    getLatestBlockhash: async () => ({ blockhash: '11111111111111111111111111111111' }),
    async simulateTransaction(tx, options) {
      seen = { tx, options };
      return {
        context: { slot: 4242 },
        value: { err: { InstructionError: [1, { Custom: 1 }] }, logs: ['x'], unitsConsumed: 7 },
      };
    },
  };
  const outcome = await simulatePayment(connection, request, new PublicKey(agent));
  assert.deepEqual(seen.options, {
    sigVerify: false,
    replaceRecentBlockhash: true,
    commitment: 'confirmed',
  });
  assert.equal(seen.tx.message.compiledInstructions.length, 2);
  assert.deepEqual(outcome, {
    slot: '4242',
    ok: false,
    error: 'Instruction 1: TokenInsufficientFunds',
    unitsConsumed: 7,
    logs: ['x'],
  });
  assert.ok(paymentTransaction(request, new PublicKey(agent), '11111111111111111111111111111111'));
});
