#!/bin/zsh
# Tests for pairing the iPhone with the Mac, built and run on the Mac; no iPhone needed.
#   ./test.sh   1. the phone's rules: which addresses it pairs with and opens, what may
#                  use its bridge, which address wins (Sources/Address.swift, Pairing.swift)
#               2. the Mac's reading of Tailscale (Tailnet, cut out of app/remote.swift)
#                  with a fake CLI, and that the phone pairs with the codes it makes
# Builds go to .build/tests, or to $CT_TEST_BUILD.
set -eu
cd "${0:A:h}"
OUT=${CT_TEST_BUILD:-$PWD/.build/tests}
mkdir -p "$OUT"

swiftc -o "$OUT/pairing" Sources/Address.swift Sources/Pairing.swift Tests/PairingTests.swift
"$OUT/pairing"

{ echo "import Foundation"; sed -n '/^struct Tailnet: Equatable {/,/^}/p' ../app/remote.swift; } > "$OUT/tailnet.swift"
grep -q 'static func parse' "$OUT/tailnet.swift" || { echo "Tailnet not found in app/remote.swift"; exit 1; }
swiftc -o "$OUT/tailnet" "$OUT/tailnet.swift" Sources/Address.swift Sources/Pairing.swift Tests/TailnetTests.swift
CLAUDE_TASKS_TAILSCALE="$PWD/Tests/fake-tailscale" "$OUT/tailnet"
