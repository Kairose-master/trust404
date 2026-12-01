import { PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js';

const U64_MAX = (1n << 64n) - 1n;
const BATCH_TAG = Buffer.from('T404BAT1');
const REG_TAG = Buffer.from('T404REG1');
const UPGRADEABLE_LOADER = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const LOADERS = [
  'BPFLoader1111111111111111111111111111111111',
  'BPFLoader2111111111111111111111111111111111',
  UPGRADEABLE_LOADER.toBase58(),
  'LoaderV411111111111111111111111111111111111',
];

export function batchIdBytes(id) {
  if (typeof id !== 'string' || !/^[1-9][0-9]{0,19}$/.test(id) || BigInt(id) > U64_MAX)
    throw new Error('Batch ID must be a positive u64 decimal string');
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(id));
  return bytes;
}

function rootBytes(root) {
  if (typeof root !== 'string' || !/^[0-9a-fA-F]{64}$/.test(root) || /^0+$/.test(root))
    throw new Error('Root must be a nonzero 32-byte hex digest without 0x');
  return Buffer.from(root, 'hex');
}

export function publisherAddress(program, publisher) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from('publisher'), publisher.toBuffer()],
    program
  )[0];
}

export function batchAddress(program, publisher, id) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from('batch'), publisher.toBuffer(), batchIdBytes(id)],
    program
  )[0];
}

function writable(pubkey, isSigner = false) {
  return { pubkey, isSigner, isWritable: true };
}
const systemAccount = { pubkey: SystemProgram.programId, isSigner: false, isWritable: false };

export function initInstruction(program, publisher) {
  return new TransactionInstruction({
    programId: program,
    keys: [
      writable(publisher, true),
      writable(publisherAddress(program, publisher)),
      systemAccount,
    ],
    data: Buffer.from([0]),
  });
}

export function publishInstruction(program, publisher, id, count, root) {
  if (!Number.isInteger(count) || count < 1 || count > 32)
    throw new Error('Count must be an integer between 1 and 32');
  const data = Buffer.alloc(43);
  data[0] = 1;
  batchIdBytes(id).copy(data, 1);
  data.writeUInt16LE(count, 9);
  rootBytes(root).copy(data, 11);
  return new TransactionInstruction({
    programId: program,
    keys: [
      writable(publisher, true),
      writable(publisherAddress(program, publisher)),
      writable(batchAddress(program, publisher, id)),
      systemAccount,
    ],
    data,
  });
}

export function decodeBatch(account, program, publisher, id, responseSlot) {
  if (!account || account.executable || !account.owner.equals(program))
    throw new Error('Missing batch account or unexpected owner');
  const data = Buffer.from(account.data);
  if (
    data.length !== 98 ||
    !data.subarray(0, 8).equals(BATCH_TAG) ||
    !data.subarray(8, 40).equals(publisher.toBuffer()) ||
    !data.subarray(40, 48).equals(batchIdBytes(id))
  )
    throw new Error('Batch record type, size, publisher or ID mismatch');
  const count = data.readUInt16LE(48);
  const root = data.subarray(50, 82).toString('hex');
  const slot = data.readBigUInt64LE(82);
  if (count < 1 || count > 32 || /^0+$/.test(root))
    throw new Error('Invalid count or root in batch account');
  if (!Number.isSafeInteger(responseSlot) || responseSlot < 0 || slot > BigInt(responseSlot))
    throw new Error('Batch slot exceeds finalized RPC observation');
  return { batchId: id, count, root, slot: slot.toString() };
}

// The pinned program ID must be an executable account owned by a BPF loader.
export function checkProgramAccount(account) {
  if (!account || !account.executable || !LOADERS.includes(account.owner.toBase58()))
    throw new Error('Pinned program ID is not an executable program account');
}

export function decodeRegistry(account, program, publisher) {
  if (!account || account.executable || !account.owner.equals(program))
    throw new Error('Missing registry account or unexpected owner');
  const data = Buffer.from(account.data);
  if (
    data.length !== 48 ||
    !data.subarray(0, 8).equals(REG_TAG) ||
    !data.subarray(8, 40).equals(publisher.toBuffer())
  )
    throw new Error('Registry record type, size or publisher mismatch');
  return data.readBigUInt64LE(40).toString();
}

export async function readFinalized(connection, program, publisher, id) {
  const address = batchAddress(program, publisher, id);
  const [genesisHash, programAccount, response] = await Promise.all([
    connection.getGenesisHash(),
    connection.getAccountInfo(program, 'finalized'),
    connection.getAccountInfoAndContext(address, 'finalized'),
  ]);
  checkProgramAccount(programAccount);
  const batch = decodeBatch(response.value, program, publisher, id, response.context.slot);
  return {
    context: { genesisHash, programId: program.toBase58(), publisher: publisher.toBase58() },
    commitment: 'finalized',
    ...batch,
  };
}

// The registry's last batch ID lets an auditor require a complete batch list and so
// notice batches the issuer anchored but did not disclose.
export async function readRegistry(connection, program, publisher) {
  const [genesisHash, programAccount, response] = await Promise.all([
    connection.getGenesisHash(),
    connection.getAccountInfo(program, 'finalized'),
    connection.getAccountInfoAndContext(publisherAddress(program, publisher), 'finalized'),
  ]);
  checkProgramAccount(programAccount);
  return {
    context: { genesisHash, programId: program.toBase58(), publisher: publisher.toBase58() },
    commitment: 'finalized',
    slot: String(response.context.slot),
    lastBatchId: decodeRegistry(response.value, program, publisher),
  };
}

// Report who can still change the program. A null authority means the deployment is
// immutable, which the append-only guarantee relies on.
export async function readProgram(connection, program) {
  const account = await connection.getAccountInfo(program, 'finalized');
  checkProgramAccount(account);
  const loader = account.owner.toBase58();
  if (!account.owner.equals(UPGRADEABLE_LOADER))
    return { programId: program.toBase58(), loader, upgradeAuthority: null, immutable: true };
  const data = Buffer.from(account.data);
  if (data.length < 36 || data.readUInt32LE(0) !== 2)
    throw new Error('Unexpected upgradeable program account layout');
  const programData = new PublicKey(data.subarray(4, 36));
  const pd = await connection.getAccountInfo(programData, 'finalized');
  const raw = pd && Buffer.from(pd.data);
  if (!raw || raw.length < 13 || raw.readUInt32LE(0) !== 3)
    throw new Error('Unexpected program data account layout');
  const upgradeAuthority = raw[12] === 1 ? new PublicKey(raw.subarray(13, 45)).toBase58() : null;
  return {
    programId: program.toBase58(),
    loader,
    programData: programData.toBase58(),
    upgradeAuthority,
    // solana-test-validator --bpf-program sets the System Program as authority,
    // which no one can sign for; treat it like a finalized (null) authority.
    immutable: upgradeAuthority === null || upgradeAuthority === SystemProgram.programId.toBase58(),
  };
}
