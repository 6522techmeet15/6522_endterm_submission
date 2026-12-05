#!/bin/sh
# Deploys the local ETH / USD price feed (MockV3Aggregator, 8 decimals, 1 ETH = $3,000) to a running
# Anvil node, so "pay $10 to Rahul" can be converted to ETH locally.
#
# Prerequisites: Foundry (`cast`), Node.js, and `pnpm anvil` running. RPC_URL defaults to its address.
# Side effect: one contract-creation transaction from Anvil dev account #7 (an account the node itself
#   unlocks; no private key is used here).
# WARNING: on Anvil ANYONE can change this price with updateAnswer(int256) or updateRoundData. That is
#   on purpose: local tests use it to move or age the price. Public networks use Chainlink's feed.
# Expected output: the feed address 0xef11D1c2aA48826D4c41e54ab82D1Ff5Ad8A64Ca.
# Move the price:  cast send --unlocked --from 0x14dC79964da2C08b23698B3D3cc7Ca32193d9955 \
#                    0xef11D1c2aA48826D4c41e54ab82D1Ff5Ad8A64Ca "updateAnswer(int256)" 310000000000
# Cleanup: restart Anvil.
# Keep the values below in sync with ANVIL_PRICE_FEED in packages/shared/config/price-feeds.ts.
set -eu

RPC_URL="${RPC_URL:-$(node "$(dirname "$0")/anvil.mjs" --rpc-url)}"
DEPLOYER=0x14dC79964da2C08b23698B3D3cc7Ca32193d9955
EXPECTED=0xef11D1c2aA48826D4c41e54ab82D1Ff5Ad8A64Ca
INITIAL_ANSWER=300000000000
ARTIFACT="$(dirname "$0")/../../fixtures/price-feed/MockV3Aggregator.json"

# Fail closed on anything but the local Anvil chain.
CHAIN_ID="$(cast chain-id --rpc-url "$RPC_URL")"
if [ "$CHAIN_ID" != "31337" ]; then
  echo "Refusing to deploy: chain ID is $CHAIN_ID, expected local Anvil (31337)." >&2
  exit 1
fi

if [ "$(cast code "$EXPECTED" --rpc-url "$RPC_URL")" != "0x" ]; then
  echo "Price feed already deployed at $EXPECTED"
  exit 0
fi

NONCE="$(cast nonce "$DEPLOYER" --rpc-url "$RPC_URL")"
if [ "$NONCE" != "0" ]; then
  echo "Account #7 has already sent transactions (nonce $NONCE), so the feed would not land at $EXPECTED." >&2
  echo "Restart Anvil and run this script before using account #7." >&2
  exit 1
fi

BYTECODE="$(node -e 'process.stdout.write(require(process.argv[1]).bytecode)' "$(cd "$(dirname "$ARTIFACT")" && pwd)/MockV3Aggregator.json")"
ARGS="$(cast abi-encode "constructor(uint8,string,int256)" 8 "ETH / USD" "$INITIAL_ANSWER")"

cast send --rpc-url "$RPC_URL" --unlocked --from "$DEPLOYER" --create "${BYTECODE}${ARGS#0x}" >/dev/null

if [ "$(cast code "$EXPECTED" --rpc-url "$RPC_URL")" = "0x" ]; then
  echo "Deployment did not produce a contract at $EXPECTED." >&2
  exit 1
fi
echo "ETH / USD price feed deployed at $EXPECTED (1 ETH = \$3,000)"
