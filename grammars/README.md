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
