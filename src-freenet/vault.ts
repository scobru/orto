// Orto vault contract (contracts/vault) from the browser: the encrypted records of one identity, replicated on Freenet.
// Parameters = owner Ed25519 pubkey (32 bytes) || salt (16 bytes); state and delta are the same JSON of signed records.
import {
  ContractContainer,
  ContractKey,
  ContractType,
  DeltaUpdate,
  GetRequest,
  PutRequest,
  SubscribeRequest,
  UpdateData,
  UpdateDataType,
  UpdateRequest,
  WasmContractV1,
} from "@freenetorg/freenet-stdlib";
import { ContractCodeT } from "@freenetorg/freenet-stdlib/common";
import { RelatedContractsT } from "@freenetorg/freenet-stdlib/client-request";
import { blake3 } from "@noble/hashes/blake3.js";
import { api, onReconnect, updateListeners } from "./chunks";
import "./delegate"; // exposes FreenetDelegate (node-kept identity values) from the same bundle
import "./radica"; // exposes FreenetRadica (read Radica feeds) from the same bundle

export type VaultRecord = { data: string; updated_at: number; deleted: boolean; sig: string; cert: Record<string, unknown> | null };
export type VaultState = { records: Record<string, VaultRecord>; updated_at: number };

const TIMEOUT_MS = 30000;
const withTimeout = <T>(p: Promise<T>): Promise<T> => {
  let t: ReturnType<typeof setTimeout>;
  return Promise.race([p, new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Error("Freenet request timeout")), TIMEOUT_MS); })])
    .finally(() => clearTimeout(t));
};

const hexBytes = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const isNotFoundFor = (e: unknown, key: ContractKey): boolean => {
  const msg = String((e as Error)?.message ?? e ?? "");
  if (msg === "Contract not found") return true;
  if (!/not found/i.test(msg)) return false;
  const b58 = msg.match(/\b[1-9A-HJ-NP-Za-km-z]{32,50}\b/g);
  return !b58 || b58.includes(key.encode());
};

type VaultCode = { codeArr: number[]; hash: Uint8Array; hashArr: number[] };
let codeP: Promise<VaultCode> | undefined;
function vaultCode(): Promise<VaultCode> {
  if (codeP) return codeP;
  codeP = (async () => {
    const base = globalThis.location?.pathname?.replace(/[^/]*$/, "") ?? "./";
    const origin = globalThis.location?.origin && globalThis.location.origin !== "null" ? globalThis.location.origin : "";
    const r = await fetch(`${origin}${base}orto_vault.wasm`);
    if (!r.ok) throw new Error(`Cannot load orto_vault.wasm: HTTP ${r.status}`);
    const code = new Uint8Array(await r.arrayBuffer());
    const hash = blake3(code);
    return { codeArr: Array.from(code), hash, hashArr: Array.from(hash) };
  })().catch((e) => { codeP = undefined; throw e; });
  return codeP;
}

async function vaultKey(paramsHex: string): Promise<ContractKey> {
  const { hash } = await vaultCode();
  const pb = hexBytes(paramsHex);
  const pre = new Uint8Array(hash.length + pb.length);
  pre.set(hash, 0);
  pre.set(pb, hash.length);
  return new ContractKey(blake3(pre), hash);
}

const pushChains = new Map<string, Promise<unknown>>();
const activeVaults = new Map<string, Set<() => void>>();

onReconnect(() => {
  (async () => {
    for (const [paramsHex, fns] of activeVaults) {
      try {
        const client = await api();
        const key = await vaultKey(paramsHex);
        await withTimeout(client.subscribe(new SubscribeRequest(key))).catch(() => {});
      } catch (_) {}
      for (const fn of fns) {
        try { fn(); } catch (_) {}
      }
    }
  })().catch(() => {});
});

/** The vault on the network (subscribing to its changes), or null when it was never published. */
export async function getVault(paramsHex: string): Promise<VaultState | null> {
  const client = await api();
  const key = await vaultKey(paramsHex);
  try {
    const r = await withTimeout(client.get(new GetRequest(key, false, true)));
    return r.state.length ? JSON.parse(new TextDecoder().decode(Uint8Array.from(r.state))) : { records: {}, updated_at: 0 };
  } catch (e) {
    if (isNotFoundFor(e, key)) return null;
    throw e;
  }
}

/** Send signed records: `exists` false publishes the contract with them as its first state. */
export function pushVault(paramsHex: string, delta: VaultState, exists: boolean): Promise<void> {
  const prev = pushChains.get(paramsHex) || Promise.resolve();
  const run = prev.then(async () => {
    const client = await api();
    const key = await vaultKey(paramsHex);
    const bytes = Array.from(new TextEncoder().encode(JSON.stringify(delta)));
    const doUpdate = () =>
      withTimeout(client.update(new UpdateRequest(key, new UpdateData(UpdateDataType.DeltaUpdate, new DeltaUpdate(bytes)))));
    const doPut = async () => {
      const { codeArr, hashArr } = await vaultCode();
      const contract = new WasmContractV1(new ContractCodeT(codeArr, hashArr), Array.from(hexBytes(paramsHex)), key);
      await withTimeout(client.put(new PutRequest(new ContractContainer(ContractType.WasmContractV1, contract), bytes, new RelatedContractsT(), true)));
    };
    if (exists) {
      try {
        await doUpdate();
      } catch (e) {
        if (isNotFoundFor(e, key)) {
          await doPut();
        } else {
          throw e;
        }
      }
      return;
    }
    try {
      await doPut();
    } catch (e) {
      if (/already exists|duplicate/i.test(String(e))) {
        await doUpdate();
      } else {
        throw e;
      }
    }
  });
  const tail = run.catch(() => {});
  pushChains.set(paramsHex, tail);
  return run.finally(() => {
    if (pushChains.get(paramsHex) === tail) pushChains.delete(paramsHex);
  });
}

/** Call `fn` whenever the vault with these parameters changes on the network. Returns unsubscribe. */
export async function onVaultUpdate(paramsHex: string, fn: () => void): Promise<() => void> {
  const want = (await vaultKey(paramsHex)).encode();
  const l = (k: string) => k === want && fn();
  updateListeners.add(l);
  let set = activeVaults.get(paramsHex);
  if (!set) activeVaults.set(paramsHex, (set = new Set()));
  set.add(fn);
  return () => {
    updateListeners.delete(l);
    const s = activeVaults.get(paramsHex);
    if (s) {
      s.delete(fn);
      if (!s.size) activeVaults.delete(paramsHex);
    }
  };
}

if (typeof globalThis !== "undefined") {
  (globalThis as unknown as Record<string, unknown>).FreenetVault = { getVault, pushVault, onVaultUpdate };
}
