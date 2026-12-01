import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} from '@solana/web3.js';
import {
  initInstruction,
  publishInstruction,
  readFinalized,
  readProgram,
  readRegistry,
} from './client.mjs';
import {
  TOKEN_PROGRAM_ID,
  associatedTokenAddress,
  createAssociatedTokenAccountIdempotent,
  simulatePayment,
} from './payment.mjs';
import { parseEvidenceJSON } from '../core/json.mjs';
import { leaf, requestRecord } from '../core/protocol.mjs';
import { validRequest } from '../core/verifier.mjs';

const usage = [
  'node chain/cli.mjs init --rpc URL --program ADDRESS --keypair FILE',
  'node chain/cli.mjs publish --rpc URL --program ADDRESS --keypair FILE --batch-id N --count N --root HEX',
  'node chain/cli.mjs read --rpc URL --program ADDRESS --publisher ADDRESS --batch-id N',
  'node chain/cli.mjs registry --rpc URL --program ADDRESS --publisher ADDRESS',
  'node chain/cli.mjs program --rpc URL --program ADDRESS',
  'node chain/cli.mjs simulate --rpc URL --draft REQUEST_DRAFT.json [--fee-payer ADDRESS]',
  'node chain/cli.mjs test-token --rpc URL --keypair FILE --owner ADDRESS --amount N --decimals N',
].join('\n');

function loadKeypair(raw) {
  if (
    !Array.isArray(raw) ||
    raw.length !== 64 ||
    !raw.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)
  )
    throw new Error('Invalid 64-byte Solana CLI keypair');
  return Keypair.fromSecretKey(Uint8Array.from(raw));
}

// Dry-run the agent's SPL transfer for a request draft and bind the outcome to the
// request leaf, so the issuer can cite it in a SIMULATION_FAILED refusal.
async function simulate(connection, values) {
  const draft = parseEvidenceJSON(await readFile(values.draft, 'utf8'));
  const request = draft?.receipt?.request;
  if (!validRequest(request)) throw new Error('Draft does not contain a valid request');
  const feePayer = new PublicKey(values['fee-payer'] || request.agentKey);
  const [genesisHash, outcome] = await Promise.all([
    connection.getGenesisHash(),
    simulatePayment(connection, request, feePayer),
  ]);
  return {
    kind: 'payment-simulation',
    genesisHash,
    requestLeaf: await leaf(requestRecord(draft.receipt)),
    feePayer: feePayer.toBase58(),
    ...outcome,
  };
}

// Local or devnet testing only: create a fresh mint, an owner token account and a
// starting balance. Never point this at mainnet.
async function testToken(connection, payer, values) {
  const decimals = Number(values.decimals);
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18)
    throw new Error('Invalid decimals');
  if (!/^[0-9]{1,20}$/.test(values.amount) || BigInt(values.amount) > 18446744073709551615n)
    throw new Error('Invalid amount');
  const owner = new PublicKey(values.owner);
  const mint = Keypair.generate();
  const space = 82;
  const lamports = await connection.getMinimumBalanceForRentExemption(space);
  const init = Buffer.alloc(67);
  init[0] = 20; // InitializeMint2
  init[1] = decimals;
  payer.publicKey.toBuffer().copy(init, 2);
  init[34] = 0; // no freeze authority
  const mintTo = Buffer.alloc(9);
  mintTo[0] = 7; // MintTo
  mintTo.writeBigUInt64LE(BigInt(values.amount), 1);
  const account = associatedTokenAddress(owner, mint.publicKey);
  const tx = new Transaction().add(
    SystemProgram.createAccount({
      fromPubkey: payer.publicKey,
      newAccountPubkey: mint.publicKey,
      space,
      lamports,
      programId: TOKEN_PROGRAM_ID,
    }),
    new TransactionInstruction({
      programId: TOKEN_PROGRAM_ID,
      keys: [{ pubkey: mint.publicKey, isSigner: false, isWritable: true }],
      data: init.subarray(0, 35),
    }),
    createAssociatedTokenAccountIdempotent(payer.publicKey, owner, mint.publicKey),
    new TransactionInstruction({
      programId: TOKEN_PROGRAM_ID,
      keys: [
        { pubkey: mint.publicKey, isSigner: false, isWritable: true },
        { pubkey: account, isSigner: false, isWritable: true },
        { pubkey: payer.publicKey, isSigner: true, isWritable: false },
      ],
      data: mintTo,
    }),
  );
  const signature = await sendAndConfirmTransaction(connection, tx, [payer, mint], {
    commitment: 'confirmed',
  });
  return { mint: mint.publicKey.toBase58(), tokenAccount: account.toBase58(), decimals, signature };
}

async function main([command, ...args]) {
  const commandFlags = {
    init: ['keypair'],
    publish: ['keypair', 'batch-id', 'count', 'root'],
    read: ['publisher', 'batch-id'],
    registry: ['publisher'],
    program: [],
    simulate: ['draft'],
    'test-token': ['keypair', 'owner', 'amount', 'decimals'],
  };
  const optional = { simulate: ['fee-payer'] };
  if (!Object.hasOwn(commandFlags, command)) throw new Error(usage);
  const needsProgram = !['simulate', 'test-token'].includes(command);
  const required = ['rpc', ...(needsProgram ? ['program'] : []), ...commandFlags[command]];
  const names = [...required, ...(optional[command] || [])];
  const options = Object.fromEntries(names.map((name) => [name, { type: 'string' }]));
  let values;
  try {
    ({ values } = parseArgs({ args, options, strict: true }));
  } catch (error) {
    throw new Error(error.message + '\n' + usage);
  }
  if (!required.every((name) => values[name]?.length > 0)) throw new Error(usage);
  const connection = new Connection(values.rpc, 'finalized');
  if (command === 'simulate') return simulate(connection, values);
  if (command === 'test-token')
    return testToken(
      connection,
      loadKeypair(JSON.parse(await readFile(values.keypair, 'utf8'))),
      values,
    );
  const program = new PublicKey(values.program);
  if (command === 'read')
    return readFinalized(connection, program, new PublicKey(values.publisher), values['batch-id']);
  if (command === 'registry')
    return readRegistry(connection, program, new PublicKey(values.publisher));
  if (command === 'program') return readProgram(connection, program);

  const payer = loadKeypair(JSON.parse(await readFile(values.keypair, 'utf8')));
  const instruction =
    command === 'init'
      ? initInstruction(program, payer.publicKey)
      : publishInstruction(
          program,
          payer.publicKey,
          values['batch-id'],
          Number(values.count),
          values.root,
        );
  const signature = await sendAndConfirmTransaction(
    connection,
    new Transaction().add(instruction),
    [payer],
    {
      commitment: 'finalized',
      preflightCommitment: 'confirmed',
    },
  );
  return { signature, commitment: 'finalized' };
}

try {
  console.log(JSON.stringify(await main(process.argv.slice(2)), null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
