#!/bin/sh
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ZEDGE_DOGFOOD_FAST=1 exec node "$here/qwen35-dogfood.mjs"
