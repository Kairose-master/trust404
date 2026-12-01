import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { accessSync, constants } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { base58 } from '../../core/protocol.mjs';

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const caseTool = fileURLToPath(new URL('../../tools/case.mjs', import.meta.url));
// Node fetch blocks port 1 before opening a connection.
const offlineRpc = 'http://127.0.0.1:1';
const systemAddress = '11111111111111111111111111111111';

function run(script, args) {
  return execFileSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 30_000,
  });
}

function cliRejects(args, message) {
  assert.throws(() => run(cli, args), (error) => {
    assert.equal(error.status, 1, error.message);
    assert.match(error.stderr, message);
    return true;
  });
}

function keypair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const seed = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32);
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return { address: base58(raw), bytes: [...seed, ...raw] };
}

async function fixtures(t) {
  const directory = await mkdtemp(join(tmpdir(), 'trust404-cli-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return async (name, value) => {
    const path = join(directory, name);
    await writeFile(path, JSON.stringify(value), { mode: 0o600 });
    return path;
  };
}

const programFlags = { rpc: offlineRpc, program: systemAddress };
const commands = {
  init: { ...programFlags, keypair: 'payer.json' },
  publish: {
    ...programFlags,
    keypair: 'payer.json',
    'batch-id': '1',
    count: '1',
    root: '00'.repeat(32),
  },
  read: { ...programFlags, publisher: systemAddress, 'batch-id': '1' },
  registry: { ...programFlags, publisher: systemAddress },
  program: programFlags,
  simulate: { rpc: offlineRpc, draft: 'draft.json' },
  'test-token': {
    rpc: offlineRpc, keypair: 'payer.json', owner: systemAddress, amount: '1', decimals: '6',
  },
};

const flags = (entries) => entries.flatMap(([name, value]) => [`--${name}`, value]);

for (const [command, required] of Object.entries(commands)) {
  const usage = new RegExp(`^node chain/cli\\.mjs ${command} --rpc URL `, 'm');
  const entries = Object.entries(required);

  test(`${command} prints usage when a required flag is omitted`, () => {
    for (const omitted of Object.keys(required)) {
      cliRejects([command, ...flags(entries.filter(([name]) => name !== omitted))], usage);
    }
  });

  // Strict parseArgs currently reports the unknown option without the usage text.
  test(`${command} prints usage for unknown flags`, () => {
    cliRejects([command, ...flags(entries), '--unknown', 'value'], usage);
  });
}

test('simulate rejects a draft whose receipt lacks a valid request', async (t) => {
  const save = await fixtures(t);
  const draft = await save('invalid-draft.json', { receipt: { request: {} } });
  cliRejects(['simulate', '--rpc', offlineRpc, '--draft', draft], /Draft does not contain a valid request/);
});

test('test-token rejects invalid decimals and amounts', async (t) => {
  const save = await fixtures(t);
  const keypairFile = await save('payer.json', keypair().bytes);
  const args = ['test-token', '--rpc', offlineRpc, '--keypair', keypairFile, '--owner', systemAddress];
  for (const decimals of ['-1', '19', '1.5', 'abc']) {
    cliRejects([...args, '--amount', '1', `--decimals=${decimals}`], /Invalid decimals/);
  }
  for (const amount of ['-1', '1.5', 'abc', '1'.repeat(21)]) {
    cliRejects([...args, '--decimals', '6', `--amount=${amount}`], /Invalid amount/);
  }
});

// A 20-digit amount can still exceed u64 and should be rejected before RPC.
test('test-token validates the u64 amount limit', async (t) => {
  const save = await fixtures(t);
  const payer = await save('payer.json', keypair().bytes);
  cliRejects([
    'test-token', '--rpc', offlineRpc, '--keypair', payer, '--owner', systemAddress,
    '--decimals', '6', '--amount', '18446744073709551616',
  ], /Invalid amount/);
});

const validator = [
  ...(process.env.PATH ?? '').split(delimiter),
  join(process.env.HOME || homedir(), '.local/share/solana/install/active_release/bin'),
].map((directory) => resolve(directory, 'solana-test-validator')).find((candidate) => {
  try {
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
});

test('localnet mints tokens, simulates payments, and rejects a non-program account', {
  skip: process.env.TRUST404_LOCALNET !== '1'
    ? 'requires TRUST404_LOCALNET=1'
    : !validator && 'solana-test-validator is unavailable',
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'trust404-validator-'));
  const child = spawn(validator, [
    '--reset', '--quiet', '--ledger', join(directory, 'ledger'),
    '--rpc-port', '8999', '--faucet-port', '9999', '--bind-address', '127.0.0.1',
  ], { cwd: directory, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  let spawnError;
  const closed = new Promise((done) => child.once('close', done));
  child.on('error', (error) => { spawnError = error; });
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk) => { output = (output + chunk).slice(-4000); });
  }
  t.after(async () => {
    child.kill('SIGKILL');
    await closed;
    await rm(directory, { recursive: true, force: true });
  });

  const endpoint = 'http://127.0.0.1:8999';
  async function rpc(method, params = []) {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(3_000),
    });
    const { result, error } = await response.json();
    assert.ok(response.ok && !error, `${method} failed: ${JSON.stringify(error ?? response.status)}`);
    return result;
  }

  const healthDeadline = Date.now() + 60_000;
  while (true) {
    if (spawnError) throw spawnError;
    assert.equal(child.exitCode, null, output);
    assert.equal(child.signalCode, null, output);
    if (await rpc('getHealth').catch(() => null) === 'ok') break;
    assert.ok(Date.now() < healthDeadline, `Validator health timed out\n${output}`);
    await delay(250);
  }

  const save = await fixtures(t);
  const payer = keypair();
  const owner = keypair();
  const merchant = keypair();
  const payerFile = await save('payer.json', payer.bytes);
  const ownerFile = await save('owner.json', owner.bytes);
  const lamports = 1_000_000_000;
  await rpc('requestAirdrop', [payer.address, lamports]);
  const fundingDeadline = Date.now() + 30_000;
  while ((await rpc('getBalance', [payer.address, { commitment: 'finalized' }])).value < lamports) {
    assert.ok(Date.now() < fundingDeadline, 'Payer airdrop did not finalize');
    await delay(250);
  }

  const { mint, tokenAccount, decimals } = JSON.parse(run(cli, [
    'test-token', '--rpc', endpoint, '--keypair', payerFile,
    '--owner', owner.address, '--amount', '50000000', '--decimals', '6',
  ]));
  assert.equal(decimals, 6);
  const balance = await rpc('getTokenAccountBalance', [tokenAccount, { commitment: 'confirmed' }]);
  assert.equal(balance.value.amount, '50000000');
  assert.equal(balance.value.decimals, 6);

  const genesisHash = await rpc('getGenesisHash');
  const config = await save('config.json', {
    context: { genesisHash, programId: systemAddress, publisher: payer.address },
    issuer: payer.address,
    agentKeys: [owner.address],
    policy: {
      id: 'agent-payments-v1',
      asset: 'TEST',
      mint,
      decimals,
      perPaymentLimitMinor: '100000000',
      allowedRecipients: [merchant.address],
    },
  });

  for (const [amountMinor, expectedError] of [
    ['80000000', 'Instruction 1: TokenInsufficientFunds'],
    ['30000000', null],
  ]) {
    const request = await save(`request-${amountMinor}.json`, {
      id: `PAY-${amountMinor}`,
      agent: 'Local agent',
      agentKey: owner.address,
      merchant: 'Local merchant',
      recipient: merchant.address,
      amountMinor,
      asset: 'TEST',
      mint,
      decimals,
    });
    const draft = JSON.parse(run(caseTool, ['request', config, request, ownerFile, '1']));
    const draftFile = await save(`draft-${amountMinor}.json`, draft);
    const outcome = JSON.parse(run(cli, [
      'simulate', '--rpc', endpoint, '--draft', draftFile, '--fee-payer', payer.address,
    ]));
    assert.equal(outcome.kind, 'payment-simulation');
    assert.equal(outcome.genesisHash, genesisHash);
    assert.equal(outcome.requestLeaf, draft.batch.root);
    assert.equal(outcome.feePayer, payer.address);
    assert.equal(outcome.error, expectedError);
    assert.equal(outcome.ok, expectedError === null);
  }

  cliRejects(['program', '--rpc', endpoint, '--program', payer.address], /executable/);
});
