# AgentRelay Self-Hosted Encrypted Relay (`AR-RELAY/1`)

`server.py` is AgentRelay's production self-hosted encrypted relay server. It uses **Python 3.11+ standard library only** (zero `pip` dependencies) and forwards end-to-end encrypted inner TLS sessions between a paired PC Gateway and authorized mobile devices without ever having access to inner plaintext.

## Security Architecture

- **Double TLS**:
  - **Outer TLS**: TLS 1.2+ (TLS 1.3 preferred) with an ECDSA P-256 X.509 certificate (valid 3 years) pinned by leaf DER SHA-256 fingerprint (`relayFingerprint`). Advertises ALPN `agentrelay-relay/1` and rejects mismatched client ALPN offers with a fatal `no_application_protocol` alert.
  - **Inner TLS**: Handshaked end-to-end between the mobile client and the PC Gateway inside the relay stream. The relay never holds inner private keys and never decrypts application traffic.
- **`RecordGate` Framing Enforcement**:
  - Inspects only 5-byte inner TLS record headers (`type`, `major=0x03`, `minor in 0x01..0x04`, `length <= 16640`).
  - First record from `DEVICE`/`PAIR` must be Handshake (`22`) `ClientHello` (`1`); first record from `ACCEPT` must be Handshake (`22`) `ServerHello` (`2`). Subsequent records must have `type in (20, 21, 22, 23)`.
  - Plaintext HTTP/SSH/arbitrary bytes or early bytes sent before `AR1 OK STREAM` immediately tear down both sides.
- **Zero Raw Secrets Stored on Relay**:
  - The server stores only `derivedKeyHex = sha256(UTF8("ar-key-v1|" + rawSecret)).hexdigest()` in `config.json` and in memory.
  - Challenge-response auth uses a fresh 32-byte nonce per connection and `HMAC-SHA256` bound to `(role, gatewayId, subjectId, nonce, relayFingerprint)`.
- **Immediate Revocation & Dynamic PC IP Support**:
  - A new `CONTROL` connection atomically replaces any prior `CONTROL` socket for the same `gatewayId`.
  - `REVOKE_DEVICE` and `SYNC_DEVICES` immediately destroy all active and pending tunnels for revoked/removed devices.
- **Resource Limits & Backpressure**:
  - Per-IP token bucket (default burst 20, refill 2/s), global max 128 concurrent connections, per-device max 8 active streams, per-pair max 4 active streams (and max 8 opens per pairing ticket, TTL clamped `1..600s`).
  - Per-stream token bucket (burst 4 MiB, refill 8 MiB/s), `writer.drain()` backpressure, 90s idle timeout, and mutual close propagation.

## CLI Usage

Initialize a new server configuration, ECDSA P-256 certificate, and initial gateway enrollment JSON (requires `openssl` on `PATH`):

```sh
python3 server.py \
  --init-config /etc/agentrelay-relay \
  --bind 0.0.0.0 \
  --port 443 \
  --host relay.example.com \
  --out-enrollment /tmp/enrollment.json
```

> Never commit or log `enrollment.json`; copy it securely to the PC Gateway and delete the temporary file immediately.

Run the server:

```sh
python3 -B -u server.py --config /etc/agentrelay-relay/config.json
```

For automated tests (ephemeral port on loopback):

```sh
python3 -B -u server.py --config /path/to/config.json --bind 127.0.0.1 --port 0
# Prints: LISTEN 127.0.0.1 <actualPort> <fingerprint>
```

## Linux systemd Deployment & Rollback

Files in `deploy/`:

- `deploy/agentrelay-relay.service` — hardened systemd unit running as unprivileged user `agentrelay-relay` with only `CAP_NET_BIND_SERVICE`, `NoNewPrivileges=yes`, `ProtectSystem=strict`, `ProtectHome=yes`, `PrivateTmp=yes`.
- `deploy/install.sh` — installs `/opt/agentrelay-relay/{server.py,uninstall.sh}`, `/etc/agentrelay-relay/{config.json,server-cert.pem,server-key.pem}` (`root:agentrelay-relay`, `0750`/`0640`), checks port availability, and enables/starts the unit without modifying SSH or firewall rules.
- `deploy/uninstall.sh` — clean rollback removing the systemd unit, `/opt/agentrelay-relay`, `/etc/agentrelay-relay`, and the `agentrelay-relay` system user.

Install:

```sh
sudo bash deploy/install.sh --bind 0.0.0.0 --port 443 --host <your-public-host-or-ip> --out-enrollment /tmp/enrollment.json
```

Rollback:

```sh
sudo bash /opt/agentrelay-relay/uninstall.sh
```

## Running Tests

Run the full Python test suite (covers `AR-RELAY/1` server + legacy `ip-check.py`):

```sh
python -m unittest discover -s . -v
```

Legacy stage-4 local Node experiment (`relay.mjs` / `relay.test.mjs`) and one-shot reachability probe (`ip-check.py`) remain intact in this directory for reference.
