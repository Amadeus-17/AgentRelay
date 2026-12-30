#!/usr/bin/env bash
# Install and start the isolated AgentRelay AR-RELAY/1 systemd service.
# Does NOT touch sshd_config, UFW, NSG, or any other host service.
set -euo pipefail

SERVICE_NAME="agentrelay-relay"
SERVICE_USER="agentrelay-relay"
INSTALL_DIR="/opt/agentrelay-relay"
CONFIG_DIR="/etc/agentrelay-relay"
UNIT_DEST="/etc/systemd/system/${SERVICE_NAME}.service"

# Default listens on IPv4 wildcard; pass --bind :: to enable dual-stack IPv4+IPv6.
BIND="0.0.0.0"
PORT="443"
PUBLIC_HOST=""
OUT_ENROLLMENT=""
FORCE_REINIT="0"

usage() {
  cat <<'EOF'
Usage: sudo bash install.sh [options]
  --bind <ip>                Listen IP address (default: 0.0.0.0; use :: for dual-stack IPv4+IPv6)
  --port <port>              Listen TCP port (default: 443)
  --host <host>              Public hostname/IP to embed in enrollment JSON
  --out-enrollment <file>    Write initial enrollment JSON (0600, never printed)
  --force-reinit             Regenerate cert, key, and gateway credentials
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --bind)
      BIND="$2"
      shift 2
      ;;
    --port)
      PORT="$2"
      shift 2
      ;;
    --host)
      PUBLIC_HOST="$2"
      shift 2
      ;;
    --out-enrollment)
      OUT_ENROLLMENT="$2"
      shift 2
      ;;
    --force-reinit)
      FORCE_REINIT="1"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ "$(id -u)" -ne 0 ]]; then
  echo "Error: install.sh must be run as root (use sudo)." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ -f "${SCRIPT_DIR}/../server.py" ]]; then
  SERVER_SRC="${SCRIPT_DIR}/../server.py"
elif [[ -f "${SCRIPT_DIR}/server.py" ]]; then
  SERVER_SRC="${SCRIPT_DIR}/server.py"
else
  echo "Error: server.py not found next to install.sh or its parent directory." >&2
  exit 1
fi
UNIT_SRC="${SCRIPT_DIR}/agentrelay-relay.service"
UNINSTALL_SRC="${SCRIPT_DIR}/uninstall.sh"

for req_file in "${SERVER_SRC}" "${UNIT_SRC}" "${UNINSTALL_SRC}"; do
  if [[ ! -f "${req_file}" ]]; then
    echo "Error: required file missing: ${req_file}" >&2
    exit 1
  fi
done

if ! command -v python3 >/dev/null 2>&1; then
  echo "Error: python3 is required." >&2
  exit 1
fi
python3 -c 'import sys; assert sys.version_info >= (3, 11)' || {
  echo "Error: Python 3.11+ is required." >&2
  exit 1
}
if ! command -v openssl >/dev/null 2>&1; then
  echo "Error: openssl is required to generate the ECDSA P-256 certificate." >&2
  exit 1
fi

# Abort if target port is occupied by another service (ignore our own service if already running)
if ! systemctl is-active --quiet "${SERVICE_NAME}.service" 2>/dev/null; then
  if ss -tlnH "sport = :${PORT}" | grep -q .; then
    echo "Error: TCP port ${PORT} is already occupied by another process." >&2
    ss -tln "sport = :${PORT}" >&2
    exit 1
  fi
fi

# Create isolated unprivileged system user if absent
if ! id -u "${SERVICE_USER}" >/dev/null 2>&1; then
  useradd --system --no-create-home --shell /usr/sbin/nologin "${SERVICE_USER}"
fi

# Install server and rollback script into /opt/agentrelay-relay
install -d -m 0755 -o root -g root "${INSTALL_DIR}"
install -m 0755 -o root -g root "${SERVER_SRC}" "${INSTALL_DIR}/server.py"
install -m 0755 -o root -g root "${UNINSTALL_SRC}" "${INSTALL_DIR}/uninstall.sh"

# Prepare config directory (root:agentrelay-relay, 0750)
install -d -m 0750 -o root -g "${SERVICE_USER}" "${CONFIG_DIR}"

if [[ ! -f "${CONFIG_DIR}/config.json" || "${FORCE_REINIT}" == "1" ]]; then
  INIT_ARGS=(
    --init-config "${CONFIG_DIR}"
    --bind "${BIND}"
    --port "${PORT}"
  )
  if [[ -n "${PUBLIC_HOST}" ]]; then
    INIT_ARGS+=(--host "${PUBLIC_HOST}")
  fi
  if [[ -n "${OUT_ENROLLMENT}" ]]; then
    INIT_ARGS+=(--out-enrollment "${OUT_ENROLLMENT}")
  fi
  python3 -B "${INSTALL_DIR}/server.py" "${INIT_ARGS[@]}"
fi

chown root:"${SERVICE_USER}" "${CONFIG_DIR}"
chmod 0750 "${CONFIG_DIR}"
chown root:"${SERVICE_USER}" \
  "${CONFIG_DIR}/config.json" \
  "${CONFIG_DIR}/server-cert.pem" \
  "${CONFIG_DIR}/server-key.pem"
chmod 0640 \
  "${CONFIG_DIR}/config.json" \
  "${CONFIG_DIR}/server-cert.pem" \
  "${CONFIG_DIR}/server-key.pem"

# Install and start systemd unit
install -m 0644 -o root -g root "${UNIT_SRC}" "${UNIT_DEST}"
systemctl daemon-reload
systemctl enable "${SERVICE_NAME}.service"
systemctl restart "${SERVICE_NAME}.service"

# Confirm service came up cleanly
sleep 0.5
if ! systemctl is-active --quiet "${SERVICE_NAME}.service"; then
  echo "Error: ${SERVICE_NAME}.service failed to start." >&2
  systemctl status --no-pager "${SERVICE_NAME}.service" >&2 || true
  exit 1
fi

echo "Installed and started ${SERVICE_NAME}.service on ${BIND}:${PORT}."
