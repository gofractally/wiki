#!/usr/bin/env bash
# Run the same Rust policy, storage, query and codec modules without a node.
# The local SDK source supplies psio's PSSZ derive macros and real row codec.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
checkout=${1:-${PSIBASE_ROOT:-}}
if [[ ! -f "$checkout/external/psio/rust/psio/Cargo.toml" ]]; then
  echo "Usage: bash tests/native-core/run.sh /path/to/psibase (with external/psio)" >&2
  exit 2
fi
sandbox=$(mktemp -d "${TMPDIR:-/tmp}/wiki-native.XXXXXXXX")
trap 'rm -rf -- "$sandbox"' EXIT
mkdir -p "$sandbox/suite/src"
cp "$root"/rust/wiki/src/*.rs "$sandbox/suite/src/"
cat > "$sandbox/suite/src/lib.rs" <<'RS'
#![cfg(test)]
mod codec;
mod index;
mod model;
mod store;
mod read;
mod write;
mod tests;
RS
ln -s "$(cd "$checkout/external/psio/rust" && pwd)" "$sandbox/sdk"
mkdir -p "$sandbox/cmd"
cp -R "$root"/rust/wiki-command/src "$sandbox/cmd/"
cat > "$sandbox/cmd/Cargo.toml" <<'TOML'
[package]
name = "wiki-command"
version = "0.1.0"
edition = "2021"
[dependencies]
psio = {path="../sdk/psio"}
TOML
cat > "$sandbox/suite/Cargo.toml" <<'TOML'
[workspace]
[package]
name = "wiki-native-core"
version = "0.1.0"
edition = "2021"
publish = false
[dependencies]
wiki-command = {path="../cmd"}
sha2 = "0.10"
base64 = "0.22"
flate2 = "1"
serde = {version="1",features=["derive"]}
serde_json = "1"
psio = {path="../sdk/psio"}
TOML
# Keep the prepared client plans tied to the server's exact PQL schema.
# An explicit export path is relative to the invoking directory.
export WIKI_SCHEMA_CHECK="$root/tools/schema.bin"
if [[ -n ${WIKI_SCHEMA_OUT:-} && $WIKI_SCHEMA_OUT != /* ]]; then
  export WIKI_SCHEMA_OUT="$PWD/$WIKI_SCHEMA_OUT"
fi
cd "$sandbox/suite"
if [[ "${2-}" == "--benchmark" ]]; then
  cp "$root/tests/benchmark/main.rs" src/main.rs
  cp "$root/site/icon-512.png" src/fixture.png
  cargo run --quiet --offline --release --bin wiki-native-core
  exit 0
fi
cargo test --offline --lib
