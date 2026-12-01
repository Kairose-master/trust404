import test from 'node:test';
import assert from 'node:assert/strict';
import { PublicKey } from '@solana/web3.js';
import {
  batchAddress,
  initInstruction,
  publisherAddress,
  publishInstruction,
  readFinalized,
  readProgram,
  readRegistry,
} from '../client.mjs';

const program = new PublicKey(Buffer.alloc(32, 125));
const publisher = new PublicKey(Buffer.alloc(32, 185));
const root = 'ab'.repeat(32);
const id = '18446744073709551615';

test('instruction encoding and distinct canonical addresses', () => {
  const init = initInstruction(program, publisher);
  const publish = publishInstruction(program, publisher, id, 32, root);
  assert.deepEqual(init.data, Buffer.from([0]));
  assert.deepEqual(publish.data, Buffer.from('01' + 'ff'.repeat(8) + '2000' + root, 'hex'));
  assert.deepEqual(
    publish.keys.map((k) => [k.isSigner, k.isWritable]),
    [
      [true, true],
      [false, true],
      [false, true],
      [false, false],
    ]
  );
  assert.ok(init.keys[1].pubkey.equals(publish.keys[1].pubkey));
  assert.ok(!publish.keys[2].pubkey.equals(batchAddress(program, publisher, '1')));
  assert.ok(!publish.keys[2].pubkey.equals(batchAddress(program, program, id)));
  for (const args of [
    ['0', 32, root],
    ['01', 1, root],
    ['18446744073709551616', 1, root],
    [id, 0, root],
    [id, 33, root],
    [id, 1, '00'.repeat(32)],
  ])
    assert.throws(() => publishInstruction(program, publisher, ...args));
});

test('RPC reader validates the finalized account from its derived address', async () => {
  const data = Buffer.alloc(98);
  data.write('T404BAT1');
  publisher.toBuffer().copy(data, 8);
  data.writeBigUInt64LE(BigInt(id), 40);
  data.writeUInt16LE(2, 48);
  Buffer.from(root, 'hex').copy(data, 50);
  data.writeBigUInt64LE(98n, 82);
  data.writeBigInt64LE(1700000000n, 90);
  let account = { data, executable: false, owner: program };
  const loader = new PublicKey('BPFLoader2111111111111111111111111111111111');
  let programAccount = { data: Buffer.alloc(0), executable: true, owner: loader };
  const connection = {
    getGenesisHash: async () => program.toBase58(),
    async getAccountInfo(key, commitment) {
      assert.ok(key.equals(program));
      assert.equal(commitment, 'finalized');
      return programAccount;
    },
    async getAccountInfoAndContext(key, commitment) {
      assert.ok(key.equals(batchAddress(program, publisher, id)));
      assert.equal(commitment, 'finalized');
      return { context: { slot: 100 }, value: account };
    },
  };
  const read = () => readFinalized(connection, program, publisher, id);
  assert.deepEqual(await read(), {
    context: {
      genesisHash: program.toBase58(),
      programId: program.toBase58(),
      publisher: publisher.toBase58(),
    },
    commitment: 'finalized',
    batchId: id,
    count: 2,
    root,
    slot: '98',
  });
  for (const offset of [0, 8, 40, 48, 82]) {
    const old = data[offset];
    data[offset] = 0xff - old;
    await assert.rejects(read);
    data[offset] = old;
  }
  account = { ...account, owner: publisher };
  await assert.rejects(read);
  account = null;
  await assert.rejects(read);
});

test('RPC reader rejects a pinned program ID that is not an executable program', async () => {
  const data = Buffer.alloc(98);
  data.write('T404BAT1');
  publisher.toBuffer().copy(data, 8);
  data.writeBigUInt64LE(1n, 40);
  data.writeUInt16LE(1, 48);
  Buffer.from(root, 'hex').copy(data, 50);
  data.writeBigUInt64LE(5n, 82);
  for (const programAccount of [
    null,
    { data: Buffer.alloc(0), executable: false, owner: new PublicKey('11111111111111111111111111111111') },
    { data: Buffer.alloc(0), executable: true, owner: publisher },
  ]) {
    const connection = {
      getGenesisHash: async () => program.toBase58(),
      getAccountInfo: async () => programAccount,
      getAccountInfoAndContext: async () => ({
        context: { slot: 10 },
        value: { data, executable: false, owner: program },
      }),
    };
    await assert.rejects(readFinalized(connection, program, publisher, '1'), /executable/);
  }
});

test('registry reader returns the last batch ID and program reader reports upgrade authority', async () => {
  const reg = Buffer.alloc(48);
  reg.write('T404REG1');
  publisher.toBuffer().copy(reg, 8);
  reg.writeBigUInt64LE(7n, 40);
  const upgradeable = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
  const programData = new PublicKey(Buffer.alloc(32, 9));
  const programAccountData = Buffer.alloc(36);
  programAccountData.writeUInt32LE(2, 0);
  programData.toBuffer().copy(programAccountData, 4);
  const pd = Buffer.alloc(45);
  pd.writeUInt32LE(3, 0);
  pd[12] = 1;
  publisher.toBuffer().copy(pd, 13);
  const accounts = new Map([
    [program.toBase58(), { data: programAccountData, executable: true, owner: upgradeable }],
    [programData.toBase58(), { data: pd, executable: false, owner: upgradeable }],
  ]);
  const connection = {
    getGenesisHash: async () => program.toBase58(),
    getAccountInfo: async (key) => accounts.get(key.toBase58()) ?? null,
    async getAccountInfoAndContext(key) {
      assert.ok(key.equals(publisherAddress(program, publisher)));
      return { context: { slot: 50 }, value: { data: reg, executable: false, owner: program } };
    },
  };
  assert.equal((await readRegistry(connection, program, publisher)).lastBatchId, '7');
  assert.deepEqual(await readProgram(connection, program), {
    programId: program.toBase58(),
    loader: upgradeable.toBase58(),
    programData: programData.toBase58(),
    upgradeAuthority: publisher.toBase58(),
    immutable: false,
  });
  pd[12] = 0;
  assert.equal((await readProgram(connection, program)).immutable, true);
});
