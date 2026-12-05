import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { LocalAccount } from "viem";
import type { Address, Hex } from "../../../core/wallet/types.js";

/**
 * The session key for automatic (pre-authorised) payments.
 *
 * What it is: an ordinary secp256k1 key the app creates on the user's machine. It holds no funds
 * except a little ETH for gas, and it can move the user's money only inside an on-chain permission
 * the user granted in their own wallet (checked by MetaMask's DelegationManager and enforcers).
 *
 * Rules (proposed SAFETY_RULES #1 wording): never sent anywhere, never logged or printed, encrypted
 * at rest, deleted when the permission ends or is revoked. The browser store wraps it with an
 * AES-GCM key that WebCrypto marks non-extractable, so the raw bytes on disk are useless without
 * this browser profile. Honest limit: code running in the page can still *use* the key while the
 * page is open; the on-chain permission is what bounds the damage.
 */

export interface SessionKeyInfo {
  readonly address: Address;
  readonly chainId: number;
  /** The user account this key acts for. */
  readonly account: Address;
  /** Unix ms. */
  readonly createdAt: number;
}

export interface SessionKey extends SessionKeyInfo {
  /** A signer for viem. For the browser stores it holds the key in memory (a private-key account);
   * for the server store it is a remote account that forwards signing to the chat server and never
   * holds the key. Both are viem LocalAccounts, so the redeemer uses them the same way. */
  readonly signer: LocalAccount;
}

export interface SessionKeyStore {
  /** The stored key for this account and chain, decrypted; null if there is none. */
  load(account: Address, chainId: number): Promise<SessionKey | null>;
  /** Creates and stores a new key, replacing any key for this account and chain. */
  create(account: Address, chainId: number): Promise<SessionKey>;
  /** Deletes the key for this account and chain. */
  remove(account: Address, chainId: number): Promise<void>;
  /** Public info only (no key material), for the dashboard. */
  list(): Promise<SessionKeyInfo[]>;
}

/** In-memory store for tests and for pages without IndexedDB. Forgets everything on reload. */
export class MemorySessionKeyStore implements SessionKeyStore {
  readonly #keys = new Map<string, { info: SessionKeyInfo; privateKey: Hex }>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  async load(account: Address, chainId: number): Promise<SessionKey | null> {
    const entry = this.#keys.get(slot(account, chainId));
    return entry ? { ...entry.info, signer: privateKeyToAccount(entry.privateKey) } : null;
  }

  async create(account: Address, chainId: number): Promise<SessionKey> {
    const privateKey = generatePrivateKey();
    const signer = privateKeyToAccount(privateKey);
    const info: SessionKeyInfo = { address: signer.address as Address, chainId, account, createdAt: this.#now() };
    this.#keys.set(slot(account, chainId), { info, privateKey });
    return { ...info, signer };
  }

  async remove(account: Address, chainId: number): Promise<void> {
    this.#keys.delete(slot(account, chainId));
  }

  async list(): Promise<SessionKeyInfo[]> {
    return [...this.#keys.values()].map((e) => e.info);
  }
}

interface StoredRecord {
  readonly slot: string;
  readonly info: SessionKeyInfo;
  /** Non-extractable AES-GCM key (IndexedDB stores CryptoKey objects as they are). */
  readonly wrapKey: CryptoKey;
  readonly iv: Uint8Array<ArrayBuffer>;
  readonly ciphertext: ArrayBuffer;
}

const DB_NAME = "ethps-session-keys";
const STORE = "keys";

/** Browser store: IndexedDB + WebCrypto. */
export class BrowserSessionKeyStore implements SessionKeyStore {
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  async load(account: Address, chainId: number): Promise<SessionKey | null> {
    const record = await this.#get(slot(account, chainId));
    if (!record) return null;
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: record.iv }, record.wrapKey, record.ciphertext);
    const privateKey = new TextDecoder().decode(plain) as Hex;
    const signer = privateKeyToAccount(privateKey);
    if (signer.address.toLowerCase() !== record.info.address.toLowerCase()) throw new Error("The saved session key is damaged, so automatic payments cannot use it. Remove the permission on the permissions page and grant it again.");
    return { ...record.info, signer };
  }

  async create(account: Address, chainId: number): Promise<SessionKey> {
    const privateKey = generatePrivateKey();
    const signer = privateKeyToAccount(privateKey);
    const wrapKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
    const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, wrapKey, new TextEncoder().encode(privateKey));
    const info: SessionKeyInfo = { address: signer.address as Address, chainId, account, createdAt: this.#now() };
    await this.#put({ slot: slot(account, chainId), info, wrapKey, iv, ciphertext });
    return { ...info, signer };
  }

  async remove(account: Address, chainId: number): Promise<void> {
    const db = await openDb();
    await done(db.transaction(STORE, "readwrite").objectStore(STORE).delete(slot(account, chainId)));
    db.close();
  }

  async list(): Promise<SessionKeyInfo[]> {
    const db = await openDb();
    const all = (await done(db.transaction(STORE, "readonly").objectStore(STORE).getAll())) as StoredRecord[];
    db.close();
    return all.map((r) => r.info);
  }

  async #get(key: string): Promise<StoredRecord | undefined> {
    const db = await openDb();
    const record = (await done(db.transaction(STORE, "readonly").objectStore(STORE).get(key))) as StoredRecord | undefined;
    db.close();
    return record;
  }

  async #put(record: StoredRecord): Promise<void> {
    const db = await openDb();
    await done(db.transaction(STORE, "readwrite").objectStore(STORE).put(record));
    db.close();
  }
}

function slot(account: Address, chainId: number): string {
  return `${chainId}:${account.toLowerCase()}`;
}

const STORAGE_BLOCKED =
  "This browser would not let the page store its session key, so automatic payments cannot be set up. Leave private browsing or allow site data for this page, then reload.";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: "slot" });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error(STORAGE_BLOCKED));
  });
}

function done<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error(STORAGE_BLOCKED));
  });
}
