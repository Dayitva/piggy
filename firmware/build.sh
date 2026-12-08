#!/bin/sh
# Builds the piggy bank firmware for the Baochip Dabao board.
# The app source lives in firmware/piggybank; Xous apps must be built inside the xous-core
# tree, so this copies it to xous-core/apps-dabao/piggybank and runs the Xous build tool.
# Output: firmware/out/{loader,xous,apps}.uf2
# First run clones xous-core at the commit in XOUS_COMMIT and installs the Xous Rust target.
set -e
cd "$(dirname "$0")"
XOUS=xous-core
PIN=$(cat XOUS_COMMIT)
if [ ! -d "$XOUS" ]; then
  # A full clone with tags: the Xous build stamps images with `git describe`.
  echo "cloning xous-core at $PIN (about 450 MB)..."
  git clone https://github.com/betrusted-io/xous-core "$XOUS"
  git -C "$XOUS" checkout -q "$PIN"
  echo "installing the Xous Rust target into your current Rust toolchain..."
  (cd "$XOUS" && cargo xtask install-toolkit)
fi
[ "$(git -C "$XOUS" rev-parse HEAD)" = "$PIN" ] || echo "note: xous-core is not at the pinned commit $PIN; the build may differ"
rm -rf "$XOUS/apps-dabao/piggybank"
cp -R piggybank "$XOUS/apps-dabao/piggybank"
grep -q '"apps-dabao/piggybank"' "$XOUS/Cargo.toml" || \
  sed -i.bak 's|  "apps-dabao/helloworld",|  "apps-dabao/helloworld",\n  "apps-dabao/piggybank",|' "$XOUS/Cargo.toml"
(cd "$XOUS" && cargo xtask dabao piggybank "$@")
mkdir -p out
cp "$XOUS"/target/riscv32imac-unknown-xous-elf/release/loader.uf2 \
   "$XOUS"/target/riscv32imac-unknown-xous-elf/release/xous.uf2 \
   "$XOUS"/target/riscv32imac-unknown-xous-elf/release/apps.uf2 out/
ls -la out
