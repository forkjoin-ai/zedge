# Gnosis Language

Parent: [Zedge Languages](../README.md)

Children:
- [Queries](./queries/README.md)

The Gnosis language registration binds `.gg` and `.ggl` files to the shared Gnosis grammar and `gnosis-lsp`.

Gnarly reuses the same grammar through its own Zed language registration so GG topology syntax and Gnarly editor behavior can share one parser without sharing one file association.

<!-- readme:internal: an internal directory of zedge; it has no installable or deployable entry of its own -->

## Limitations

- **An internal part of `zedge`.** It ships no surface of its own; the project's page owns the contract.
- **Nothing here is reachable from outside** — no host, command, or published import is served from this directory.
- **It moves with its parent**, and the parent's limits apply.

## License

MPL-2.0 — see [`LICENSE`](../../../LICENSE).

Last verified: 2026-12-09 · page reviewed; no live host claimed by this page.
