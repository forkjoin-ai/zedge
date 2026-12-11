# Zedge Grammars

Parent: [Zedge](../README.md)

Children:
- [Gnosis grammar repository](https://github.com/forkjoin-ai/tree-sitter-gnosis)

The Gnosis tree-sitter grammar (`.gg`, `.ggl`, `.gnarly`) is maintained in its
own repository, [forkjoin-ai/tree-sitter-gnosis](https://github.com/forkjoin-ai/tree-sitter-gnosis),
and is pinned by commit in [`extension.toml`](../extension.toml):

```toml
[grammars.gnosis]
repository = "https://github.com/forkjoin-ai/tree-sitter-gnosis"
rev = "<pinned commit>"
```

This directory is a build-output location, not a source directory. When the
extension is installed as a Zed dev extension, Zed's extension builder clones
the declared grammar repository into `grammars/gnosis/`, compiles
`src/parser.c` to `grammars/gnosis.wasm`, and loads that wasm by export
symbol `tree_sitter_gnosis`. Both the checkout and the wasm are gitignored.

A grammar must be a git clone of the repository declared in `extension.toml`;
Zed runs `git --git-dir grammars/gnosis/.git remote get-url origin` and refuses
to reuse a directory whose origin does not match. The grammar therefore cannot
be declared from this extension repository itself, and it must not be vendored
here as plain tracked files.

<!-- readme:internal: an internal directory of zedge; it has no installable or deployable entry of its own -->

## Limitations

- **An internal part of `zedge`.** It ships no surface of its own; the project's page owns the contract.
- **Nothing here is reachable from outside** — no host, command, or published import is served from this directory.
- **It moves with its parent**, and the parent's limits apply.

## License

MPL-2.0 — see [`LICENSE`](../../LICENSE).

Last verified: 2026-12-09 · page reviewed; no live host claimed by this page.
