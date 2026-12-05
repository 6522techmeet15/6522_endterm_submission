#!/bin/sh
# Deploys the local TestToken (TUSD, 6 decimals) to a running Anvil node.
#
# Prerequisites: Foundry (`cast`), Node.js, and `pnpm anvil` running. RPC_URL defaults to its address.
# Side effect: one contract-creation transaction from Anvil dev account #9 (an account the node
#   itself unlocks; no private key is used here). Accounts #0-#2 each receive 1,000 TUSD.
# Expected output: the token address 0x700b6A60ce7EaaEA56F065753d8dcB9653dbAD35.
# Cleanup: restart Anvil.
# Keep the values below in sync with ANVIL_TEST_TOKEN in packages/shared/config/tokens.ts.
set -eu

RPC_URL="${RPC_URL:-$(node "$(dirname "$0")/anvil.mjs" --rpc-url)}"
DEPLOYER=0xa0Ee7A142d267C1f36714E4a8F75612F20a79720
EXPECTED=0x700b6A60ce7EaaEA56F065753d8dcB9653dbAD35
HOLDERS="[0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266,0x70997970C51812dc3A010C7d01b50e0d17dc79C8,0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC]"
AMOUNT_EACH=1000000000
ARTIFACT="$(dirname "$0")/../../fixtures/test-token/TestToken.json"

# Fail closed on anything but the local Anvil chain.
CHAIN_ID="$(cast chain-id --rpc-url "$RPC_URL")"
if [ "$CHAIN_ID" != "31337" ]; then
  echo "Refusing to deploy: chain ID is $CHAIN_ID, expected local Anvil (31337)." >&2
  exit 1
fi

if [ "$(cast code "$EXPECTED" --rpc-url "$RPC_URL")" != "0x" ]; then
  echo "TestToken already deployed at $EXPECTED"
  exit 0
fi

NONCE="$(cast nonce "$DEPLOYER" --rpc-url "$RPC_URL")"
if [ "$NONCE" != "0" ]; then
  echo "Account #9 has already sent transactions (nonce $NONCE), so the token would not land at $EXPECTED." >&2
  echo "Restart Anvil and run this script before using account #9." >&2
  exit 1
fi

BYTECODE="$(node -e 'process.stdout.write(require(process.argv[1]).bytecode)' "$(cd "$(dirname "$ARTIFACT")" && pwd)/TestToken.json")"
ARGS="$(cast abi-encode "constructor(string,string,uint8,address[],uint256)" "Test USD" "TUSD" 6 "$HOLDERS" "$AMOUNT_EACH")"

cast send --rpc-url "$RPC_URL" --unlocked --from "$DEPLOYER" --create "${BYTECODE}${ARGS#0x}" >/dev/null

if [ "$(cast code "$EXPECTED" --rpc-url "$RPC_URL")" = "0x" ]; then
  echo "Deployment did not produce a contract at $EXPECTED." >&2
  exit 1
fi
echo "TestToken (TUSD) deployed at $EXPECTED"
