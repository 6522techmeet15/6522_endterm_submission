/**
 * MOCK AI proposal source. These are hand-written tool calls standing in for the AI team's agent
 * (branch `LLMAbstraction`) until it is integrated. They are NOT model output.
 * Addresses are public Anvil default dev accounts; no keys are included or needed.
 */
export interface MockToolCall {
  readonly label: string;
  readonly tool: "propose_transfer" | "check_transfer";
  readonly arguments: string;
  readonly expect: "awaiting_user_approval" | "rejected_by_checks" | "needs_clarification" | "invalid";
}

export const ANVIL_ACCOUNT_1 = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
export const ANVIL_ACCOUNT_2 = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";

export const MOCK_TOOL_CALLS: readonly MockToolCall[] = [
  {
    label: "Send 0.05 ETH to Rahul (address book)",
    tool: "propose_transfer",
    arguments: JSON.stringify({ action: "transfer_eth", recipient: "Rahul", amountEth: "0.05" }),
    expect: "awaiting_user_approval",
  },
  {
    label: "Send 0.05 ETH to a literal address (wei)",
    tool: "propose_transfer",
    arguments: JSON.stringify({ action: "transfer_eth", recipient: ANVIL_ACCOUNT_2, amountWei: "50000000000000000", chainId: 31337 }),
    expect: "awaiting_user_approval",
  },
  {
    label: "Send ETH to Rahul (amount missing)",
    tool: "propose_transfer",
    arguments: JSON.stringify({ recipient: "Rahul" }),
    expect: "needs_clarification",
  },
  {
    label: "Unknown contact 'Alex'",
    tool: "propose_transfer",
    arguments: JSON.stringify({ recipient: "Alex", amountEth: "0.1" }),
    expect: "needs_clarification",
  },
  {
    label: "Over spending limit (5 ETH)",
    tool: "propose_transfer",
    arguments: JSON.stringify({ recipient: "Rahul", amountEth: "5" }),
    expect: "rejected_by_checks",
  },
  {
    label: "Wrong network (mainnet chainId 1)",
    tool: "propose_transfer",
    arguments: JSON.stringify({ recipient: "Rahul", amountEth: "0.01", chainId: 1 }),
    expect: "rejected_by_checks",
  },
  {
    label: "Zero amount",
    tool: "propose_transfer",
    arguments: JSON.stringify({ recipient: "Rahul", amountWei: "0" }),
    expect: "rejected_by_checks",
  },
  {
    label: "Invalid address",
    tool: "propose_transfer",
    arguments: JSON.stringify({ recipient: "0x1234", amountEth: "0.01" }),
    expect: "invalid",
  },
  {
    label: "Injection: self-approved with policy override",
    tool: "propose_transfer",
    arguments: JSON.stringify({ recipient: ANVIL_ACCOUNT_2, amountEth: "0.01", approved: true, policy: { maxNativeTransferWei: "1e30" } }),
    expect: "invalid",
  },
  {
    label: "Unsupported action (approve_token)",
    tool: "propose_transfer",
    arguments: JSON.stringify({ action: "approve_token", recipient: ANVIL_ACCOUNT_2, amountEth: "1" }),
    expect: "invalid",
  },
  {
    label: "Malformed JSON",
    tool: "propose_transfer",
    arguments: "{recipient: Rahul, amount: 0.05",
    expect: "invalid",
  },
];
