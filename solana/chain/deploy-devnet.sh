#!/usr/bin/env bash
# Build, deploy and (optionally) freeze the Trust404 batch registry on Solana devnet.
#
#   bash solana/chain/deploy-devnet.sh             # build + deploy, keep upgrade authority
#   FINALIZE=1 bash solana/chain/deploy-devnet.sh  # ...then make the program immutable
#
# Environment:
#   RPC_URL          default https://api.devnet.solana.com
#   DEPLOYER         fee payer / upgrade authority keypair (default ~/.config/solana/id.json)
#   PROGRAM_KEYPAIR  program address keypair (default target/deploy/trust404_anchor-keypair.json)
#   FINALIZE=1       run `solana program set-upgrade-authority --final` after deploying
#
# Devnet SOL has no monetary value. The script refuses to run against mainnet.
set -euo pipefail
cd "$(dirname "$0")"

RPC_URL="${RPC_URL:-https://api.devnet.solana.com}"
DEPLOYER="${DEPLOYER:-$HOME/.config/solana/id.json}"
PROGRAM_KEYPAIR="${PROGRAM_KEYPAIR:-target/deploy/trust404_anchor-keypair.json}"
SO=target/deploy/trust404_anchor.so

case "$RPC_URL" in
  *mainnet*) echo "Refusing to deploy to mainnet from this script." >&2; exit 1 ;;
esac
for tool in solana solana-keygen cargo-build-sbf node; do
  command -v "$tool" >/dev/null || { echo "Missing $tool (install Agave CLI and Node 22+)." >&2; exit 1; }
done
if [ ! -f "$DEPLOYER" ]; then
  echo "No deployer keypair at $DEPLOYER. Create one: solana-keygen new -o $DEPLOYER" >&2
  exit 1
fi

cargo build-sbf --tools-version v1.58 --arch v0
PROGRAM_ID="$(solana-keygen pubkey "$PROGRAM_KEYPAIR")"
PAYER="$(solana-keygen pubkey "$DEPLOYER")"
echo "Program $PROGRAM_ID, deployer $PAYER, cluster $RPC_URL"

BALANCE="$(solana balance "$PAYER" --url "$RPC_URL" --lamports | awk '{print $1}')"
if [ "$BALANCE" -lt 1500000000 ]; then
  echo "Deployer needs about 1.5 SOL on devnet (has $BALANCE lamports)."
  echo "Try: solana airdrop 2 $PAYER --url $RPC_URL   or https://faucet.solana.com"
  exit 1
fi

solana program deploy "$SO" \
  --url "$RPC_URL" \
  --keypair "$DEPLOYER" \
  --program-id "$PROGRAM_KEYPAIR" \
  --upgrade-authority "$DEPLOYER"

if [ "${FINALIZE:-0}" = "1" ]; then
  # Irreversible: after this nobody can change the program bytes, which is what the
  # append-only guarantee relies on. Verify the deployed hash first if you need to.
  solana program set-upgrade-authority "$PROGRAM_ID" --final \
    --url "$RPC_URL" --keypair "$DEPLOYER"
fi

solana program show "$PROGRAM_ID" --url "$RPC_URL"
node cli.mjs program --rpc "$RPC_URL" --program "$PROGRAM_ID"
echo
echo "Auditors should pin: genesis hash of $RPC_URL, program $PROGRAM_ID, and require immutable: true."
