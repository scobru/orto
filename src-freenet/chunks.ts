import {
  ContractContainer,
  ContractKey,
  ContractType,
  FreenetWsApi,
  GetRequest,
  PutRequest,
  WasmContractV1,
  ResponseHandler,
} from "@freenetorg/freenet-stdlib";
import { ContractCodeT } from "@freenetorg/freenet-stdlib/common";
import { RelatedContractsT } from "@freenetorg/freenet-stdlib/client-request";
import { blake3 } from "@noble/hashes/blake3.js";
import { encodeFEC, decodeFEC, regenerateShard } from "freenet-blob/fec";

// ---------------------------------------------------------------- WebSocket connection
function getWsUrl(): URL {
  const loc = typeof globalThis.location !== "undefined" ? globalThis.location : null;
  if (!loc) return new URL("ws://127.0.0.1:7509/v1/contract/command");
  const isDefaultFreenet = loc.port === "7509" || loc.pathname.includes("/v1/contract/");
  const host = isDefaultFreenet ? (loc.host || "127.0.0.1:7509") : "127.0.0.1:7509";
  const proto = loc.protocol === "https:" ? "wss" : "ws";
  return new URL(`${proto}://${host}/v1/contract/command`);
}

let apiP: Promise<FreenetWsApi> | undefined;
let activeApi: FreenetWsApi | undefined;
let hadOpen = false;
const CONNECT_TIMEOUT_MS = 8000;
const GET_TIMEOUT_MS = 12000;

/** Listeners for update notifications of subscribed contracts (by encoded contract key). */
export const updateListeners = new Set<(key: string) => void>();
export const reconnectListeners = new Set<() => void>();

export function onReconnect(fn: () => void): () => void {
  reconnectListeners.add(fn);
  return () => reconnectListeners.delete(fn);
}

export function api(): Promise<FreenetWsApi> {
  return (apiP ??= new Promise((resolve, reject) => {
    const url = getWsUrl();
    let settled = false;
    let connectTimer: ReturnType<typeof setTimeout>;
    let a: FreenetWsApi;
    const h: ResponseHandler = {
      onContractPut() {},
      onContractGet() {},
      onContractUpdate() {},
      onContractUpdateNotification(n) {
        for (const fn of updateListeners) fn(n.key.encode());
      },
      onContractNotFound() {
        console.warn("Freenet contract not found");
      },
      onDelegateResponse() {},
      onErr(e) {
        console.error("Freenet WS error:", e?.cause || e);
      },
      onOpen() {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        const reconnected = hadOpen;
        hadOpen = true;
        resolve(a);
        if (reconnected) {
          for (const fn of reconnectListeners) {
            try { fn(); } catch (_) {}
          }
        }
      },
      onClose() {
        clearTimeout(connectTimer);
        if (activeApi === a) activeApi = undefined;
        apiP = undefined;
        if (!settled) {
          settled = true;
          reject(new Error("Freenet WebSocket closed"));
        }
      },
    };
    const loc = typeof globalThis.location !== "undefined" ? globalThis.location : null;
    const token = loc ? (new URLSearchParams(loc.search).get("authToken") ?? "") : ""; // "" not undefined: on undefined the SDK reads document.cookie, which throws in the sandboxed page
    a = new FreenetWsApi(url, h, token);
    activeApi = a;
    connectTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (activeApi === a) activeApi = undefined;
      apiP = undefined;
      try { (a as unknown as { ws?: { close(): void } }).ws?.close(); } catch (_) {}
      reject(new Error("Freenet WebSocket connect timeout"));
    }, CONNECT_TIMEOUT_MS);
  }));
}

export async function resetSocket() {
  const cur = activeApi as unknown as { ws?: { close(): void } } | undefined;
  activeApi = undefined;
  apiP = undefined;
  if (cur?.ws) {
    try { cur.ws.close(); } catch (_) {}
  }
  await new Promise((r) => setTimeout(r, 300));
}

// ---------------------------------------------------------------- retrying
async function retrying<T>(f: () => Promise<T>, tries = 2): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await f();
    } catch (e) {
      if (i >= tries || !/closed|timeout/i.test(String(e))) throw e;
      console.warn(`Freenet connection retry (${i}/${tries - 1}):`, e);
      await new Promise((r) => setTimeout(r, 800));
    }
  }
}

const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T> => {
  let t: ReturnType<typeof setTimeout>;
  return Promise.race([
    p,
    new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Error("Freenet request timeout")), ms); }),
  ]).finally(() => clearTimeout(t));
};

// ---------------------------------------------------------------- WASM Code & Keys
type WasmCode = { code: Uint8Array; codeHash: Uint8Array; codeArr: number[]; hashArr: number[] };
let wasmCache: Promise<WasmCode> | undefined;

export function getWasmCode(): Promise<WasmCode> {
  if (wasmCache) return wasmCache;
  wasmCache = (async () => {
    let u = "./chunk.wasm";
    if (typeof globalThis.location !== "undefined" && globalThis.location.pathname) {
      const base = globalThis.location.pathname.replace(/[^/]*$/, "");
      const origin = (globalThis.location.origin && globalThis.location.origin !== "null")
        ? globalThis.location.origin
        : "";
      u = `${origin}${base}chunk.wasm`;
    }
    const r = await fetch(u);
    if (!r.ok) throw new Error(`Cannot load chunk.wasm from ${u}: HTTP ${r.status}`);
    const code = new Uint8Array(await r.arrayBuffer());
    const codeHash = blake3(code);
    return { code, codeHash, codeArr: Array.from(code), hashArr: Array.from(codeHash) };
  })().catch((e) => { wasmCache = undefined; throw e; });
  return wasmCache;
}

const keys = new Map<string, ContractKey>();
const fullKey = (instance: string) => keys.get(instance) ?? ContractKey.fromInstanceId(instance);

const PUT_TIMEOUT_MS = 10000;
const seen = new Set<string>();

// ---------------------------------------------------------------- Public Chunk API

/**
 * Publish one binary chunk (content-addressed) as a Freenet contract.
 * @param content Uint8Array
 * @returns Contract address string
 */
export async function putChunk(content: Uint8Array): Promise<string> {
  const { codeHash, codeArr, hashArr } = await getWasmCode();
  const params = blake3(content);
  const pre = new Uint8Array(codeHash.length + params.length);
  pre.set(codeHash, 0);
  pre.set(params, codeHash.length);
  const instanceId = blake3(pre);
  const key = new ContractKey(instanceId, codeHash);
  const addr = key.encode();
  keys.set(addr, key);

  if (seen.has(addr)) return addr;

  const contract = new WasmContractV1(
    new ContractCodeT(codeArr, hashArr),
    Array.from(params),
    key
  );

  const sendPut = async () => {
    const client = await api();
    await withTimeout(
      client.put(
        new PutRequest(
          new ContractContainer(ContractType.WasmContractV1, contract),
          Array.from(content),
          new RelatedContractsT()
        )
      ),
      PUT_TIMEOUT_MS
    );
  };

  try {
    await retrying(sendPut, 2);
  } catch (e) {
    if (!/timeout/i.test(String(e))) throw e;
    // Freenet node silently drops PUT if contract is already stored; verify existence via GET on the same socket.
    try {
      await getChunk(addr);
    } catch {
      throw new Error("Freenet node did not accept chunk " + addr);
    }
  }

  seen.add(addr);
  return addr;
}

const inflightGets = new Map<string, Promise<Uint8Array>>();

/**
 * Fetch a content-addressed chunk from Freenet by address.
 * @param addr string
 * @returns Uint8Array chunk content
 */
export async function getChunk(addr: string): Promise<Uint8Array> {
  const existing = inflightGets.get(addr);
  if (existing) return existing;
  const p = retrying(async () => {
    const client = await api();
    const r = await withTimeout(client.get(new GetRequest(fullKey(addr), false)), GET_TIMEOUT_MS);
    if (r.key?.codePart()?.length === 32) {
      keys.set(addr, r.key);
    }
    return new Uint8Array(r.state);
  }, 2).finally(() => {
    if (inflightGets.get(addr) === p) inflightGets.delete(addr);
  });
  inflightGets.set(addr, p);
  return p;
}

/**
 * Check if the Freenet node WebSocket is responsive.
 */
export async function isFreenetAvailable(): Promise<boolean> {
  try {
    await withTimeout(api(), 3000);
    return true;
  } catch (_) {
    return false;
  }
}

// Export to globalThis for vanilla JS scripts in Orto
if (typeof globalThis !== "undefined") {
  (globalThis as unknown as Record<string, unknown>).FreenetChunks = {
    putChunk,
    getChunk,
    isFreenetAvailable,
    resetSocket,
    getWasmCode,
    api,
    encodeFEC,
    decodeFEC,
    regenerateShard,
  };
}
