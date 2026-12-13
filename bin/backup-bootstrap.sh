#!/usr/bin/env bash
set -euo pipefail

print_usage() {
  echo "usage: $0 [--help | -h]"
  echo ""
  echo "Install the public PGDG key and PostgreSQL 18 client on a persistent"
  echo "Debian/Ubuntu runner. Takes no arguments: --help (or -h) prints this"
  echo "usage; any other argument is refused before any privilege, network,"
  echo "package or temp-dir work."
}

if [ "$#" -gt 1 ]; then
  echo "backup-bootstrap: refusing: takes no arguments (got $#)" >&2
  print_usage >&2
  exit 2
fi
if [ "$#" -eq 1 ] && [ -z "$1" ]; then
  echo "backup-bootstrap: refusing: takes no arguments (got an empty argument)" >&2
  print_usage >&2
  exit 2
fi
case "${1:-}" in
  "") ;;
  --help|-h) print_usage; exit 0 ;;
  *) echo "backup-bootstrap: refusing unknown argument '$1'" >&2; print_usage >&2; exit 2 ;;
esac

KEYRING="${PGDG_KEYRING:-/usr/share/keyrings/pgdg.gpg}"
SOURCE_LIST="${PGDG_SOURCE_LIST:-/etc/apt/sources.list.d/pgdg.list}"
CLIENT_BIN="${PGDG_CLIENT_BIN:-/usr/lib/postgresql/18/bin}"
T="$(mktemp -d)"
STAGED=""
cleanup() {
  if [ -n "$STAGED" ]; then sudo -n rm -f -- "$STAGED"; fi
  rm -rf -- "$T"
}
trap cleanup EXIT

install_atomic() {
  local input="$1" destination="$2"
  STAGED="$(sudo -n mktemp "${destination}.tmp.XXXXXX")"
  sudo -n install -m 0644 -- "$input" "$STAGED"
  sudo -n mv -fT -- "$STAGED" "$destination"
  STAGED=""
}

sudo -n env DEBIAN_FRONTEND=noninteractive apt-get update -y
sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y curl ca-certificates gnupg lsb-release
curl -fsSL --output "$T/pgdg.asc" https://www.postgresql.org/media/keys/ACCC4CF8.asc
PGDG_FINGERPRINT="B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8"
KEY_INFO="$(gpg --batch --yes --no-tty --homedir "$T" --with-colons --with-fingerprint --show-keys "$T/pgdg.asc")"
# Primary-key fingerprints: the fpr record (field 10) following each pub record.
PRIMARY_FINGERPRINTS="$(printf '%s\n' "$KEY_INFO" | awk -F: '$1 == "pub" { pub = 1; next } $1 == "fpr" && pub { print $10; pub = 0 }')"
if [ "$PRIMARY_FINGERPRINTS" != "$PGDG_FINGERPRINT" ]; then
  echo "backup-bootstrap: PGDG key fingerprint mismatch; refusing to install the downloaded key" >&2
  exit 1
fi
gpg --batch --yes --no-tty --homedir "$T" --dearmor --output "$T/pgdg.gpg" "$T/pgdg.asc"
[ -s "$T/pgdg.gpg" ]
install_atomic "$T/pgdg.gpg" "$KEYRING"
CODENAME="$(lsb_release -cs)"
printf 'deb [signed-by=%s] http://apt.postgresql.org/pub/repos/apt %s-pgdg main\n' \
  "$KEYRING" "$CODENAME" > "$T/pgdg.list"
install_atomic "$T/pgdg.list" "$SOURCE_LIST"
sudo -n env DEBIAN_FRONTEND=noninteractive apt-get update -y
sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y postgresql-client-18

VERSION="$("$CLIENT_BIN/pg_dump" --version)"
if [[ ! "$VERSION" =~ ^pg_dump\ \(PostgreSQL\)\ 18([.[:space:]]|$) ]]; then
  echo "backup-bootstrap: expected pg_dump major 18" >&2
  exit 1
fi
printf '%s\n' "$VERSION"
if [ -n "${GITHUB_PATH:-}" ]; then printf '%s\n' "$CLIENT_BIN" >> "$GITHUB_PATH"; fi
