#!/bin/sh
# Sets up a macOS (or Linux) test machine for release QA, once. Run as the normal user who runs
# QA, never as root. Nothing is installed on the machine: no installer or package manager runs,
# nothing is added to PATH or a shell profile, so the product under test sees the machine as it
# was (for example, with no Git of its own). Everything goes into one folder, QA_HOME (default
# ~/jouzu-qa):
#   tools/node, tools/gh   portable copies, checked against their published checksums
#   browsers/              Playwright's Chromium
#   repo/                  this repository (downloaded as an archive, not cloned)
#   credentials.env        a template, readable only by this account
# Run it again at any time: it updates the repository and anything missing, then checks the
# machine. Usage:
#   sh setup.sh <role> [ref]          role: macos-clean or linux-clean; ref: default main
# On Linux the installed-app cases also need xvfb, dbus and WebKitWebDriver from the
# distribution; this script does not install them (see README "Machine roles").
set -eu
role=${1:?usage: sh setup.sh <role> [ref]}
ref=${2:-main}
QA_HOME=${QA_HOME:-$HOME/jouzu-qa}
repo=shisa-ai/jouzu-desktop-qa
tools=$QA_HOME/tools
tmp=$QA_HOME/download
mkdir -p "$tools" "$QA_HOME/browsers" "$tmp"
get() { curl -fsSL -H 'User-Agent: jouzu-qa-setup' "$1" -o "$2"; }
json() { curl -fsSL -H 'User-Agent: jouzu-qa-setup' "$1"; }
sha() { if command -v shasum >/dev/null; then shasum -a 256 "$1"; else sha256sum "$1"; fi | cut -d' ' -f1; }
check_hash() { [ -n "$2" ] && [ "$(sha "$1")" = "$2" ] || { echo "checksum of $(basename "$1") does not match the published one" >&2; exit 1; }; }
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) nodeos=darwin-arm64; ghos=macOS_arm64; ghext=zip ;;
  Darwin-x86_64) nodeos=darwin-x64; ghos=macOS_amd64; ghext=zip ;;
  Linux-x86_64) nodeos=linux-x64; ghos=linux_amd64; ghext=tar.gz ;;
  *) echo "unsupported machine: $(uname -s) $(uname -m)" >&2; exit 1 ;;
esac

# Node.js: the newest 22.x, checked against SHASUMS256.txt. node is not put on PATH.
if [ ! -x "$tools/node/bin/node" ]; then
  v=$(json https://nodejs.org/dist/index.json | tr '{' '\n' | grep -o '"version":"v22\.[0-9.]*"' | head -1 | cut -d'"' -f4)
  name=node-$v-$nodeos.tar.gz
  get "https://nodejs.org/dist/$v/$name" "$tmp/$name"
  check_hash "$tmp/$name" "$(json "https://nodejs.org/dist/$v/SHASUMS256.txt" | grep " $name\$" | cut -d' ' -f1)"
  tar -xzf "$tmp/$name" -C "$tmp" && rm -rf "$tools/node" && mv "$tmp/node-$v-$nodeos" "$tools/node"
fi
node=$tools/node/bin/node
npm="$node $tools/node/lib/node_modules/npm/bin/npm-cli.js"

# GitHub CLI: the newest release, checked against its checksums file.
if [ ! -x "$tools/gh/bin/gh" ]; then
  release=$(json https://api.github.com/repos/cli/cli/releases/latest)
  url=$(printf '%s' "$release" | grep -o "\"browser_download_url\": *\"[^\"]*_${ghos}\.${ghext}\"" | head -1 | cut -d'"' -f4)
  sums=$(printf '%s' "$release" | grep -o '"browser_download_url": *"[^"]*_checksums\.txt"' | head -1 | cut -d'"' -f4)
  name=$(basename "$url")
  get "$url" "$tmp/$name"
  check_hash "$tmp/$name" "$(json "$sums" | grep "  $name\$" | cut -d' ' -f1)"
  rm -rf "$tmp/gh" && mkdir -p "$tmp/gh"
  if [ "$ghext" = zip ]; then (cd "$tmp/gh" && unzip -q "../$name"); else tar -xzf "$tmp/$name" -C "$tmp/gh"; fi
  rm -rf "$tools/gh" && mv "$tmp/gh/$(ls "$tmp/gh" | head -1)" "$tools/gh"
fi

# This repository at <ref>, as an archive (no Git needed or installed). The commit is kept in .qa-commit.
commit=$(json "https://api.github.com/repos/$repo/commits/$ref" | grep -o '"sha": *"[0-9a-f]\{40\}"' | head -1 | cut -d'"' -f4)
if [ "$(cat "$QA_HOME/repo/.qa-commit" 2>/dev/null)" != "$commit" ]; then
  get "https://codeload.github.com/$repo/tar.gz/$commit" "$tmp/repo.tar.gz"
  rm -rf "$tmp/repo" && mkdir -p "$tmp/repo" && tar -xzf "$tmp/repo.tar.gz" -C "$tmp/repo"
  rm -rf "$QA_HOME/repo" && mv "$tmp/repo/$(ls "$tmp/repo" | head -1)" "$QA_HOME/repo"
  echo "$commit" > "$QA_HOME/repo/.qa-commit"
fi

# npm packages and Playwright's Chromium, with the portable Node.
export PLAYWRIGHT_BROWSERS_PATH="$QA_HOME/browsers"
(cd "$QA_HOME/repo" && PATH="$tools/node/bin:$PATH" $npm install --no-audit --no-fund && "$node" node_modules/@playwright/test/cli.js install chromium)

# Credentials: a template only this account can read. Fill in the values by hand.
if [ ! -f "$QA_HOME/credentials.env" ]; then
  umask 077
  cat > "$QA_HOME/credentials.env" <<'T'
# Release QA credentials for this account. Never copy this file into a repository.
# GH_TOKEN: reads the product releases (only if gh is not signed in under QA_HOME/gh-config).
GH_TOKEN=
QA_BOT_TOKEN=
JOUZU_QA_SHISA_KEY=
JOUZU_QA_SHISA_FREE_KEY=
JOUZU_QA_CHATGPT_AUTH=
T
fi
rm -rf "$tmp"

QA_HOME=$QA_HOME "$node" "$QA_HOME/repo/tools/machine/qa.mjs" check --role "$role" || true
echo
echo "Next: node is at $node (not on PATH). A round is one command:"
echo "  \"$node\" \"$QA_HOME/repo/tools/machine/qa.mjs\" run --role $role --version <version>"
