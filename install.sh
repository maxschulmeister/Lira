#!/bin/sh
# Adapted from pingdotgg/t3code@2306a1f2 scripts/install.sh
# Installs the lira CLI from a GitHub Release archive. Needs only sh, tar, curl, and shasum or sha256sum; no Bun,
# Node or compiler.
#
#   curl -fsSL https://raw.githubusercontent.com/sairajchouhan/Lira/main/install.sh | sh
#
# Environment:
#   LIRA_VERSION           version to install, e.g. 0.2.0 (default: latest)
#   LIRA_INSTALL_DIR       where the `lira` command goes (default: ~/.local/bin)
#   LIRA_HOME              app home (default: ~/Library/Application Support/Lira on macOS,
#                                ${XDG_DATA_HOME:-~/.local/share}/lira on Linux)
#   LIRA_REPO              GitHub repository (default: sairajchouhan/Lira)
#   LIRA_RELEASE_BASE_URL  mirror with GitHub's latest/download and download/v<version> paths
#   GITHUB_TOKEN                 read release assets of a private repository through the GitHub API
#
# The archive is unpacked into <app home>/runtime/versions/<version>, and the command is a two-line launcher script
# that is swapped atomically, so `lira update` and a background service reuse the same layout.
set -eu

repo="${LIRA_REPO:-sairajchouhan/Lira}"
base_url="${LIRA_RELEASE_BASE_URL:-https://github.com/${repo}/releases}"
base_url="${base_url%/}"
requested="${LIRA_VERSION:-latest}"
requested="${requested#v}"
bin_dir="${LIRA_INSTALL_DIR:-$HOME/.local/bin}"

fail() {
  printf '\nlira install: %s\n' "$1" >&2
  exit 1
}
say() {
  printf '  %s\n' "$1" >&2
}

case "$(uname -s)" in
  Darwin) platform="darwin"; default_home="$HOME/Library/Application Support/Lira" ;;
  Linux) platform="linux"; default_home="${XDG_DATA_HOME:-$HOME/.local/share}/lira" ;;
  *) fail "unsupported operating system $(uname -s) (macOS and Linux are supported)" ;;
esac
case "$(uname -m)" in
  arm64 | aarch64) arch="arm64" ;;
  x86_64 | amd64) arch="x64" ;;
  *) fail "unsupported CPU architecture $(uname -m)" ;;
esac
app_home="${LIRA_HOME:-$default_home}"
case "$app_home" in /*) ;; *) app_home="$(pwd -P)/$app_home" ;; esac
# Trailing slashes would put `//` in the paths the ownership check compares.
while [ "${app_home%/}" != "$app_home" ] && [ "$app_home" != / ]; do app_home="${app_home%/}"; done
while [ "${bin_dir%/}" != "$bin_dir" ] && [ "$bin_dir" != / ]; do bin_dir="${bin_dir%/}"; done
case "$bin_dir" in /*) ;; *) bin_dir="$(pwd -P)/$bin_dir" ;; esac

command -v curl >/dev/null 2>&1 || fail "curl is required"
command -v tar >/dev/null 2>&1 || fail "tar is required"
if command -v sha256sum >/dev/null 2>&1; then
  checksum() { sha256sum < "$1" | cut -d' ' -f1; }
elif command -v shasum >/dev/null 2>&1; then
  checksum() { shasum -a 256 < "$1" | cut -d' ' -f1; }
else
  fail "sha256sum or shasum is required"
fi

asset="lira-${platform}-${arch}.tar.gz"
versions_dir="${app_home}/runtime/versions"
if [ "$requested" = latest ]; then
  download_base="${base_url}/latest/download"
  api_release="https://api.github.com/repos/${repo}/releases/latest"
else
  download_base="${base_url}/download/v${requested}"
  api_release="https://api.github.com/repos/${repo}/releases/tags/v${requested}"
fi

# fetch <file> <dest>: exit 44 when the release has no such file.
if [ -n "${GITHUB_TOKEN:-}" ]; then
  release_json=""
  fetch() {
    if [ -z "$release_json" ]; then
      release_json="$(mktemp)"
      curl -fsSL -H "Authorization: Bearer ${GITHUB_TOKEN}" -H "Accept: application/vnd.github+json" \
        -o "$release_json" "$api_release" || fail "could not read release metadata from ${api_release}"
    fi
    url="$(awk -v name="\"$1\"" '
      /"url": "https:\/\/api\.github\.com\/repos\/.*\/releases\/assets\// { last=$2 }
      $1 == "\"name\":" && $2 ~ name { gsub(/[",]/, "", last); print last; exit }
    ' "$release_json")"
    [ -n "$url" ] || return 44
    curl -fsSL -H "Authorization: Bearer ${GITHUB_TOKEN}" -H "Accept: application/octet-stream" -o "$2" "$url"
  }
else
  fetch() {
    status="$(curl -sSL --retry 3 --retry-delay 1 -w '%{http_code}' -o "$2" "${download_base}/$1")" || return 1
    case "$status" in
      2??) return 0 ;;
      404) return 44 ;;
      *) printf 'GET %s returned HTTP %s\n' "${download_base}/$1" "$status" >&2; return 1 ;;
    esac
  }
fi

mkdir -p "$versions_dir"
staging="$(mktemp -d "${versions_dir}/.staging-XXXXXX")"
trap 'rm -rf "$staging"; [ -z "${release_json:-}" ] || rm -f "$release_json"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

say "Installing lira ${requested} (${platform}/${arch})..."
sums=""
for name in SHA256SUMS checksums.txt; do
  result=0; fetch "$name" "${staging}/${name}" || result=$?
  if [ "$result" -eq 0 ]; then sums="${staging}/${name}"; break; fi
  rm -f "${staging}/${name}"
  [ "$result" -eq 44 ] || fail "could not download the release checksums"
done
[ -n "$sums" ] || fail "the release has no SHA256SUMS"
expected="$(awk -v target="$asset" '$2 == target || $2 == ("*" target) { print $1; exit }' "$sums")"
[ -n "$expected" ] || fail "the release has no archive for ${platform}-${arch}"
fetch "$asset" "${staging}/${asset}" || fail "could not download ${asset}"

say "Verifying the download..."
actual="$(checksum "${staging}/${asset}")"
[ "$actual" = "$expected" ] || fail "checksum mismatch for ${asset}"
tar -xzf "${staging}/${asset}" -C "$staging" || fail "could not unpack ${asset}"
rm -f "${staging}/${asset}" "$sums"
[ -f "${staging}/lira" ] || fail "${asset} has no lira executable"
chmod 755 "${staging}/lira"
version_line="$("${staging}/lira" --version)" || fail "the downloaded executable does not run"
version="${version_line#lira v}"
case "$version" in "" | */* | .* | *" "*) fail "the downloaded executable reports an unexpected version: ${version_line}" ;; esac
[ "$requested" = latest ] || [ "$version" = "$requested" ] || fail "the v${requested} release contains lira v${version}"
mkdir -p "$bin_dir"
LIRA_INSTALL_SOURCE="${staging}/lira" LIRA_INSTALL_CLI="${bin_dir}/lira" \
  "${staging}/lira" --install-entry || fail "could not complete Lira installation"
say "Installed Lira ${version}. Open http://127.0.0.1:4747 or run lira."
