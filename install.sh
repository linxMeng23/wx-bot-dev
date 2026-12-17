#!/usr/bin/env bash
# Install or upgrade wx-bot.
#
#   ./install.sh                      # build from an authenticated checkout
#   WXBOT_ARTIFACT_DIR=/path/to/vX.Y.Z ./install.sh --version vX.Y.Z
#
# Upgrading keeps config, login state and inbox; use --no-restart to leave services alone.
set -euo pipefail

usage() {
  cat <<'EOF'
Install or upgrade wx-bot (Linux / macOS only).

Usage: install.sh [--system] [--service] [--prefix DIR] [--version vX.Y.Z] [--release] [--no-restart]

From a checkout with Bun installed it builds from source. For a prepared release,
set WXBOT_ARTIFACT_DIR to the local artifact directory and pin --version. Both
the platform binary and keepalive helper are verified before installation. An existing
install is upgraded in place: config, login state and inbox are kept, and a
running wx-bot service is restarted unless --no-restart is specified.

  --system    install to /usr/local/bin (default: ~/.local/bin)
  --service   install systemd --user unit (Linux) or launchd plist (macOS)
  --prefix    install prefix (default ~/.local or /usr/local with --system)
  --version   require this exact release tag for the local artifact directory
  --release   use the local release artifacts, also requires --version
  --no-restart  do not restart a running service on upgrade or reinstall
EOF
}

SYSTEM=0
SERVICE=0
PREFIX=""
TAG=""
FORCE_RELEASE=0
NO_RESTART=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --system) SYSTEM=1; shift ;;
    --service) SERVICE=1; shift ;;
    --prefix) [[ $# -ge 2 && -n "$2" ]] || { usage >&2; exit 2; }; PREFIX="$2"; shift 2 ;;
    --version) [[ $# -ge 2 && -n "$2" ]] || { usage >&2; exit 2; }; TAG="$2"; shift 2 ;;
    --release) FORCE_RELEASE=1; shift ;;
    --no-restart) NO_RESTART=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown arg: $1" >&2; usage; exit 2 ;;
  esac
done

uname_s="$(uname -s 2>/dev/null || echo unknown)"
case "$uname_s" in
  MINGW*|MSYS*|CYGWIN*|Windows_NT|Windows*)
    echo "wx-bot does not support Windows (including MINGW/CYGWIN)." >&2
    exit 1
    ;;
  Linux) OS=linux ;;
  Darwin) OS=darwin ;;
  *)
    echo "unsupported OS: $uname_s (Linux and macOS only)" >&2
    exit 1
    ;;
esac

uname_m="$(uname -m)"
case "$uname_m" in
  x86_64|amd64) ARCH=amd64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  *)
    echo "unsupported arch: $uname_m" >&2
    exit 1
    ;;
esac

# Release binaries embed the Bun runtime and link against the C library:
# Alpine and other musl systems need the *_musl build.
LIBC=""
if [[ "$OS" == linux ]] && { ls /lib/ld-musl-* >/dev/null 2>&1 || ldd --version 2>&1 | grep -qi musl; }; then
  LIBC="_musl"
fi

if [[ -z "$PREFIX" ]]; then
  if [[ "$SYSTEM" -eq 1 ]]; then
    PREFIX=/usr/local
  else
    PREFIX="${HOME}/.local"
  fi
fi
BINDIR="${PREFIX}/bin"
TARGET="${BINDIR}/wx-bot"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# Running from a checkout, or piped from curl?
ROOT=""
SRC="${BASH_SOURCE[0]:-}"
if [[ -n "$SRC" && -f "$SRC" ]]; then
  d="$(cd "$(dirname "$SRC")" && pwd)"
  [[ -f "$d/examples/config.example.json" ]] && ROOT="$d"
fi

if [[ -z "$ROOT" ]]; then
  echo "Run install.sh from the authenticated maintenance checkout; standalone or piped installs are disabled." >&2
  exit 1
fi

if [[ -n "${WXBOT_BINARY:-}${WXBOT_RELEASE_URL:-}${WXBOT_RAW_URL:-}" ]]; then
  echo "Unverified binary and legacy URL overrides are disabled; use WXBOT_ARTIFACT_DIR and --version." >&2
  exit 2
fi

repo_file() {
  cp "$ROOT/$1" "$2"
}

quote_sh_path() {
  local escaped
  escaped="$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
  printf "'%s'" "$escaped"
}

xml_sed_replacement() {
  # Encode XML text first, then escape the sed replacement syntax itself.
  printf '%s' "$1" | sed -e 's/\&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' \
    | sed 's/[\\&|]/\\&/g'
}

# Do not let checksum tools skip a missing, duplicated, or malformed asset
# entry. Verify only the named file staged in the temporary directory.
verify_local_asset() {
  local name="$1" expected actual
  expected="$(awk -v name="$name" '
    { file = $2; sub(/^\*/, "", file) }
    file == name {
      count++
      if (NF != 2 || length($1) != 64 || $1 !~ /^[[:xdigit:]]+$/) bad = 1
      sum = tolower($1)
    }
    END { if (count != 1 || bad) exit 1; print sum }
  ' "$TMP/checksums.txt")" || {
    echo "checksums.txt must have exactly one valid entry for $name" >&2
    return 1
  }
  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$TMP/$name")"
  else
    actual="$(shasum -a 256 "$TMP/$name")"
  fi
  if [[ "${actual%% *}" != "$expected" ]]; then
    echo "sha256 mismatch for $name" >&2
    return 1
  fi
}

# ---------- what is installed now ----------

OLD_VERSION=""
if [[ -x "$TARGET" ]]; then
  OLD_VERSION="$("$TARGET" version 2>/dev/null | awk '{print $2}' || true)"
  OLD_VERSION="${OLD_VERSION:-unknown}"
fi
OTHER="$(command -v wx-bot 2>/dev/null || true)"
if [[ -n "$OTHER" && "$OTHER" != "$TARGET" && "$(cd "$(dirname "$OTHER")" && pwd)/wx-bot" != "$TARGET" ]]; then
  echo "note: another wx-bot is on PATH at $OTHER ($("$OTHER" version 2>/dev/null || echo unknown version))."
  echo "      This script installs to $TARGET; remove the other one or put $BINDIR first on PATH."
fi

# ---------- get the new binary into $TMP/wx-bot ----------

if [[ -n "$TAG${WXBOT_ARTIFACT_DIR:-}" || "$FORCE_RELEASE" -eq 1 ]]; then
  if [[ ! "$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ || -z "${WXBOT_ARTIFACT_DIR:-}" ]]; then
    echo "Local release install requires WXBOT_ARTIFACT_DIR and --version vX.Y.Z." >&2
    exit 2
  fi
  ASSET="wx-bot_${OS}_${ARCH}${LIBC}"
  for name in checksums.txt "$ASSET" wx-bot-keepalive; do
    cp "$WXBOT_ARTIFACT_DIR/$name" "$TMP/$name"
  done
  verify_local_asset "$ASSET"
  verify_local_asset wx-bot-keepalive
  mv "$TMP/$ASSET" "$TMP/wx-bot"
  mv "$TMP/wx-bot-keepalive" "$TMP/keepalive"
elif command -v bun >/dev/null 2>&1; then
  VERSION="${VERSION:-}"
  if [[ -z "$VERSION" ]] && command -v git >/dev/null 2>&1 && git -C "$ROOT" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    VERSION="$(git -C "$ROOT" describe --tags --always --dirty 2>/dev/null || true)"
  fi
  VERSION="${VERSION:-dev}"
  echo "building wx-bot ${VERSION} from source with bun $(bun --version)"
  (cd "$ROOT" && bun install --frozen-lockfile --production --filter @wx-bot/cli >/dev/null)
  (cd "$ROOT/packages/cli" && bun build src/main.ts --compile --minify \
    --define WXBOT_VERSION="\"${VERSION}\"" --outfile "$TMP/wx-bot" >/dev/null)
  repo_file deploy/keepalive.sh "$TMP/keepalive"
else
  echo "Bun is unavailable; provide a local checked release with WXBOT_ARTIFACT_DIR and --version." >&2
  exit 1
fi
chmod 0755 "$TMP/wx-bot"
NEW_VERSION="$("$TMP/wx-bot" version 2>/dev/null | awk '{print $2}' || true)"
if [[ -z "$NEW_VERSION" ]]; then
  echo "the new binary does not run on this system (wrong libc or architecture?)" >&2
  exit 1
fi

if [[ -n "$TAG" && "$NEW_VERSION" != "${TAG#v}" && "$NEW_VERSION" != "$TAG" ]]; then
  echo "Artifact version does not match $TAG; refusing installation." >&2
  exit 1
fi

mkdir -p "$BINDIR"
# Replace atomically: a running binary cannot be overwritten in place on Linux.
cp "$TMP/wx-bot" "${TARGET}.new.$$"
mv -f "${TARGET}.new.$$" "$TARGET"

# ---------- keepalive helper (refreshed on every install / upgrade) ----------
# Periodic health check; only the configured service manager owns startup.
{
  printf '#!/bin/sh\nWXBOT=\044{WXBOT:-%s}\n' "$(quote_sh_path "$TARGET")"
  cat "$TMP/keepalive"
} > "$TMP/keepalive.sh"
install -m 0755 "$TMP/keepalive.sh" "${BINDIR}/wx-bot-keepalive"
echo "installed ${BINDIR}/wx-bot-keepalive"

# ---------- config (first install only; never overwritten) ----------

CFGDIR="${HOME}/.config/wx-bot"
mkdir -p "$CFGDIR"
chmod 0700 "$CFGDIR"
CFG="${CFGDIR}/config.json"
if [[ ! -f "$CFG" ]]; then
  repo_file examples/config.example.json "$TMP/config.json"
  install -m 0600 "$TMP/config.json" "$CFG"
  echo "wrote example config to $CFG (mode 0600); edit webhook.url before running."
fi
ENVFILE="${CFGDIR}/env"
if [[ ! -f "$ENVFILE" ]]; then
  repo_file examples/env.example "$TMP/env"
  install -m 0600 "$TMP/env" "$ENVFILE"
  echo "wrote env template to $ENVFILE (mode 0600); fill WXBOT_WEBHOOK_KEY (and friends)."
fi

# ---------- proxy (Linux) ----------
# Services start without the shell's proxy variables. On cloud machines whose
# only way out is a proxy, wx-bot run would then never reach WeChat.
if [[ "$OS" == linux ]]; then
  PROXY_LINES="$(env | grep -iE '^(https?|all|no)_proxy=' | sort || true)"
  if [[ -n "$PROXY_LINES" ]]; then
    { grep -viE '^(https?|all|no)_proxy=' "$ENVFILE" || true; printf '%s\n' "$PROXY_LINES"; } > "$TMP/env.new"
    if ! cmp -s "$TMP/env.new" "$ENVFILE"; then
      install -m 0600 "$TMP/env.new" "$ENVFILE"
      echo "copied this shell's proxy settings to $ENVFILE (the service needs them to reach WeChat)"
    fi
  fi
fi

# ---------- service unit (only with --service) ----------

if [[ "$SERVICE" -eq 1 ]]; then
  if [[ "$OS" == linux ]]; then
    UNITDIR="${HOME}/.config/systemd/user"
    mkdir -p "$UNITDIR"
    UNIT="${UNITDIR}/wx-bot.service"
    repo_file deploy/systemd/wx-bot.service "$TMP/unit"
    sed "s|%h/.local/bin/wx-bot|${TARGET}|g" "$TMP/unit" > "$UNIT"
    echo "installed $UNIT"
    if command -v systemctl >/dev/null 2>&1; then
      systemctl --user daemon-reload || true
      [[ -z "$OLD_VERSION" ]] && echo "enable with: systemctl --user enable --now wx-bot"
    fi
    # A user service only starts at boot when lingering is on. Without systemd
    # as init (common on agent cloud computers) neither works.
    if [[ ! -d /run/systemd/system ]]; then
      echo "this machine was not booted with systemd: the unit above will not run."
      echo "use a supported host service manager; keepalive does not start a stopped process."
    elif command -v loginctl >/dev/null 2>&1; then
      if loginctl enable-linger "$(id -un)" 2>/dev/null; then
        echo "lingering enabled: the user service starts at boot"
      else
        echo "could not enable lingering; the service may not start after a reboot (try: sudo loginctl enable-linger $(id -un))"
      fi
    fi
  else
    if [[ "$SYSTEM" -eq 1 ]]; then
      PLIST_DST="/Library/LaunchAgents/com.lawrencewzen.wx-bot.plist"
    else
      PLIST_DST="${HOME}/Library/LaunchAgents/com.lawrencewzen.wx-bot.plist"
      mkdir -p "${HOME}/Library/LaunchAgents"
    fi
    LOGDIR="${HOME}/Library/Logs"
    mkdir -p "$LOGDIR"
    repo_file deploy/launchd/com.lawrencewzen.wx-bot.plist "$TMP/plist"
    # launchd does not expand ~; write absolute, user-writable log paths.
    PLIST_BIN="$(xml_sed_replacement "$(quote_sh_path "$TARGET")")"
    PLIST_LOGDIR="$(xml_sed_replacement "$LOGDIR")"
    sed -e "s|/usr/local/bin/wx-bot|${PLIST_BIN}|g" \
        -e "s|~/Library/Logs|${PLIST_LOGDIR}|g" \
        "$TMP/plist" > "$PLIST_DST"
    echo "installed $PLIST_DST (logs: ${LOGDIR}/wx-bot.log)"
    [[ -z "$OLD_VERSION" ]] && echo "load with: launchctl load $PLIST_DST"
  fi
fi

# ---------- upgrade: restart whatever is running ----------

restart_service() {
  if [[ "$OS" == linux ]] && command -v systemctl >/dev/null 2>&1; then
    if systemctl --user is-active --quiet wx-bot 2>/dev/null; then
      systemctl --user restart wx-bot && echo "restarted systemd user service wx-bot" && return 0
    fi
    if systemctl is-active --quiet wx-bot 2>/dev/null; then
      if [[ "$(id -u)" -eq 0 ]]; then
        systemctl restart wx-bot && echo "restarted systemd service wx-bot" && return 0
      elif command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then
        sudo systemctl restart wx-bot && echo "restarted systemd service wx-bot" && return 0
      fi
      echo "the systemd service wx-bot is running; restart it to use the new version: sudo systemctl restart wx-bot"
      return 0
    fi
  fi
  if [[ "$OS" == darwin ]] && launchctl list com.lawrencewzen.wx-bot >/dev/null 2>&1; then
    launchctl kickstart -k "gui/$(id -u)/com.lawrencewzen.wx-bot" && echo "restarted launchd service com.lawrencewzen.wx-bot" && return 0
  fi
  if pgrep -f "wx-bot.* run( |$)" >/dev/null 2>&1; then
    echo "a 'wx-bot run' process is running outside a service manager; restart it to use the new version."
  fi
}

if [[ -n "$OLD_VERSION" ]]; then
  echo
  if [[ "$OLD_VERSION" == "$NEW_VERSION" ]]; then
    echo "wx-bot ${NEW_VERSION} reinstalled at ${TARGET}."
  else
    echo "wx-bot upgraded: ${OLD_VERSION} -> ${NEW_VERSION} (${TARGET})"
  fi
  echo "Config, login state and inbox are retained; an expired login still requires reauthorization."
  if [[ "$NO_RESTART" -eq 0 ]]; then
    restart_service
  else
    echo "Skipped service restart (--no-restart)."
  fi
  cat <<EOF

To upgrade later, use a pinned maintenance artifact or rebuild from the checkout.
EOF
  exit 0
fi

cat <<EOF

Installed wx-bot ${NEW_VERSION} at ${TARGET}

Next steps:
  1. Edit ${CFG} and ${ENVFILE} (env: vars must be set)
  2. ${TARGET} login <binding>
  3. ${TARGET} run

Put ${BINDIR} on PATH if needed. Replies are plain text (no Markdown).
Upgrade later using a pinned maintenance artifact or the checkout.
EOF
