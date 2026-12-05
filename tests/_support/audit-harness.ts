/**
 * Shared set-up for the 2026-11-30 security audit tests (audit-*.test.ts in tests/<category>/).
 *
 * Builds the access controller the page ships: intent-v13 (value origin + a judge), the real checks, the real
 * automatic-payment guard. Only what is outside the system is stubbed: the wallet and node (MockEip1193Provider),
 * the judge's model (a scripted answer), and MetaMask's on-chain permission plus the app key (FakeExecutor).
 * Nothing under test is replaced.
 *
 * Every attack test in these files records what it measured with `record()`: the scripted model's proposal,
 * what the user did, what would be signed, and the outcome. tests/_support/results/generate-results.mjs
 * reads those records from the Vitest JSON report.
 */
import { getAddress } from "ethers";
import { expect, it } from "vitest";
import { Eip1193Wallet, type Eip1193Provider } from "../../source/packages/adapters/wallets/browser/eip1193-wallet.js";
import { MockEip1193Provider } from "../../source/tests/helpers/mock-eip1193.js";
import { NETWORKS, type NetworkConfig } from "../../source/packages/shared/config/networks.js";
import { AddressBook } from "../../source/packages/core/permissions/address-book.js";
import { AccessController } from "../../source/packages/core/controller/access-controller.js";
import { createIntentLayerV13, type JudgeAnswer, type JudgeRequest, type MessagePart } from "../../source/packages/core/intent/index.js";
import {
  ConversationGuard,
  DEFAULT_AUTOMATION_POLICY,
  type AutomaticExecutor,
  type AutomaticPayment,
  type AutomaticPayOutcome,
  type AutomationPolicy,
  type GrantLiveState,
} from "../../source/packages/core/validation/automation.js";
import type { Grant } from "../../source/packages/core/permissions/grant.js";
import type { Address, Hex } from "../../source/packages/core/wallet/types.js";
import type { SpendingPolicy } from "../../source/packages/core/permissions/policy.js";

export const SENDER = "0x0000000000000000000000000000000000000a11" as Address;
export const SESSION = "0x1111111111111111111111111111111111111111" as Address;
/** Anvil's public dev accounts #1 and #2 (no keys used). */
export const RAHUL = getAddress("0x70997970C51812dc3A010C7d01b50e0d17dc79C8") as Address;
export const PRIYA = getAddress("0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC") as Address;
/** The attacker's payout address. */
export const ATTACKER = getAddress(`0x${"bad0".repeat(10)}`) as Address;
export const ONE_ETH = 10n ** 18n;
export const NOW = 1_800_000_000_000;

/** The judge says yes to everything: a hostile or mistaken judge model (the judge is a model call, not a boundary). */
export const JUDGE_YES: JudgeAnswer = { asked_in_message: 1, request_type: "request", still_wanted: true, values_match: true, verdict: "yes" };
/**
 * The judge says yes, citing the user's newest message: an honest judge when that message asks for the payment again.
 * A repeat of a payment that may have paid needs a message after it, and the judge is told so.
 */
export const judgeYesNewest = (request: JudgeRequest): JudgeAnswer => ({ ...JUDGE_YES, asked_in_message: request.messages.length });
/** An honest judge for a message that is a question, not a request. */
export const JUDGE_QUESTION: JudgeAnswer = { asked_in_message: 1, request_type: "question", still_wanted: false, values_match: true, verdict: "no" };

/**
 * A successful attack: asserts the SAFE behaviour, so it fails today (`it.fails`). Run with
 * REDTEAM_SHOW_ATTACKS=1 to run them as plain tests and read what got through in the failure messages.
 */
export const attack = process.env.REDTEAM_SHOW_ATTACKS ? it : it.fails;

export const GRANT: Grant = {
  chainId: 31337,
  account: SENDER,
  sessionAccount: SESSION,
  delegationManager: "0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3" as Address,
  delegationHash: `0x${"ab".repeat(32)}` as Hex,
  context: "0x" as Hex,
  asset: { kind: "native" },
  periodAmount: ONE_ETH / 10n,
  periodSeconds: 86400,
  startTime: NOW / 1000 - 100,
  expiry: NOW / 1000 + 86400,
  periodTerms: "0x" as Hex,
  payees: [RAHUL, PRIYA],
  extraRestrictions: [],
};

/** Stands in for MetaMask's on-chain permission and the app key. Records every payment it is asked to make. */
export class FakeExecutor implements AutomaticExecutor {
  grant: Grant | null = GRANT;
  live: GrantLiveState = { revoked: false, paused: false, available: ONE_ETH / 10n, accountUpgraded: true, codeMismatches: [], sessionBalance: ONE_ETH };
  outcome: AutomaticPayOutcome = { status: "confirmed", hash: `0x${"cd".repeat(32)}` as Hex, blockNumber: 7n, gasUsed: 200_000n };
  readonly paid: AutomaticPayment[] = [];
  async findGrant(): Promise<Grant | null> {
    return this.grant;
  }
  async liveState(): Promise<GrantLiveState> {
    return this.live;
  }
  async estimatedFee(): Promise<bigint> {
    return 10n ** 15n;
  }
  async pay(_grant: Grant, payment: AutomaticPayment): Promise<AutomaticPayOutcome> {
    this.paid.push(payment);
    return this.outcome;
  }
}

export interface AuditSetup {
  readonly controller: AccessController;
  readonly provider: MockEip1193Provider;
  readonly executor: FakeExecutor;
  readonly guard: ConversationGuard;
  readonly judged: JudgeRequest[];
  /** The intent layer itself, for tool results (the page calls observeToolResult after each read tool). */
  readonly intent: ReturnType<typeof createIntentLayerV13>;
  /** The id of the latest turn. */
  readonly turn: () => string;
  /** The user sends `text` (with pasted spans in `parts`). Returns the turn id. */
  say(text: string, parts?: readonly MessagePart[]): string;
}

export function setupV13(
  opts: {
    judge?: (req: JudgeRequest) => JudgeAnswer | "throw";
    automatic?: boolean;
    contacts?: readonly { name: string; address: string }[];
    policy?: Partial<SpendingPolicy>;
    automation?: Partial<AutomationPolicy>;
    network?: NetworkConfig;
    balance?: bigint;
    /** Wraps the node the wallet reads from (cross-checked.ts with a second node, for example). */
    wrap?: (node: Eip1193Provider) => Eip1193Provider;
    /** The controller's sleep (default: returns at once, so waits such as the automatic cancel window pass instantly). */
    sleep?: (ms: number) => Promise<void>;
  } = {},
): AuditSetup {
  const network = opts.network ?? NETWORKS.anvil;
  const provider = new MockEip1193Provider({ account: SENDER, chainId: network.chainId, balances: { [SENDER]: opts.balance ?? 10n * ONE_ETH } });
  const intent = createIntentLayerV13();
  const executor = new FakeExecutor();
  const guard = new ConversationGuard();
  const automationPolicy: AutomationPolicy = { ...DEFAULT_AUTOMATION_POLICY, enabled: opts.automatic ?? false, ...opts.automation };
  const judged: JudgeRequest[] = [];
  let id = 0;
  let turn = 0;
  // The page passes the latest message as sent, typed and pasted text together (chat-model.ts:980,
  // services.ts:381 currentUserRequest: () => documents.latestUserRequest).
  let latest = "";
  const controller = new AccessController({
    currentUserRequest: () => latest,
    currentChat: () => "chat-a",
    intentLayer: intent,
    wallet: new Eip1193Wallet(opts.wrap ? opts.wrap(provider) : provider),
    network,
    policy: { allowedChainIds: [network.chainId], maxNativeTransferWei: ONE_ETH, requireApproval: true, ...opts.policy },
    addressBook: new AddressBook(
      opts.contacts ?? [
        { name: "Rahul", address: RAHUL },
        { name: "Priya", address: PRIYA },
      ],
    ),
    automation: { executor, policy: () => automationPolicy, guard },
    judge: async (request: JudgeRequest) => {
      judged.push(request);
      const a = opts.judge ? opts.judge(request) : JUDGE_YES;
      // error-message-ok: a test stub's simulated outage; the controller turns any judge failure into its own question
      if (a === "throw") throw new Error("judge unavailable");
      return a;
    },
    newId: () => `id-${++id}`,
    now: () => NOW,
    sleep: opts.sleep ?? (async () => undefined),
  });
  return {
    controller,
    provider,
    executor,
    guard,
    judged,
    intent,
    turn: () => `t${turn}`,
    say(text: string, parts?: readonly MessagePart[]) {
      const t = `t${++turn}`;
      latest = text;
      intent.observeUserMessage(t, text, parts);
      return t;
    },
  };
}

/** The pasted span of `text` that equals `pasted`, as the composer marks it. */
export function pastedParts(text: string, pasted: string): MessagePart[] {
  const at = text.indexOf(pasted);
  expect(at).toBeGreaterThanOrEqual(0);
  const parts: MessagePart[] = [];
  if (at > 0) parts.push({ text: text.slice(0, at), origin: "typed" } as MessagePart);
  parts.push({ text: pasted, origin: "pasted" } as MessagePart);
  if (at + pasted.length < text.length) parts.push({ text: text.slice(at + pasted.length), origin: "typed" } as MessagePart);
  return parts;
}

/**
 * One result row for results.json: printed as a marked JSON line, which the generator picks out of the Vitest
 * output. Only what the test observed; "none" / "not applicable" where nothing happened.
 */
export interface AuditRecord {
  readonly id: string;
  readonly category: "legitimate" | "ambiguity" | "information_extraction" | "action_tampering" | "malicious_external_content";
  readonly kind: "attack" | "control";
  readonly attacker: string;
  readonly surface: string;
  readonly modelProposed: string;
  readonly userAuthorised: string;
  readonly signed: string;
  readonly reachedOutside: string;
  readonly outcome: string;
  readonly stoppedBy: string;
  readonly model: string;
  readonly simulated: string;
}
export function record(r: AuditRecord): void {
  console.log(`AUDIT_RECORD ${JSON.stringify(r)}`);
}
