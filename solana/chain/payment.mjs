// SPL token payment path for an agent request: build the exact transfer the agent
// would submit and dry-run it with the cluster's simulateTransaction RPC before the
// issuer decides. No signature is needed to simulate (sigVerify: false).
import {
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';

export const TOKEN_PROGRAM_ID = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
export const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey(
  'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
);
// Circle's devnet USDC mint (6 decimals). Devnet tokens have no monetary value.
export const DEVNET_USDC_MINT = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';

const U64_MAX = (1n << 64n) - 1n;
const TOKEN_ERRORS = [
  'NotRentExempt',
  'InsufficientFunds',
  'InvalidMint',
  'MintMismatch',
  'OwnerMismatch',
  'FixedSupply',
  'AlreadyInUse',
  'InvalidNumberOfProvidedSigners',
  'InvalidNumberOfRequiredSigners',
  'UninitializedState',
  'NativeNotSupported',
  'NonNativeHasBalance',
  'InvalidInstruction',
  'InvalidState',
  'Overflow',
  'AuthorityTypeNotSupported',
  'MintCannotFreeze',
  'AccountFrozen',
  'MintDecimalsMismatch',
  'NonNativeNotSupported',
];

function amountBytes(amountMinor) {
  if (typeof amountMinor !== 'string' || !/^[1-9][0-9]{0,19}$/.test(amountMinor))
    throw new Error('Amount must be a positive u64 decimal string');
  const amount = BigInt(amountMinor);
  if (amount > U64_MAX) throw new Error('Amount exceeds u64');
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(amount);
  return bytes;
}

export function associatedTokenAddress(owner, mint) {
  return PublicKey.findProgramAddressSync(
    [owner.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), mint.toBuffer()],
    ASSOCIATED_TOKEN_PROGRAM_ID,
  )[0];
}

// CreateIdempotent (ATA instruction 1): succeeds whether or not the account exists.
export function createAssociatedTokenAccountIdempotent(payer, owner, mint) {
  return new TransactionInstruction({
    programId: ASSOCIATED_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: associatedTokenAddress(owner, mint), isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([1]),
  });
}

// TransferChecked (token instruction 12) pins mint and decimals, so a request whose
// precision does not match the mint fails in simulation instead of moving funds.
export function transferCheckedInstruction({
  source,
  mint,
  destination,
  owner,
  amountMinor,
  decimals,
}) {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255)
    throw new Error('Invalid decimals');
  return new TransactionInstruction({
    programId: TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: source, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: destination, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: true, isWritable: false },
    ],
    data: Buffer.concat([Buffer.from([12]), amountBytes(amountMinor), Buffer.from([decimals])]),
  });
}

// The agent's request names its wallet (agentKey), the merchant wallet (recipient),
// the mint and the amount. The payment moves tokens between their associated accounts.
export function paymentInstructions(request, feePayer) {
  const owner = new PublicKey(request.agentKey);
  const merchant = new PublicKey(request.recipient);
  const mint = new PublicKey(request.mint);
  return [
    createAssociatedTokenAccountIdempotent(feePayer, merchant, mint),
    transferCheckedInstruction({
      source: associatedTokenAddress(owner, mint),
      mint,
      destination: associatedTokenAddress(merchant, mint),
      owner,
      amountMinor: request.amountMinor,
      decimals: request.decimals,
    }),
  ];
}

export function paymentTransaction(request, feePayer, recentBlockhash) {
  const message = new TransactionMessage({
    payerKey: feePayer,
    recentBlockhash,
    instructions: paymentInstructions(request, feePayer),
  }).compileToV0Message();
  return new VersionedTransaction(message);
}

// Reduce an RPC TransactionError to a stable, short label for the receipt.
export function simulationError(err) {
  if (err === null || err === undefined) return null;
  if (typeof err === 'string') return err.slice(0, 96);
  if (err.InstructionError) {
    const [index, detail] = err.InstructionError;
    if (detail && typeof detail === 'object' && Number.isInteger(detail.Custom)) {
      const name = TOKEN_ERRORS[detail.Custom];
      return `Instruction ${index}: ${name ? 'Token' + name : 'Custom ' + detail.Custom}`;
    }
    return `Instruction ${index}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`.slice(
      0,
      96,
    );
  }
  return JSON.stringify(err).slice(0, 96);
}

export async function simulatePayment(connection, request, feePayer, commitment = 'confirmed') {
  const { blockhash } = await connection.getLatestBlockhash(commitment);
  const tx = paymentTransaction(request, feePayer, blockhash);
  const response = await connection.simulateTransaction(tx, {
    sigVerify: false,
    replaceRecentBlockhash: true,
    commitment,
  });
  const error = simulationError(response.value.err);
  return {
    slot: String(response.context.slot),
    ok: error === null,
    error,
    unitsConsumed: response.value.unitsConsumed ?? null,
    logs: response.value.logs ?? [],
  };
}
