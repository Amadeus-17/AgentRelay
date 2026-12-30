#!/usr/bin/env bash
# Clean rollback/uninstall for the isolated AgentRelay AR-RELAY/1 systemd service.
# Does NOT touch sshd_config, UFW, NSG, or any other host service.
set -euo pipefail

SERVICE_NAME="agentrelay-relay"
SERVICE_USER="agentrelay-relay"
INSTALL_DIR="/opt/agentrelay-relay"
CONFIG_DIR="/etc/agentrelay-relay"
UNIT_DEST="/etc/systemd/system/${SERVICE_NAME}.service"
KEEP_CONFIG="0"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --keep-config)
      KEEP_CONFIG="1"
      shift
      ;;
    -h|--help)
      echo "Usage: sudo bash uninstall.sh [--keep-config]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

if [[ "$(id -u)" -ne 0 ]]; then
  echo "Error: uninstall.sh must be run as root (use sudo)." >&2
  exit 1
fi

if systemctl list-unit-files "${SERVICE_NAME}.service" >/dev/null 2>&1; then
  systemctl disable --now "${SERVICE_NAME}.service" 2>/dev/null || true
fi

rm -f "${UNIT_DEST}"
systemctl daemon-reload
systemctl reset-failed "${SERVICE_NAME}.service" 2>/dev/null || true

rm -rf "${INSTALL_DIR}"

if [[ "${KEEP_CONFIG}" != "1" ]]; then
  rm -rf "${CONFIG_DIR}"
fi

if id -u "${SERVICE_USER}" >/dev/null 2>&1; then
  userdel "${SERVICE_USER}" 2>/dev/null || true
fi
if getent group "${SERVICE_USER}" >/dev/null 2>&1; then
  groupdel "${SERVICE_USER}" 2>/dev/null || true
fi

echo "Removed ${SERVICE_NAME}.service cleanly."
