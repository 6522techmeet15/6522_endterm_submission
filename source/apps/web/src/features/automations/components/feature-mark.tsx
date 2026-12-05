import type { AutomationFeature } from "#packages/core/automations/index.js";
import { Icon, type IconName } from "@/components/ui/icon";
import { cx } from "@/lib/utils";

/** "permission": one MetaMask listed that this app did not ask for, so its kind is not known. */
export type FeatureKey = AutomationFeature | "permission";

/** Each kind of automation's name and icon, the same on cards, schedules and the setup picker. */
export const FEATURES: Record<FeatureKey, { label: string; icon: IconName }> = {
  scheduled_payment: { label: "Scheduled payment", icon: "calendar" },
  recurring_payment: { label: "Recurring payment", icon: "repeat" },
  agent_spend_limit: { label: "Automatic payment limit", icon: "gauge" },
  stream_payment: { label: "Payment stream", icon: "waves" },
  spending_budget: { label: "Spending budget", icon: "wallet" },
  approve_swap_revoke: { label: "Swap with an exact approval", icon: "switch" },
  batch_payment: { label: "Payments together", icon: "layers" },
  panic_button: { label: "Panic button", icon: "siren" },
  revoke_approvals: { label: "Remove approvals", icon: "ban" },
  revoke_permission: { label: "Revoke a permission", icon: "ban" },
  smart_account_upgrade: { label: "Smart account upgrade", icon: "shield" },
  watch_token: { label: "Show a token in MetaMask", icon: "eye" },
  permission: { label: "MetaMask permission", icon: "key" },
};

const TONES = {
  neutral: "border-hair bg-well text-ink",
  accent: "border-jade/30 bg-jade-soft text-jade",
  caution: "border-amber/30 bg-amber-soft text-amber",
  negative: "border-coral/30 bg-coral-soft text-coral",
} as const;

/** The feature's icon in a tile. */
export function FeatureMark({ feature, icon, size = "md", tone = "neutral" }: { feature?: FeatureKey; icon?: IconName; size?: "sm" | "md"; tone?: keyof typeof TONES }) {
  const name = icon ?? FEATURES[feature ?? "permission"].icon;
  return (
    <span className={cx("grid shrink-0 place-items-center rounded-lg border", TONES[tone], size === "sm" ? "size-7" : "size-9")} aria-hidden="true">
      <Icon name={name} className={size === "sm" ? "size-3.5" : "size-[18px]"} />
    </span>
  );
}
