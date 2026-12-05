/**
 * An amount the model copied as the user wrote it, with its unit ("0.01 ETH", "5 USDC", "$20", "100 INR"), read into
 * the fields the checks take (#554). Small models had to sort the unit themselves (ETH, a token, US dollars, another
 * currency) and pick one of four fields: they sent "5 USDC" as dollars, "100 INR" as dollars, and "some ETH" as an
 * amount the server refused. Now the model copies the amount, and code reads the unit:
 *
 * - "$20", "20 USD", "20 dollars", "20 bucks": `amountUsd` "20", paid in ETH at the live price (intent/layer/usd.ts).
 * - another currency ("100 INR", "₹100", "€20"): no amount, so the page asks for it in US dollars or ETH, or the rate
 *   (intent/layer/origin.ts, OTHER_CURRENCY). Never converted, never read as dollars.
 * - any other unit: `token` and `amount` ("ETH" too: a call whose token is ETH is read as ETH, intent/proposal.ts).
 *   "ether" is ETH. The token checks then find it on the list, or ask which token was meant.
 * - no number ("some ETH"): no amount, so the page asks how much. With `wholeBalance`, the unit alone names the asset.
 * - a number with no unit: left as it is (a call that names no asset is never read as ETH).
 *
 * The checks after this are the same as before: the intent layer still compares the amount and its asset with the
 * user's own words. A call in the earlier form (amountEth, amountUsd, token) is left as it is.
 */

import { FIAT_SIGNS, isFiatWord } from "../intent/layer/currencies.js";
import { isUsQualified } from "../intent/layer/lexicon.js";


/** Words and signs for US dollars, as the intent layer reads them (intent/layer/lexicon.ts USD_WORDS). */
const USD = new Set(["$", "usd", "dollar", "dollars", "buck", "bucks"]);
/** Other currencies: never paid, never read as dollars. */
/** Money other than US dollars: the full ISO 4217 list, names and signs (intent/layer/currencies.ts). */
const OTHER_FIAT = { has: isFiatWord };
/** Words for ETH that are not its symbol. */
const ETH_WORDS = new Set(["ether", "ethereum", "eth"]);
/** A currency sign, a number (a fraction or a comma left for the checks), and a unit: "$20", "0.01 ETH", "0,005 eth". */
const SIGNS = `$${FIAT_SIGNS}`;
const WRITTEN = new RegExp(`^([${SIGNS}])?\\s*(\\(?\\s*\\d[\\d.,/*+\\-()% ]*?)\\s*((?![eE][0-9])[A-Za-z${SIGNS}][A-Za-z0-9.]{0,19}|0x[0-9a-fA-F]{40})?$`);
/** A number, then one or two words that qualify a currency word: "1.06 US dollars", "100 Indian rupees". */
const QUALIFIED = /^(.*\d[^A-Za-z]*?)\s+([A-Za-z][A-Za-z.]{0,19}(?:\s+[A-Za-z][A-Za-z.]{0,19})?)\s+([A-Za-z]{1,20})$/;

/**
 * A currency written with a qualifier, as one unit (#551): US dollars ("1.06 US dollars", "5 U.S. dollars",
 * "5 United States dollars") as "USD"; any other qualified currency ("100 Canadian dollars", "100 Indian rupees") as
 * another currency (null), which the page asks about and never pays as US dollars. Anything else is left as it is.
 */
function qualifiedCurrency(text: string): string | null {
  const m = QUALIFIED.exec(text);
  if (!m) return text;
  const [, number, qualifier, currency] = m as unknown as [string, string, string, string];
  const words = qualifier.toLowerCase().split(/[\s.]+/).filter(Boolean);
  if (isUsQualified(words, currency.toLowerCase())) return `${number} USD`;
  return USD.has(currency.toLowerCase()) || OTHER_FIAT.has(currency) ? null : text;
}

/** A unit alone, for an amount with no number ("some ETH", "USDC"): the last word. */
const UNIT_ALONE = /(?:^|\s)([A-Za-z][A-Za-z0-9.]{0,19}|0x[0-9a-fA-F]{40})$/;

/** The tools whose `amount` may carry its unit. */
export const AMOUNT_AS_WRITTEN_TOOLS = new Set(["propose_transfer", "check_transfer", "propose_scheduled_payment", "propose_recurring_payment"]);

/** The arguments with an amount as written read into amountUsd, or token and amount; anything else unchanged. */
export function amountAsWritten(args: unknown): unknown {
  if (typeof args !== "object" || args === null || Array.isArray(args)) return args;
  // "wholeBalance": false next to an amount says nothing: it is left out, not refused as a second amount (#554:
  // qwen3:1.7b wrote it in about one call in ten, and the transfer was refused).
  if ((args as Record<string, unknown>).wholeBalance === false) {
    const { wholeBalance: _left, ...without } = args as Record<string, unknown>;
    void _left;
    return amountAsWritten(without);
  }
  const a = args as Record<string, unknown>;
  // An amount with its unit in the recipient's place ("15 DAI", typed as the answer to "How much?", held-out set):
  // it is the amount, and the recipient is missing, so the page asks for it.
  if (typeof a.recipient === "string" && a.amount === undefined && a.amountEth === undefined && a.amountUsd === undefined && a.amountWei === undefined) {
    const m = WRITTEN.exec(a.recipient.trim());
    if (m?.[3] !== undefined || m?.[1] !== undefined) {
      const { recipient, ...others } = a;
      return amountAsWritten({ ...others, amount: recipient });
    }
  }
  const raw = a.amount;
  if (typeof raw !== "string" || a.amountUsd !== undefined || a.amountEth !== undefined || a.amountWei !== undefined) return args;
  const text = qualifiedCurrency(raw.trim());
  const rest: Record<string, unknown> = { ...a };
  delete rest.amount;
  if (text === null) return rest; // another currency: the page asks for the amount in US dollars or ETH
  if (!/\d/.test(text)) {
    // No number: the page asks how much. With wholeBalance, the unit names the asset.
    const unit = UNIT_ALONE.exec(text)?.[1];
    if (a.wholeBalance === true && unit && rest.token === undefined && !USD.has(unit.toLowerCase()) && !OTHER_FIAT.has(unit.toLowerCase())) {
      return { ...rest, token: ETH_WORDS.has(unit.toLowerCase()) ? "ETH" : unit };
    }
    return rest;
  }
  const m = WRITTEN.exec(text);
  if (!m) return args; // another form: the checks refuse it with what they want
  const [, sign, number = "", unitRaw] = m;
  const unit = (sign ?? unitRaw ?? "").toLowerCase();
  const value = number.trim();
  if (sign && unitRaw && !(USD.has(sign) && USD.has(unitRaw.toLowerCase()))) return args; // "$20 EUR": two units
  if (!unit) return args;
  if (USD.has(unit)) return { ...rest, amountUsd: value };
  if (OTHER_FIAT.has(unit)) return rest;
  const symbol = ETH_WORDS.has(unit) ? "ETH" : (unitRaw as string);
  // A token the call already names (a card's answer put it in): the unit must be the same one.
  if (typeof rest.token === "string" && rest.token.trim().toLowerCase() !== symbol.toLowerCase()) return args;
  return { ...rest, token: typeof rest.token === "string" ? rest.token : symbol, amount: value };
}
