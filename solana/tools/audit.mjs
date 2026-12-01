// node tools/audit.mjs trusted-profile.json receipt.json [receipt.json ...]
// Exit 0 only if every receipt verifies and every anchored leaf is accounted for.
import { readFile } from 'node:fs/promises';
import { parseEvidenceJSON } from '../core/json.mjs';
import { auditCoverage } from '../core/audit.mjs';

const [profileFile, ...receiptFiles] = process.argv.slice(2);
if (!profileFile || !receiptFiles.length) {
  console.error('Usage: node tools/audit.mjs trusted-profile.json receipt.json [receipt.json ...]');
  process.exitCode = 2;
} else {
  try {
    const load = async (p) => parseEvidenceJSON(await readFile(p, 'utf8'));
    const result = await auditCoverage(
      await load(profileFile),
      await Promise.all(receiptFiles.map(load)),
    );
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
