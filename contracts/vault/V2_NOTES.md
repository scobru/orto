# Orto Vault Contract — Deferred v2 Notes

Recompiling `contracts/vault/src/lib.rs` changes the WASM contract key (code hash) and re-keys live Freenet vault addresses. The following optimizations are intentionally deferred until a planned v2 contract migration:

1. **Compact `Summary` version tag (`lib.rs`)**:
   - Currently `type Summary = BTreeMap<String, (u64, String)>` stores the full 128-character hex Ed25519 signature via `version(r)` (`r.sig.clone()`), despite the `signature prefix` doc comment on `Summary`.
   - In v2, store a short fixed prefix or compact hash/digest (e.g. 8–16 bytes) instead of the full signature string to significantly reduce Freenet state-sync summary bandwidth on large vaults.
2. **Compact binary wire format**:
   - Currently `VaultState` / `DeltaBody` and `VaultRecord` serialize as JSON with hex-encoded signatures and keys (`serde_json`).
   - In v2, consider a compact binary encoding (e.g. `postcard` or CBOR with raw byte arrays for `sig` and `cert`) to reduce vault state and delta payload size.
3. **Migration**:
   - Deploy v2 under a separate contract key/flag and migrate records on read/sync or via dual-write before retiring v1.
