# GroveStore

Content-addressed media storage for any app: store and read media by its SHA-256 hash, with no runtime dependency.

The package `@clockgrove/grovestore` ships one store API with built-in `file` (local folder) and `https` adapters, typed errors (`StoreError`), credential sources and a conformance suite (`runStoreSuite`, `withStoreFaults`).

See [docs/blob-store.md](docs/blob-store.md) for the API.

## License

MIT. See [LICENSE](LICENSE).
