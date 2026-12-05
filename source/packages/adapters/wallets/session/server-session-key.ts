import { toAccount } from "viem/accounts";
import type { LocalAccount } from "viem";
import type { Address, Hex } from "../../../core/wallet/types.js";
import type { SessionKey, SessionKeyInfo, SessionKeyStore } from "./session-key.js";

/**
 * A session-key store whose keys live in the local chat server, never in the browser (#386).
 *
 * The page does all the public work (building the redeemDelegations transaction or the EIP-712
 * delegation ticket, reading gas and nonce from the RPC). This store's `signer` is a *remote*
 * account: it carries the key's public address but holds no key material. Every sign call forwards
 * to the chat server (`/session-keys/...`, with the chat token), which holds the key and signs. So a
 * browser extension in the page's origin can no longer read or decrypt the key — it is not here.
 *
 * It still cannot stop page-origin code from *asking* the server to sign (the chat token is in the
 * page); the on-chain permission bounds that, and server-side policy checks are a follow-up.
 */
export class ServerSessionKeyStore implements SessionKeyStore {
  readonly #base: string;
  readonly #token: string;
  readonly #fetch: typeof fetch;

  constructor(opts: { readonly baseUrl: string; readonly token: string; readonly fetchFn?: typeof fetch }) {
    this.#base = opts.baseUrl;
    this.#token = opts.token;
    this.#fetch = opts.fetchFn ?? fetch.bind(globalThis);
  }

  async load(account: Address, chainId: number): Promise<SessionKey | null> {
    const info = (await this.#post("info", { account, chainId })).key as SessionKeyInfo | null;
    return info ? { ...info, signer: this.#signer(info) } : null;
  }

  async create(account: Address, chainId: number): Promise<SessionKey> {
    const info = (await this.#post("create", { account, chainId })).key as SessionKeyInfo;
    return { ...info, signer: this.#signer(info) };
  }

  async remove(account: Address, chainId: number): Promise<void> {
    await this.#post("remove", { account, chainId });
  }

  async list(): Promise<SessionKeyInfo[]> {
    const res = await this.#send("session-keys", "GET");
    return (res.keys as SessionKeyInfo[]) ?? [];
  }

  /** A viem account that signs by asking the server. It never sees the private key. */
  #signer(info: SessionKeyInfo): LocalAccount {
    const { account, chainId } = info;
    const post = this.#post.bind(this);
    return toAccount({
      address: info.address,
      async signTransaction(transaction) {
        // The server signs the EIP-1559 transaction the page built and returns the raw signed bytes.
        const wire = wireTransaction(transaction as unknown as Record<string, unknown>);
        return (await post("sign-transaction", { account, chainId, transaction: wire })).raw as Hex;
      },
      async signTypedData(typedData) {
        return (await post("sign-typed-data", { account, chainId, typedData })).signature as Hex;
      },
      async signMessage({ message }) {
        return (await post("sign-message", { account, chainId, message })).signature as Hex;
      },
    });
  }

  #post(action: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.#send(`session-keys/${action}`, "POST", body);
  }

  async #send(path: string, method: string, body?: Record<string, unknown>): Promise<Record<string, unknown>> {
    let res: Response;
    try {
      res = await this.#fetch(new URL(`/${path}`, this.#base).toString(), {
        method,
        headers: {
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          ...(this.#token ? { "X-Chat-Token": this.#token } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body, bigintReplacer) }),
        redirect: "error",
      });
    } catch {
      throw new Error("Could not reach the chat server for automatic payments. Start it (./ethps start), then try again.");
    }
    const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok || json === null) {
      // error-message-ok: the automatic-payments flow catches this and shows its own card message
      const detail = typeof json?.error === "string" ? json.error : `status ${res.status}`;
      throw new Error(`The chat server could not handle a session-key request (${detail}).`); // error-message-ok: shown as the card's own message
    }
    return json;
  }
}

/** JSON cannot hold a bigint; send numbers viem produced (value, gas, fees, salt) as hex strings. */
function bigintReplacer(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? `0x${value.toString(16)}` : value;
}

/** The transaction fields the server needs, from the request viem already filled (nonce, gas, fees). */
function wireTransaction(transaction: Record<string, unknown>): Record<string, unknown> {
  for (const field of ["gas", "maxFeePerGas", "maxPriorityFeePerGas", "nonce", "chainId", "to"] as const) {
    if (transaction[field] === undefined || transaction[field] === null) {
      // error-message-ok: developer guard; viem fills these before signing, so this is an internal invariant
      throw new Error(`The automatic-payment transaction was missing ${field}, so it was not signed.`);
    }
  }
  return {
    to: transaction.to,
    value: transaction.value ?? 0n,
    data: transaction.data ?? "0x",
    nonce: transaction.nonce,
    gas: transaction.gas,
    maxFeePerGas: transaction.maxFeePerGas,
    maxPriorityFeePerGas: transaction.maxPriorityFeePerGas,
    chainId: transaction.chainId,
  };
}
