#!/usr/bin/env python3
"""AgentRelay AR-RELAY/1 Self-Hosted Encrypted Relay Server.

Python 3.11+ standard library only. Zero third-party dependencies.
Never logs secrets or inner tunnel payload bytes.
"""
from __future__ import annotations

import argparse
import asyncio
import dataclasses
import hashlib
import hmac
import ipaddress
import json
import os
import pathlib
import re
import secrets
import signal
import socket
import ssl
import subprocess
import sys
import tempfile
import time
from typing import Any, Callable

ALPN_PROTOCOL = "agentrelay-relay/1"
ALPN_PROTOCOL_BYTES = ALPN_PROTOCOL.encode("ascii")

HEX32_RE = re.compile(r"^[0-9a-f]{32}$")
HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
RAW_SECRET_RE = re.compile(r"^[A-Za-z0-9_-]{32,64}$")
PING_TS_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")

HANDSHAKE_TIMEOUT_S = 5.0
HANDSHAKE_MAX_LINE = 256
CONTROL_MAX_LINE = 4096
CONTROL_IDLE_TIMEOUT_S = 90.0
RENDEZVOUS_TIMEOUT_S = 10.0
STREAM_IDLE_TIMEOUT_S = 90.0
POOL_IDLE_TIMEOUT_S = 55.0

DEFAULT_IP_BURST = 20.0
DEFAULT_IP_REFILL_PER_S = 2.0
DEFAULT_MAX_GLOBAL_CONNS = 128
DEFAULT_MAX_DEVICE_STREAMS = 8
DEFAULT_MAX_PAIR_STREAMS = 4
DEFAULT_MAX_POOL_STREAMS = 4
DEFAULT_PAIR_MAX_OPENS = 8
DEFAULT_MAX_SYNC_DEVICES = 1024
DEFAULT_MAX_PAIR_TICKETS = 64
DEFAULT_STREAM_BURST_BYTES = 4 * 1024 * 1024
DEFAULT_STREAM_RATE_BYTES_PER_S = 8 * 1024 * 1024

MAX_INNER_TLS_RECORD = 16640
VALID_TLS_MINORS = (1, 2, 3, 4)
VALID_TLS_RECORD_TYPES = (20, 21, 22, 23)

# RFC 7301 fatal alert: level=2 (fatal), description=120 (no_application_protocol)
TLS_ALERT_NO_APPLICATION_PROTOCOL = b"\x15\x03\x03\x00\x02\x02\x78"

OPENSSL_SELF_SIGNED_CNF = """[req]
distinguished_name = dn
x509_extensions = v3_ext
prompt = no

[dn]
CN = agentrelay-relay

[v3_ext]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature
extendedKeyUsage = serverAuth
subjectAltName = DNS:agentrelay-relay
"""


def derive_key_hex(raw_secret: str) -> str:
    """Derive 64-char lowercase hex key from a raw base64url secret."""
    if not RAW_SECRET_RE.fullmatch(raw_secret):
        raise ValueError("Invalid raw secret format")
    return hashlib.sha256(f"ar-key-v1|{raw_secret}".encode("utf-8")).hexdigest()


def compute_mac_hex(
    derived_key_hex: str,
    role: str,
    gateway_id: str,
    subject_id: str,
    nonce_hex: str,
    relay_fingerprint: str,
) -> str:
    """Compute AR-RELAY/1 HMAC-SHA256 hex digest."""
    key_bytes = bytes.fromhex(derived_key_hex)
    msg = f"AR1|{role}|{gateway_id}|{subject_id}|{nonce_hex}|{relay_fingerprint}".encode(
        "utf-8"
    )
    return hmac.new(key_bytes, msg, hashlib.sha256).hexdigest()


def cert_pem_fingerprint(cert_pem: str) -> str:
    """Compute lowercase 64-hex SHA-256 leaf DER fingerprint from PEM certificate."""
    der = ssl.PEM_cert_to_DER_cert(cert_pem)
    return hashlib.sha256(der).hexdigest()


def parse_client_hello_alpn(data: bytes) -> tuple[str, list[bytes]]:
    """Inspect a raw TLS record prefix for ClientHello ALPN extension (0x0010).

    Returns:
      ("need_more", [])       -> valid TLS handshake header, waiting for complete record
      ("not_tls", [])         -> not a TLS handshake ClientHello record
      ("no_alpn", [])         -> ClientHello parsed without ALPN extension
      ("alpn", [proto, ...])  -> ClientHello offered these ALPN protocol byte strings
    """
    if len(data) < 5:
        return ("need_more", [])
    rec_type = data[0]
    major = data[1]
    minor = data[2]
    rec_len = int.from_bytes(data[3:5], "big")
    if rec_type != 22 or major != 0x03 or minor > 0x04 or rec_len < 4 or rec_len > 16384:
        return ("not_tls", [])
    total_rec = 5 + rec_len
    if len(data) < total_rec:
        return ("need_more", [])

    # Handshake header inside TLS record
    if data[5] != 1:  # ClientHello = 1
        return ("not_tls", [])
    hs_len = int.from_bytes(data[6:9], "big")
    end = min(total_rec, 9 + hs_len)
    pos = 9

    # legacy_version (2) + random (32)
    if pos + 34 > end:
        return ("no_alpn", [])
    pos += 34

    # legacy_session_id (1 + len)
    if pos + 1 > end:
        return ("no_alpn", [])
    sid_len = data[pos]
    pos += 1 + sid_len
    if pos + 2 > end:
        return ("no_alpn", [])

    # cipher_suites (2 + len)
    cs_len = int.from_bytes(data[pos : pos + 2], "big")
    pos += 2 + cs_len
    if pos + 1 > end:
        return ("no_alpn", [])

    # legacy_compression_methods (1 + len)
    cm_len = data[pos]
    pos += 1 + cm_len
    if pos == end:
        return ("no_alpn", [])
    if pos + 2 > end:
        return ("no_alpn", [])

    ext_total_len = int.from_bytes(data[pos : pos + 2], "big")
    pos += 2
    ext_end = min(end, pos + ext_total_len)

    while pos + 4 <= ext_end:
        ext_type = int.from_bytes(data[pos : pos + 2], "big")
        ext_len = int.from_bytes(data[pos + 2 : pos + 4], "big")
        pos += 4
        if pos + ext_len > ext_end:
            break
        if ext_type == 0x0010:  # ALPN extension (RFC 7301)
            alpn_end = pos + ext_len
            if pos + 2 > alpn_end:
                return ("alpn", [])
            list_len = int.from_bytes(data[pos : pos + 2], "big")
            p = pos + 2
            list_end = min(alpn_end, p + list_len)
            protos: list[bytes] = []
            while p < list_end:
                plen = data[p]
                p += 1
                if plen == 0 or p + plen > list_end:
                    break
                protos.append(data[p : p + plen])
                p += plen
            return ("alpn", protos)
        pos += ext_len

    return ("no_alpn", [])


class TokenBucket:
    """Monotonic token bucket for connection rate limiting and stream shaping."""

    __slots__ = ("capacity", "refill_rate", "tokens", "updated_at")

    def __init__(self, capacity: float, refill_rate: float) -> None:
        self.capacity = float(capacity)
        self.refill_rate = float(refill_rate)
        self.tokens = float(capacity)
        self.updated_at = time.monotonic()

    def _refill(self, now: float) -> None:
        elapsed = now - self.updated_at
        if elapsed > 0:
            self.tokens = min(self.capacity, self.tokens + elapsed * self.refill_rate)
            self.updated_at = now

    def try_consume(self, amount: float = 1.0) -> bool:
        now = time.monotonic()
        self._refill(now)
        if self.tokens >= amount:
            self.tokens -= amount
            return True
        return False

    def wait_time_for(self, amount: float) -> float:
        """Consume tokens and return seconds caller must sleep (0.0 if available)."""
        now = time.monotonic()
        self._refill(now)
        self.tokens -= amount
        if self.tokens >= 0.0:
            return 0.0
        if self.refill_rate <= 0:
            self.tokens = 0.0
            return 0.0
        wait_s = -self.tokens / self.refill_rate
        self.tokens = 0.0
        self.updated_at = now + wait_s
        return wait_s


class PerIpLimiter:
    """Bounded per-IP token bucket table."""

    def __init__(
        self,
        burst: float = DEFAULT_IP_BURST,
        refill_per_s: float = DEFAULT_IP_REFILL_PER_S,
        max_entries: int = 4096,
    ) -> None:
        self.burst = float(burst)
        self.refill_per_s = float(refill_per_s)
        self.max_entries = max_entries
        self._buckets: dict[str, TokenBucket] = {}

    def _prune_if_needed(self) -> None:
        if len(self._buckets) < self.max_entries:
            return
        now = time.monotonic()
        stale = [
            ip
            for ip, bucket in self._buckets.items()
            if (now - bucket.updated_at) * bucket.refill_rate + bucket.tokens
            >= bucket.capacity
        ]
        for ip in stale:
            self._buckets.pop(ip, None)
        if len(self._buckets) >= self.max_entries:
            # Evict oldest entries if still full under heavy distributed scan
            oldest = sorted(
                self._buckets.items(), key=lambda kv: kv[1].updated_at
            )[: self.max_entries // 4]
            for ip, _ in oldest:
                self._buckets.pop(ip, None)

    def allow(self, ip: str, cost: float = 1.0) -> bool:
        bucket = self._buckets.get(ip)
        if bucket is None:
            self._prune_if_needed()
            bucket = TokenBucket(self.burst, self.refill_per_s)
            self._buckets[ip] = bucket
        return bucket.try_consume(cost)


@dataclasses.dataclass
class RelayLimits:
    handshake_timeout_s: float = HANDSHAKE_TIMEOUT_S
    control_idle_timeout_s: float = CONTROL_IDLE_TIMEOUT_S
    rendezvous_timeout_s: float = RENDEZVOUS_TIMEOUT_S
    stream_idle_timeout_s: float = STREAM_IDLE_TIMEOUT_S
    ip_burst: float = DEFAULT_IP_BURST
    ip_refill_per_s: float = DEFAULT_IP_REFILL_PER_S
    max_global_conns: int = DEFAULT_MAX_GLOBAL_CONNS
    max_device_streams: int = DEFAULT_MAX_DEVICE_STREAMS
    max_pair_streams: int = DEFAULT_MAX_PAIR_STREAMS
    max_pool_streams: int = DEFAULT_MAX_POOL_STREAMS
    pool_idle_timeout_s: float = POOL_IDLE_TIMEOUT_S
    pair_max_opens: int = DEFAULT_PAIR_MAX_OPENS
    stream_burst_bytes: int = DEFAULT_STREAM_BURST_BYTES
    stream_rate_bytes_per_s: int = DEFAULT_STREAM_RATE_BYTES_PER_S

    @classmethod
    def from_dict(cls, raw: dict[str, Any] | None) -> "RelayLimits":
        if not raw:
            return cls()
        kwargs: dict[str, Any] = {}
        for field in dataclasses.fields(cls):
            if field.name in raw:
                val = raw[field.name]
                if field.type in ("int", int):
                    kwargs[field.name] = max(1, int(val))
                else:
                    kwargs[field.name] = max(0.05, float(val))
        return cls(**kwargs)


@dataclasses.dataclass
class PairTicket:
    derived_key_hex: str
    expires_at: float
    max_opens: int = DEFAULT_PAIR_MAX_OPENS
    opens: int = 0


@dataclasses.dataclass
class ControlSession:
    reader: asyncio.StreamReader
    writer: asyncio.StreamWriter
    write_lock: asyncio.Lock = dataclasses.field(default_factory=asyncio.Lock)
    closed: bool = False
    synced: bool = False
    revoked_devices: set[str] = dataclasses.field(default_factory=set)

    async def send_line(self, line: bytes) -> None:
        async with self.write_lock:
            if self.closed or self.writer.is_closing():
                raise ConnectionError("Control channel closed")
            self.writer.write(line)
            await asyncio.wait_for(self.writer.drain(), timeout=5.0)

    def force_close(self) -> None:
        self.closed = True
        close_writer_now(self.writer, abort=True)


@dataclasses.dataclass(eq=False)
class PooledStream:
    reader: asyncio.StreamReader
    writer: asyncio.StreamWriter
    control_session: ControlSession
    created_at: float = dataclasses.field(default_factory=time.monotonic)


@dataclasses.dataclass
class PendingStream:
    stream_id: str
    gateway_id: str
    kind: str  # "DEVICE" or "PAIR"
    subject_id: str
    control_session: ControlSession
    expected_key_hex: str
    pair_ticket: PairTicket | None
    accept_future: asyncio.Future[tuple[asyncio.StreamReader, asyncio.StreamWriter]]
    done_future: asyncio.Future[None]
    revoked: bool = False
    control_lost: bool = False


class ActiveTunnel:
    """Tracks a live spliced tunnel so REVOKE_DEVICE / SYNC_DEVICES / shutdown can kill it immediately."""

    def __init__(
        self,
        stream_id: str,
        kind: str,
        subject_id: str,
        client_writer: asyncio.StreamWriter,
        accept_writer: asyncio.StreamWriter,
        expected_key_hex: str = "",
    ) -> None:
        self.stream_id = stream_id
        self.kind = kind
        self.subject_id = subject_id
        self.client_writer = client_writer
        self.accept_writer = accept_writer
        self.expected_key_hex = expected_key_hex
        self.tasks: list[asyncio.Task[Any]] = []
        self.destroyed = False

    def destroy(self, abort: bool = True) -> None:
        if self.destroyed:
            return
        self.destroyed = True
        for task in self.tasks:
            if not task.done():
                task.cancel()
        close_writer_now(self.client_writer, abort=abort)
        close_writer_now(self.accept_writer, abort=abort)


class GatewayState:
    """Per-gateway dynamic authorization grants, pairing tickets, and active streams."""

    def __init__(self, gateway_id: str, derived_key_hex: str) -> None:
        self.gateway_id = gateway_id
        self.derived_key_hex = derived_key_hex
        self.control: ControlSession | None = None
        self.device_grants: dict[str, str] = {}
        self.pair_tickets: dict[str, PairTicket] = {}
        self.pending: dict[str, PendingStream] = {}
        self.active_tunnels: dict[str, ActiveTunnel] = {}
        self.pooled_streams: set[PooledStream] = set()
        # Active + pending count per (kind, subject_id)
        self.subject_stream_counts: dict[tuple[str, str], int] = {}

    def stream_count(self, kind: str, subject_id: str) -> int:
        return self.subject_stream_counts.get((kind, subject_id), 0)

    def inc_stream_count(self, kind: str, subject_id: str) -> None:
        key = (kind, subject_id)
        self.subject_stream_counts[key] = self.subject_stream_counts.get(key, 0) + 1

    def dec_stream_count(self, kind: str, subject_id: str) -> None:
        key = (kind, subject_id)
        cur = self.subject_stream_counts.get(key, 0) - 1
        if cur <= 0:
            self.subject_stream_counts.pop(key, None)
        else:
            self.subject_stream_counts[key] = cur

    def prune_expired_pairs(self) -> None:
        now = time.monotonic()
        expired = [
            pid for pid, ticket in self.pair_tickets.items() if now >= ticket.expires_at
        ]
        for pid in expired:
            self.pair_tickets.pop(pid, None)
            self.cancel_pending_pair_streams(pid)

    def cancel_pending_pair_streams(self, pair_id: str) -> None:
        """Cancel all pending PAIR streams for pair_id without touching active PAIR tunnels."""
        for sid, pending in list(self.pending.items()):
            if pending.kind == "PAIR" and pending.subject_id == pair_id:
                pending.revoked = True
                self.pending.pop(sid, None)
                if not pending.accept_future.done():
                    pending.accept_future.cancel()

    def destroy_device_streams(self, device_id: str) -> None:
        """Immediately destroy all pending and active tunnels for device_id."""
        for sid, pending in list(self.pending.items()):
            if pending.kind == "DEVICE" and pending.subject_id == device_id:
                pending.revoked = True
                self.pending.pop(sid, None)
                if not pending.accept_future.done():
                    pending.accept_future.cancel()
        for sid, tunnel in list(self.active_tunnels.items()):
            if tunnel.kind == "DEVICE" and tunnel.subject_id == device_id:
                tunnel.destroy(abort=True)

    def close_all_pooled_streams(self) -> None:
        """Force-close all standby pooled streams."""
        for pooled in list(self.pooled_streams):
            self.pooled_streams.discard(pooled)
            close_writer_now(pooled.writer, abort=True)

    def cancel_all_pending_control_lost(self) -> None:
        for sid, pending in list(self.pending.items()):
            pending.control_lost = True
            self.pending.pop(sid, None)
            if not pending.accept_future.done():
                pending.accept_future.cancel()


def close_writer_now(writer: asyncio.StreamWriter | None, *, abort: bool = False) -> None:
    if writer is None:
        return
    try:
        transport = writer.transport
        if abort and transport is not None:
            transport.abort()
        elif not writer.is_closing():
            writer.close()
    except Exception:
        pass


async def close_writer_graceful(writer: asyncio.StreamWriter | None) -> None:
    if writer is None:
        return
    try:
        if not writer.is_closing():
            writer.close()
        await asyncio.wait_for(writer.wait_closed(), timeout=1.5)
    except Exception:
        close_writer_now(writer, abort=True)


class LineBuffer:
    """Bounded ASCII line reader over asyncio.StreamReader without private buffer access."""

    def __init__(self, reader: asyncio.StreamReader) -> None:
        self._reader = reader
        self._buf = bytearray()

    @property
    def leftover_len(self) -> int:
        return len(self._buf)

    async def read_line(self, max_len: int, timeout_s: float) -> bytes | None:
        """Read one LF-terminated line (<= max_len bytes including LF).

        Returns None on clean EOF at line start, raises ValueError on oversize/truncated/non-ASCII.
        """
        deadline = time.monotonic() + timeout_s
        while True:
            nl = self._buf.find(b"\n")
            if nl != -1:
                if nl + 1 > max_len:
                    raise ValueError("Line exceeds maximum length")
                line = bytes(self._buf[: nl + 1])
                del self._buf[: nl + 1]
                return line
            if len(self._buf) >= max_len:
                raise ValueError("Line exceeds maximum length")
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise asyncio.TimeoutError("Line read timeout")
            chunk = await asyncio.wait_for(
                self._reader.read(min(4096, max_len + 16)), timeout=remaining
            )
            if not chunk:
                if not self._buf:
                    return None
                raise ValueError("Unexpected EOF mid-line")
            self._buf.extend(chunk)


class RecordGateError(Exception):
    """Raised when inner stream violates TLS record framing rules."""


async def pump_record_gate(
    src_reader: asyncio.StreamReader,
    dst_writer: asyncio.StreamWriter,
    expected_first_handshake_type: int,
    bucket: TokenBucket,
    last_activity: list[float],
    idle_timeout_s: float,
    on_record_tap: Callable[[bytes], None] | None = None,
) -> None:
    """Forward inner TLS records from src to dst inspecting ONLY 5-byte record headers
    (and byte 5 handshake_type on the very first record).

    - First record: type == 22, major == 0x03, minor in 1..4, 4 <= length <= 16640,
      payload[0] == expected_first_handshake_type (1=ClientHello, 2=ServerHello).
    - Subsequent records: type in (20, 21, 22, 23), major == 0x03, minor in 1..4,
      length <= 16640.
    - Never logs payload contents.
    """
    is_first = True

    async def read_exact_with_idle(n: int) -> bytes | None:
        buf = bytearray()
        while len(buf) < n:
            elapsed = time.monotonic() - last_activity[0]
            remaining = idle_timeout_s - elapsed
            if remaining <= 0:
                raise asyncio.TimeoutError("Stream idle timeout")
            wait_step = min(remaining, max(0.05, min(idle_timeout_s, 1.0)))
            try:
                chunk = await asyncio.wait_for(
                    src_reader.read(n - len(buf)), timeout=wait_step
                )
            except asyncio.TimeoutError:
                if time.monotonic() - last_activity[0] >= idle_timeout_s:
                    raise
                continue
            if not chunk:
                if not buf:
                    return None
                raise RecordGateError("Truncated TLS record")
            buf.extend(chunk)
            last_activity[0] = time.monotonic()
        return bytes(buf)

    while True:
        header = await read_exact_with_idle(5)
        if header is None:
            # Clean EOF on record boundary
            return

        rec_type = header[0]
        major = header[1]
        minor = header[2]
        length = int.from_bytes(header[3:5], "big")

        if major != 0x03 or minor not in VALID_TLS_MINORS or length > MAX_INNER_TLS_RECORD:
            raise RecordGateError("Invalid inner TLS record header")

        if is_first:
            if rec_type != 22 or length < 4:
                raise RecordGateError("First inner record must be TLS Handshake")
        else:
            if rec_type not in VALID_TLS_RECORD_TYPES:
                raise RecordGateError("Invalid inner TLS record type")

        if length > 0:
            payload = await read_exact_with_idle(length)
            if payload is None:
                raise RecordGateError("Truncated inner TLS record payload")
        else:
            payload = b""

        if is_first:
            if payload[0] != expected_first_handshake_type:
                raise RecordGateError("Unexpected inner TLS handshake message type")
            is_first = False

        record = header + payload
        if on_record_tap is not None:
            on_record_tap(record)

        sleep_s = bucket.wait_time_for(len(record))
        if sleep_s > 0:
            await asyncio.sleep(sleep_s)
            last_activity[0] = time.monotonic()

        dst_writer.write(record)
        await asyncio.wait_for(dst_writer.drain(), timeout=idle_timeout_s)
        last_activity[0] = time.monotonic()


class RelayServer:
    """Asyncio AR-RELAY/1 server."""

    def __init__(
        self,
        *,
        bind: str,
        port: int,
        cert_file: pathlib.Path,
        key_file: pathlib.Path,
        gateways: dict[str, str],
        expected_fingerprint: str | None = None,
        limits: RelayLimits | None = None,
        on_record_tap: Callable[[bytes], None] | None = None,
    ) -> None:
        self.bind = bind
        self.port = port
        self.cert_file = cert_file
        self.key_file = key_file
        self.limits = limits or RelayLimits()
        self.on_record_tap = on_record_tap

        cert_pem = cert_file.read_text(encoding="ascii")
        self.fingerprint = cert_pem_fingerprint(cert_pem)
        if expected_fingerprint is not None:
            if not HEX64_RE.fullmatch(expected_fingerprint) or not hmac.compare_digest(
                self.fingerprint, expected_fingerprint
            ):
                raise ValueError("Certificate fingerprint does not match config")

        self.gateways: dict[str, GatewayState] = {}
        for gw_id, derived_key in gateways.items():
            if not HEX32_RE.fullmatch(gw_id) or not HEX64_RE.fullmatch(derived_key):
                raise ValueError(f"Invalid gateway entry in config: {gw_id!r}")
            self.gateways[gw_id] = GatewayState(gw_id, derived_key)

        self.ssl_ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        self.ssl_ctx.minimum_version = ssl.TLSVersion.TLSv1_2
        self.ssl_ctx.load_cert_chain(certfile=str(cert_file), keyfile=str(key_file))
        self.ssl_ctx.set_alpn_protocols([ALPN_PROTOCOL])

        self.ip_limiter = PerIpLimiter(
            burst=self.limits.ip_burst,
            refill_per_s=self.limits.ip_refill_per_s,
        )

        self._listen_sock: socket.socket | None = None
        self._accept_task: asyncio.Task[None] | None = None
        self._conn_tasks: set[asyncio.Task[None]] = set()
        self._active_conns = 0
        self._closing = False
        self.actual_bind: str = bind
        self.actual_port: int = port

    async def start(self) -> tuple[str, int, str]:
        ip_obj = ipaddress.ip_address(self.bind)
        family = socket.AF_INET6 if ip_obj.version == 6 else socket.AF_INET
        lsock = socket.socket(family, socket.SOCK_STREAM)
        if os.name != "nt":
            lsock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        if family == socket.AF_INET6:
            v6only = 0 if self.bind == "::" else 1
            try:
                lsock.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, v6only)
            except OSError:
                pass
        lsock.bind((self.bind, self.port))
        lsock.listen(128)
        lsock.setblocking(False)
        sockname = lsock.getsockname()
        self.actual_bind = sockname[0]
        self.actual_port = sockname[1]
        self._listen_sock = lsock
        self._accept_task = asyncio.create_task(self._accept_loop())
        return (self.actual_bind, self.actual_port, self.fingerprint)

    async def stop(self) -> None:
        self._closing = True
        if self._accept_task is not None:
            self._accept_task.cancel()
            try:
                await asyncio.wait_for(self._accept_task, timeout=1.0)
            except (asyncio.CancelledError, asyncio.TimeoutError):
                pass
            self._accept_task = None
        if self._listen_sock is not None:
            try:
                self._listen_sock.close()
            except OSError:
                pass
            self._listen_sock = None

        for gw in self.gateways.values():
            gw.cancel_all_pending_control_lost()
            gw.close_all_pooled_streams()
            if gw.control is not None:
                gw.control.force_close()
                gw.control = None
            gw.device_grants.clear()
            for tunnel in list(gw.active_tunnels.values()):
                tunnel.destroy(abort=True)

        tasks = list(self._conn_tasks)
        for task in tasks:
            if not task.done():
                task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)

    async def _accept_loop(self) -> None:
        loop = asyncio.get_running_loop()
        assert self._listen_sock is not None
        while not self._closing:
            try:
                conn_sock, peer = await loop.sock_accept(self._listen_sock)
            except asyncio.CancelledError:
                break
            except OSError:
                if self._closing:
                    break
                await asyncio.sleep(0.05)
                continue

            if self._active_conns >= self.limits.max_global_conns:
                try:
                    conn_sock.close()
                except OSError:
                    pass
                continue

            try:
                conn_sock.setblocking(False)
                conn_sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            except OSError:
                pass

            peer_ip = peer[0] if peer else "unknown"
            self._active_conns += 1
            task = asyncio.create_task(self._handle_raw_socket(conn_sock, peer_ip))
            self._conn_tasks.add(task)
            task.add_done_callback(self._on_conn_done)

    def _on_conn_done(self, task: asyncio.Task[None]) -> None:
        self._conn_tasks.discard(task)
        self._active_conns = max(0, self._active_conns - 1)
        try:
            task.exception()
        except asyncio.CancelledError:
            pass
        except Exception:
            pass

    async def _wait_readable(self, sock: socket.socket, timeout_s: float) -> None:
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[None] = loop.create_future()

        def _ready() -> None:
            if not fut.done():
                fut.set_result(None)

        try:
            loop.add_reader(sock.fileno(), _ready)
        except (NotImplementedError, ValueError, OSError):
            await asyncio.sleep(min(0.005, max(0.001, timeout_s)))
            return

        try:
            await asyncio.wait_for(fut, timeout=timeout_s)
        finally:
            try:
                loop.remove_reader(sock.fileno())
            except Exception:
                pass

    async def _peek_and_check_alpn(self, conn_sock: socket.socket) -> bool:
        """Peek the initial ClientHello without consuming bytes.

        Returns True to proceed with TLS handshake, False if rejected (socket already closed).
        """
        deadline = time.monotonic() + self.limits.handshake_timeout_s
        last_len = 0
        backoff_s = 0.005
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return False
            try:
                peek = conn_sock.recv(16389, socket.MSG_PEEK)
            except BlockingIOError:
                await self._wait_readable(conn_sock, remaining)
                continue
            except OSError:
                return False

            if not peek:
                return False

            status, protos = parse_client_hello_alpn(peek)
            if status == "need_more":
                if len(peek) == last_len:
                    await asyncio.sleep(min(backoff_s, remaining))
                    backoff_s = min(0.050, backoff_s * 2.0)
                else:
                    last_len = len(peek)
                    backoff_s = 0.005
                continue
            if status == "alpn":
                if ALPN_PROTOCOL_BYTES not in protos:
                    # Reject mismatched client ALPN with RFC 7301 fatal alert
                    try:
                        conn_sock.setblocking(True)
                        conn_sock.settimeout(0.5)
                        conn_sock.sendall(TLS_ALERT_NO_APPLICATION_PROTOCOL)
                    except OSError:
                        pass
                    return False
                return True
            if status == "not_tls":
                return False
            # "no_alpn": client offered no ALPN extension -> allowed
            return True

    async def _handle_raw_socket(self, conn_sock: socket.socket, peer_ip: str) -> None:
        writer: asyncio.StreamWriter | None = None
        handed_off = False
        try:
            ok = await self._peek_and_check_alpn(conn_sock)
            if not ok:
                try:
                    conn_sock.close()
                except OSError:
                    pass
                return

            loop = asyncio.get_running_loop()
            reader = asyncio.StreamReader(limit=65536, loop=loop)
            protocol = asyncio.StreamReaderProtocol(reader, loop=loop)
            transport, _ = await loop.connect_accepted_socket(
                lambda: protocol,
                conn_sock,
                ssl=self.ssl_ctx,
                ssl_handshake_timeout=self.limits.handshake_timeout_s,
            )
            transport.set_write_buffer_limits(high=65536, low=16384)
            writer = asyncio.StreamWriter(transport, protocol, reader, loop)
            handed_off = True

            await self._handle_tls_client(reader, writer, peer_ip)
        except (asyncio.TimeoutError, ssl.SSLError, OSError, ConnectionError, ValueError):
            pass
        finally:
            if writer is not None:
                if not writer.is_closing():
                    await close_writer_graceful(writer)
                else:
                    close_writer_now(writer, abort=True)
            elif not handed_off:
                try:
                    conn_sock.close()
                except OSError:
                    pass

    async def _send_err_and_close(
        self, writer: asyncio.StreamWriter, code: str
    ) -> None:
        try:
            writer.write(f"AR1 ERR {code}\n".encode("ascii"))
            await asyncio.wait_for(writer.drain(), timeout=2.0)
        except Exception:
            pass
        await close_writer_graceful(writer)

    async def _handle_tls_client(
        self,
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
        peer_ip: str,
    ) -> None:
        # 1. Send challenge nonce immediately after outer TLS handshake
        nonce_hex = secrets.token_hex(32)
        writer.write(f"AR1 NONCE {nonce_hex}\n".encode("ascii"))
        await asyncio.wait_for(writer.drain(), timeout=self.limits.handshake_timeout_s)

        # 2. Read single ASCII auth line (<= 256 bytes, \n-terminated)
        lb = LineBuffer(reader)
        try:
            raw_line = await lb.read_line(
                HANDSHAKE_MAX_LINE, self.limits.handshake_timeout_s
            )
        except (asyncio.TimeoutError, ValueError, OSError):
            return
        if raw_line is None:
            return
        try:
            line = raw_line[:-1].decode("ascii")
        except UnicodeDecodeError:
            await self._send_err_and_close(writer, "bad_request")
            return
        if "\r" in line:
            await self._send_err_and_close(writer, "bad_request")
            return

        parts = line.split(" ")
        if len(parts) != 5 or parts[0] != "AR1":
            await self._send_err_and_close(writer, "bad_request")
            return

        role, gw_id, subject_id, mac_hex = parts[1], parts[2], parts[3], parts[4]
        if not HEX32_RE.fullmatch(gw_id) or not HEX64_RE.fullmatch(mac_hex):
            await self._send_err_and_close(writer, "unauthorized")
            return

        if role == "CONTROL":
            if subject_id != "control":
                await self._send_err_and_close(writer, "unauthorized")
                return
            await self._handle_control(lb, reader, writer, peer_ip, gw_id, nonce_hex, mac_hex)
            return

        if role in ("DEVICE", "PAIR"):
            # Reject early pipelined bytes before AR1 OK STREAM
            if lb.leftover_len > 0:
                close_writer_now(writer, abort=True)
                return
            if not HEX32_RE.fullmatch(subject_id):
                await self._send_err_and_close(writer, "unauthorized")
                return
            await self._handle_client_stream(
                reader, writer, peer_ip, role, gw_id, subject_id, nonce_hex, mac_hex
            )
            return

        if role == "ACCEPT":
            # Reject early pipelined bytes before AR1 OK STREAM
            if lb.leftover_len > 0:
                close_writer_now(writer, abort=True)
                return
            if not HEX32_RE.fullmatch(subject_id):
                await self._send_err_and_close(writer, "unauthorized")
                return
            await self._handle_accept(
                reader, writer, peer_ip, gw_id, subject_id, nonce_hex, mac_hex
            )
            return

        if role == "POOL":
            # Reject early pipelined bytes before AR1 OK POOL
            if lb.leftover_len > 0:
                close_writer_now(writer, abort=True)
                return
            if subject_id != "pool":
                await self._send_err_and_close(writer, "unauthorized")
                return
            await self._handle_pool(
                lb, reader, writer, peer_ip, gw_id, nonce_hex, mac_hex
            )
            return

        await self._send_err_and_close(writer, "bad_request")

    async def _handle_control(
        self,
        lb: LineBuffer,
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
        peer_ip: str,
        gw_id: str,
        nonce_hex: str,
        mac_hex: str,
    ) -> None:
        gw = self.gateways.get(gw_id)
        if gw is None:
            if not self.ip_limiter.allow(peer_ip):
                await self._send_err_and_close(writer, "rate_limited")
                return
            await self._send_err_and_close(writer, "unauthorized")
            return

        expected = compute_mac_hex(
            gw.derived_key_hex, "CONTROL", gw_id, "control", nonce_hex, self.fingerprint
        )
        if not hmac.compare_digest(expected, mac_hex):
            if not self.ip_limiter.allow(peer_ip):
                await self._send_err_and_close(writer, "rate_limited")
                return
            await self._send_err_and_close(writer, "unauthorized")
            return

        session = ControlSession(reader=reader, writer=writer)
        # Atomically replace & close any prior CONTROL socket for this gatewayId
        prior = gw.control
        gw.control = session
        if prior is not None:
            prior.force_close()
            gw.device_grants.clear()
            gw.close_all_pooled_streams()
            gw.cancel_all_pending_control_lost()

        try:
            await session.send_line(b"AR1 OK CONTROL\n")
            while not self._closing and gw.control is session:
                try:
                    raw = await lb.read_line(
                        CONTROL_MAX_LINE, self.limits.control_idle_timeout_s
                    )
                except (asyncio.TimeoutError, ValueError, OSError):
                    break
                if raw is None:
                    break
                try:
                    cmd_line = raw[:-1].decode("ascii")
                except UnicodeDecodeError:
                    break
                if "\r" in cmd_line or not cmd_line:
                    break

                ok = await self._dispatch_control_cmd(gw, session, lb, cmd_line)
                if not ok:
                    break
        finally:
            session.closed = True
            if gw.control is session:
                gw.control = None
                gw.device_grants.clear()
                gw.close_all_pooled_streams()
                gw.cancel_all_pending_control_lost()

    async def _dispatch_control_cmd(
        self,
        gw: GatewayState,
        session: ControlSession,
        lb: LineBuffer,
        cmd_line: str,
    ) -> bool:
        parts = cmd_line.split(" ")
        cmd = parts[0]

        if cmd == "PING":
            if len(parts) != 2 or not PING_TS_RE.fullmatch(parts[1]):
                return False
            await session.send_line(f"PONG {parts[1]}\n".encode("ascii"))
            return True

        if cmd == "SYNC_DEVICES":
            if len(parts) != 2 or not parts[1].isdigit():
                return False
            count = int(parts[1])
            if count < 0 or count > DEFAULT_MAX_SYNC_DEVICES:
                return False
            new_grants: dict[str, str] = {}
            for _ in range(count):
                try:
                    raw = await lb.read_line(
                        CONTROL_MAX_LINE, self.limits.handshake_timeout_s
                    )
                except (asyncio.TimeoutError, ValueError, OSError):
                    return False
                if raw is None:
                    return False
                try:
                    dev_line = raw[:-1].decode("ascii")
                except UnicodeDecodeError:
                    return False
                dparts = dev_line.split(" ")
                if (
                    len(dparts) != 3
                    or dparts[0] != "DEV"
                    or not HEX32_RE.fullmatch(dparts[1])
                    or not HEX64_RE.fullmatch(dparts[2])
                ):
                    return False
                new_grants[dparts[1]] = dparts[2]

            try:
                raw_end = await lb.read_line(
                    CONTROL_MAX_LINE, self.limits.handshake_timeout_s
                )
            except (asyncio.TimeoutError, ValueError, OSError):
                return False
            if raw_end != b"END_SYNC\n":
                return False

            old_grants = gw.device_grants
            gw.device_grants = new_grants
            revoked_dev_ids: set[str] = set()
            for old_dev_id, old_key in old_grants.items():
                new_key = new_grants.get(old_dev_id)
                if new_key is None or not hmac.compare_digest(old_key, new_key):
                    revoked_dev_ids.add(old_dev_id)
            for tunnel in list(gw.active_tunnels.values()):
                if tunnel.kind == "DEVICE":
                    new_key = new_grants.get(tunnel.subject_id)
                    if new_key is None or (
                        tunnel.expected_key_hex
                        and not hmac.compare_digest(tunnel.expected_key_hex, new_key)
                    ):
                        revoked_dev_ids.add(tunnel.subject_id)
            for dev_id in revoked_dev_ids:
                gw.destroy_device_streams(dev_id)

            session.synced = True
            session.revoked_devices.clear()
            await session.send_line(b"ACK\n")
            return True

        if cmd == "ALLOW_DEVICE":
            if (
                len(parts) != 3
                or not HEX32_RE.fullmatch(parts[1])
                or not HEX64_RE.fullmatch(parts[2])
            ):
                return False
            dev_id, dev_key = parts[1], parts[2]
            prev_key = gw.device_grants.get(dev_id)
            if prev_key is None and len(gw.device_grants) >= DEFAULT_MAX_SYNC_DEVICES:
                return False
            gw.device_grants[dev_id] = dev_key
            session.revoked_devices.discard(dev_id)
            if prev_key is not None and not hmac.compare_digest(prev_key, dev_key):
                gw.destroy_device_streams(dev_id)
            await session.send_line(b"ACK\n")
            return True

        if cmd == "REVOKE_DEVICE":
            if len(parts) != 2 or not HEX32_RE.fullmatch(parts[1]):
                return False
            dev_id = parts[1]
            gw.device_grants.pop(dev_id, None)
            if not session.synced and len(session.revoked_devices) < DEFAULT_MAX_SYNC_DEVICES:
                session.revoked_devices.add(dev_id)
            gw.destroy_device_streams(dev_id)
            await session.send_line(b"ACK\n")
            return True

        if cmd == "SET_PAIR":
            if (
                len(parts) != 4
                or not HEX32_RE.fullmatch(parts[1])
                or not HEX64_RE.fullmatch(parts[2])
            ):
                return False
            try:
                ttl_val = float(parts[3])
            except ValueError:
                return False
            if not (ttl_val > 0) or ttl_val != ttl_val:  # rejects <=0 and NaN
                return False
            ttl_clamped = max(1.0, min(600.0, ttl_val))
            gw.prune_expired_pairs()
            pair_id, pair_key = parts[1], parts[2]
            replacing = pair_id in gw.pair_tickets
            if not replacing and len(gw.pair_tickets) >= DEFAULT_MAX_PAIR_TICKETS:
                return False
            if replacing:
                gw.cancel_pending_pair_streams(pair_id)
            gw.pair_tickets[pair_id] = PairTicket(
                derived_key_hex=pair_key,
                expires_at=time.monotonic() + ttl_clamped,
                max_opens=self.limits.pair_max_opens,
                opens=0,
            )
            await session.send_line(b"ACK\n")
            return True

        if cmd == "CLEAR_PAIR":
            if len(parts) != 2 or not HEX32_RE.fullmatch(parts[1]):
                return False
            pair_id = parts[1]
            gw.pair_tickets.pop(pair_id, None)
            gw.cancel_pending_pair_streams(pair_id)
            await session.send_line(b"ACK\n")
            return True

        return False

    @staticmethod
    def _pending_invalid_reason(gw: GatewayState, pending: PendingStream) -> str | None:
        if gw.control is not pending.control_session or pending.control_session.closed:
            return "gateway_offline"
        if pending.kind == "DEVICE":
            cur_key = gw.device_grants.get(pending.subject_id)
            if cur_key is None or not hmac.compare_digest(cur_key, pending.expected_key_hex):
                return "unauthorized"
            return None
        cur_ticket = gw.pair_tickets.get(pending.subject_id)
        if cur_ticket is None or cur_ticket is not pending.pair_ticket:
            return "unauthorized"
        if time.monotonic() >= cur_ticket.expires_at:
            gw.pair_tickets.pop(pending.subject_id, None)
            gw.cancel_pending_pair_streams(pending.subject_id)
            return "unauthorized"
        return None

    async def _handle_client_stream(
        self,
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
        peer_ip: str,
        role: str,
        gw_id: str,
        subject_id: str,
        nonce_hex: str,
        mac_hex: str,
    ) -> None:
        # 1. Per-IP rate limit
        if not self.ip_limiter.allow(peer_ip):
            await self._send_err_and_close(writer, "rate_limited")
            return

        # 2. Known gateway check
        gw = self.gateways.get(gw_id)
        if gw is None:
            await self._send_err_and_close(writer, "unauthorized")
            return

        # 3. CONTROL online check
        control = gw.control
        if control is None or control.closed:
            await self._send_err_and_close(writer, "gateway_offline")
            return

        # 4. Authenticate device grant or pairing ticket
        pair_ticket: PairTicket | None = None
        if role == "DEVICE":
            derived_key = gw.device_grants.get(subject_id)
            if derived_key is None:
                if not control.synced and subject_id not in control.revoked_devices:
                    await self._send_err_and_close(writer, "gateway_offline")
                else:
                    await self._send_err_and_close(writer, "unauthorized")
                return
            expected = compute_mac_hex(
                derived_key, "DEVICE", gw_id, subject_id, nonce_hex, self.fingerprint
            )
            if not hmac.compare_digest(expected, mac_hex):
                await self._send_err_and_close(writer, "unauthorized")
                return
            expected_key_hex = derived_key
            max_streams = self.limits.max_device_streams
        else:
            gw.prune_expired_pairs()
            pair_ticket = gw.pair_tickets.get(subject_id)
            if pair_ticket is None or time.monotonic() >= pair_ticket.expires_at:
                gw.pair_tickets.pop(subject_id, None)
                gw.cancel_pending_pair_streams(subject_id)
                await self._send_err_and_close(writer, "unauthorized")
                return
            expected = compute_mac_hex(
                pair_ticket.derived_key_hex,
                "PAIR",
                gw_id,
                subject_id,
                nonce_hex,
                self.fingerprint,
            )
            if not hmac.compare_digest(expected, mac_hex):
                await self._send_err_and_close(writer, "unauthorized")
                return
            if pair_ticket.opens >= pair_ticket.max_opens:
                await self._send_err_and_close(writer, "rate_limited")
                return
            expected_key_hex = pair_ticket.derived_key_hex
            max_streams = self.limits.max_pair_streams

        # 5. Per-device / per-pair active stream cap
        if gw.stream_count(role, subject_id) >= max_streams:
            await self._send_err_and_close(writer, "rate_limited")
            return

        # 6. Register pending rendezvous and send OPEN to CONTROL
        stream_id = secrets.token_hex(16)
        loop = asyncio.get_running_loop()
        pending = PendingStream(
            stream_id=stream_id,
            gateway_id=gw_id,
            kind=role,
            subject_id=subject_id,
            control_session=control,
            expected_key_hex=expected_key_hex,
            pair_ticket=pair_ticket,
            accept_future=loop.create_future(),
            done_future=loop.create_future(),
        )
        gw.pending[stream_id] = pending
        gw.inc_stream_count(role, subject_id)
        if pair_ticket is not None:
            pair_ticket.opens += 1

        accept_reader: asyncio.StreamReader | None = None
        accept_writer: asyncio.StreamWriter | None = None
        try:
            try:
                await control.send_line(
                    f"OPEN {stream_id} {role} {subject_id}\n".encode("ascii")
                )
            except Exception:
                gw.pending.pop(stream_id, None)
                await self._send_err_and_close(writer, "gateway_offline")
                return

            # Wait up to rendezvous_timeout_s (bounded by pair_ticket.expires_at for PAIR)
            # while rejecting any early client bytes!
            wait_deadline = time.monotonic() + self.limits.rendezvous_timeout_s
            if role == "PAIR" and pair_ticket is not None:
                wait_deadline = min(wait_deadline, pair_ticket.expires_at)

            early_read_task: asyncio.Task[bytes] = asyncio.create_task(reader.read(1))
            done: set[asyncio.Future[Any]] = set()
            try:
                while True:
                    remaining = wait_deadline - time.monotonic()
                    if remaining <= 0:
                        break
                    done, _ = await asyncio.wait(
                        [pending.accept_future, early_read_task],
                        timeout=remaining,
                        return_when=asyncio.FIRST_COMPLETED,
                    )
                    if done:
                        break
            except asyncio.CancelledError:
                early_read_task.cancel()
                try:
                    await early_read_task
                except Exception:
                    pass
                raise

            gw.pending.pop(stream_id, None)

            # Reject if client sent ANY byte or disconnected before AR1 OK STREAM
            if early_read_task.done():
                if pending.accept_future.done() and not pending.accept_future.cancelled():
                    try:
                        _, aw = pending.accept_future.result()
                        close_writer_now(aw, abort=True)
                    except Exception:
                        pass
                close_writer_now(writer, abort=True)
                return

            # Cancel early read watcher cleanly before starting RecordGate
            early_read_task.cancel()
            try:
                await early_read_task
            except asyncio.CancelledError:
                pass
            except Exception:
                pass

            if pending.revoked:
                if pending.accept_future.done() and not pending.accept_future.cancelled():
                    _, aw = pending.accept_future.result()
                    close_writer_now(aw, abort=True)
                await self._send_err_and_close(writer, "unauthorized")
                return

            if pending.control_lost:
                if pending.accept_future.done() and not pending.accept_future.cancelled():
                    _, aw = pending.accept_future.result()
                    close_writer_now(aw, abort=True)
                await self._send_err_and_close(writer, "gateway_offline")
                return

            if pending.accept_future not in done or pending.accept_future.cancelled():
                reason = self._pending_invalid_reason(gw, pending)
                if reason is not None:
                    await self._send_err_and_close(writer, reason)
                else:
                    await self._send_err_and_close(writer, "timeout")
                return

            accept_reader, accept_writer = pending.accept_future.result()

            # Re-verify control_session identity & exact grant/ticket validity right before AR1 OK STREAM
            reason = self._pending_invalid_reason(gw, pending)
            if reason is not None:
                close_writer_now(accept_writer, abort=True)
                await self._send_err_and_close(writer, reason)
                return

            # 7. Reply AR1 OK STREAM to BOTH endpoints and splice via RecordGate
            tunnel = ActiveTunnel(
                stream_id,
                role,
                subject_id,
                writer,
                accept_writer,
                expected_key_hex=expected_key_hex,
            )
            gw.active_tunnels[stream_id] = tunnel
            try:
                accept_writer.write(b"AR1 OK STREAM\n")
                writer.write(b"AR1 OK STREAM\n")
                await asyncio.wait_for(
                    asyncio.gather(accept_writer.drain(), writer.drain()),
                    timeout=self.limits.handshake_timeout_s,
                )
                await self._splice_tunnel(tunnel, reader, accept_reader)
            finally:
                gw.active_tunnels.pop(stream_id, None)
                tunnel.destroy(abort=False)
        finally:
            gw.pending.pop(stream_id, None)
            gw.dec_stream_count(role, subject_id)
            if not pending.done_future.done():
                pending.done_future.set_result(None)

    async def _handle_accept(
        self,
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
        peer_ip: str,
        gw_id: str,
        stream_id: str,
        nonce_hex: str,
        mac_hex: str,
    ) -> None:
        gw = self.gateways.get(gw_id)
        if gw is None:
            if not self.ip_limiter.allow(peer_ip):
                await self._send_err_and_close(writer, "rate_limited")
                return
            await self._send_err_and_close(writer, "unauthorized")
            return

        expected = compute_mac_hex(
            gw.derived_key_hex, "ACCEPT", gw_id, stream_id, nonce_hex, self.fingerprint
        )
        if not hmac.compare_digest(expected, mac_hex):
            if not self.ip_limiter.allow(peer_ip):
                await self._send_err_and_close(writer, "rate_limited")
                return
            await self._send_err_and_close(writer, "unauthorized")
            return

        pending = gw.pending.pop(stream_id, None)
        if pending is None or pending.accept_future.done():
            await self._send_err_and_close(writer, "not_found")
            return

        reason = self._pending_invalid_reason(gw, pending)
        if reason is not None:
            if reason == "gateway_offline":
                pending.control_lost = True
            else:
                pending.revoked = True
            if not pending.accept_future.done():
                pending.accept_future.cancel()
            await self._send_err_and_close(writer, "unauthorized")
            return

        pending.accept_future.set_result((reader, writer))
        # Hold this connection task open until the splice finishes
        try:
            await pending.done_future
        except asyncio.CancelledError:
            close_writer_now(writer, abort=True)
            raise

    async def _handle_pool(
        self,
        lb: LineBuffer,
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
        peer_ip: str,
        gw_id: str,
        nonce_hex: str,
        mac_hex: str,
    ) -> None:
        gw = self.gateways.get(gw_id)
        if gw is None:
            if not self.ip_limiter.allow(peer_ip):
                await self._send_err_and_close(writer, "rate_limited")
                return
            await self._send_err_and_close(writer, "unauthorized")
            return

        expected = compute_mac_hex(
            gw.derived_key_hex, "POOL", gw_id, "pool", nonce_hex, self.fingerprint
        )
        if not hmac.compare_digest(expected, mac_hex):
            if not self.ip_limiter.allow(peer_ip):
                await self._send_err_and_close(writer, "rate_limited")
                return
            await self._send_err_and_close(writer, "unauthorized")
            return

        control = gw.control
        if control is None or control.closed:
            await self._send_err_and_close(writer, "gateway_offline")
            return

        if len(gw.pooled_streams) >= self.limits.max_pool_streams:
            await self._send_err_and_close(writer, "rate_limited")
            return

        pooled = PooledStream(
            reader=reader,
            writer=writer,
            control_session=control,
            created_at=time.monotonic(),
        )
        gw.pooled_streams.add(pooled)
        raw_bind: bytes | None = None
        try:
            writer.write(b"AR1 OK POOL\n")
            await asyncio.wait_for(
                writer.drain(), timeout=self.limits.handshake_timeout_s
            )

            if (
                gw.control is not control
                or control.closed
                or pooled not in gw.pooled_streams
            ):
                return

            try:
                raw_bind = await lb.read_line(
                    HANDSHAKE_MAX_LINE, self.limits.pool_idle_timeout_s
                )
            except (asyncio.TimeoutError, ValueError, OSError):
                return
        finally:
            gw.pooled_streams.discard(pooled)

        if raw_bind is None:
            return

        # Reject early pipelined bytes before AR1 OK STREAM
        if lb.leftover_len > 0:
            close_writer_now(writer, abort=True)
            return

        try:
            bind_line = raw_bind[:-1].decode("ascii")
        except UnicodeDecodeError:
            await self._send_err_and_close(writer, "bad_request")
            return
        if "\r" in bind_line:
            await self._send_err_and_close(writer, "bad_request")
            return

        bparts = bind_line.split(" ")
        if (
            len(bparts) != 2
            or bparts[0] != "BIND"
            or not HEX32_RE.fullmatch(bparts[1])
        ):
            await self._send_err_and_close(writer, "bad_request")
            return
        stream_id = bparts[1]

        if gw.control is not pooled.control_session or pooled.control_session.closed:
            await self._send_err_and_close(writer, "gateway_offline")
            return

        pending = gw.pending.pop(stream_id, None)
        if pending is None or pending.accept_future.done():
            await self._send_err_and_close(writer, "not_found")
            return

        reason = self._pending_invalid_reason(gw, pending)
        if reason is not None:
            if reason == "gateway_offline":
                pending.control_lost = True
            else:
                pending.revoked = True
            if not pending.accept_future.done():
                pending.accept_future.cancel()
            await self._send_err_and_close(writer, reason)
            return

        pending.accept_future.set_result((reader, writer))
        # Hold this connection task open until the splice finishes
        try:
            await pending.done_future
        except asyncio.CancelledError:
            close_writer_now(writer, abort=True)
            raise

    async def _splice_tunnel(
        self,
        tunnel: ActiveTunnel,
        client_reader: asyncio.StreamReader,
        accept_reader: asyncio.StreamReader,
    ) -> None:
        if tunnel.destroyed:
            return
        last_activity = [time.monotonic()]
        c2g_bucket = TokenBucket(
            self.limits.stream_burst_bytes, self.limits.stream_rate_bytes_per_s
        )
        g2c_bucket = TokenBucket(
            self.limits.stream_burst_bytes, self.limits.stream_rate_bytes_per_s
        )

        # Client -> Gateway: first record MUST be ClientHello (handshake_type=1)
        t_c2g = asyncio.create_task(
            pump_record_gate(
                client_reader,
                tunnel.accept_writer,
                expected_first_handshake_type=1,
                bucket=c2g_bucket,
                last_activity=last_activity,
                idle_timeout_s=self.limits.stream_idle_timeout_s,
                on_record_tap=self.on_record_tap,
            )
        )
        # Gateway -> Client: first record MUST be ServerHello (handshake_type=2)
        t_g2c = asyncio.create_task(
            pump_record_gate(
                accept_reader,
                tunnel.client_writer,
                expected_first_handshake_type=2,
                bucket=g2c_bucket,
                last_activity=last_activity,
                idle_timeout_s=self.limits.stream_idle_timeout_s,
                on_record_tap=self.on_record_tap,
            )
        )
        tunnel.tasks = [t_c2g, t_g2c]

        done, pending = await asyncio.wait(
            [t_c2g, t_g2c], return_when=asyncio.FIRST_COMPLETED
        )

        had_error = False
        for task in done:
            try:
                exc = task.exception()
            except asyncio.CancelledError:
                had_error = True
            else:
                if exc is not None:
                    had_error = True

        # Mutual close propagation: cancel the other direction and close BOTH sides
        for task in pending:
            task.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)

        if had_error or tunnel.destroyed:
            tunnel.destroy(abort=True)
        else:
            await asyncio.gather(
                close_writer_graceful(tunnel.client_writer),
                close_writer_graceful(tunnel.accept_writer),
                return_exceptions=True,
            )


def generate_self_signed_cert(cert_path: pathlib.Path, key_path: pathlib.Path) -> str:
    """Generate ECDSA P-256 key and 3-year X.509 cert using openssl subprocess."""
    with tempfile.TemporaryDirectory() as td:
        cnf_path = pathlib.Path(td) / "openssl.cnf"
        cnf_path.write_text(OPENSSL_SELF_SIGNED_CNF, encoding="ascii")

        subprocess.run(
            [
                "openssl",
                "genpkey",
                "-algorithm",
                "EC",
                "-pkeyopt",
                "ec_paramgen_curve:prime256v1",
                "-out",
                str(key_path),
            ],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )
        if os.name != "nt":
            os.chmod(key_path, 0o600)

        subprocess.run(
            [
                "openssl",
                "req",
                "-new",
                "-x509",
                "-key",
                str(key_path),
                "-out",
                str(cert_path),
                "-days",
                "1095",
                "-sha256",
                "-config",
                str(cnf_path),
            ],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )
        if os.name != "nt":
            os.chmod(cert_path, 0o644)

    return cert_pem_fingerprint(cert_path.read_text(encoding="ascii"))


def init_config(
    config_dir: pathlib.Path,
    *,
    bind: str,
    port: int,
    host: str | None = None,
    out_enrollment: pathlib.Path | None = None,
) -> dict[str, Any]:
    """Initialize config.json, server-cert.pem, server-key.pem, and optional enrollment JSON."""
    ipaddress.ip_address(bind)
    if not (0 <= port <= 65535):
        raise ValueError("port must be 0..65535")

    config_dir.mkdir(parents=True, exist_ok=True)
    cert_path = config_dir / "server-cert.pem"
    key_path = config_dir / "server-key.pem"
    config_path = config_dir / "config.json"

    fingerprint = generate_self_signed_cert(cert_path, key_path)
    gateway_id = secrets.token_hex(16)
    gateway_secret = secrets.token_urlsafe(32)  # 43-char base64url
    derived_key_hex = derive_key_hex(gateway_secret)

    config_data = {
        "version": 1,
        "bind": bind,
        "port": port,
        "certFile": cert_path.name,
        "keyFile": key_path.name,
        "fingerprint": fingerprint,
        "gateways": {
            gateway_id: derived_key_hex,
        },
    }
    config_path.write_text(
        json.dumps(config_data, indent=2) + "\n", encoding="utf-8"
    )
    if os.name != "nt":
        os.chmod(config_path, 0o640)

    enroll_host = host if host is not None else (
        bind if bind not in ("0.0.0.0", "::") else ""
    )
    enrollment = {
        "host": enroll_host,
        "port": port,
        "fingerprint": fingerprint,
        "gatewayId": gateway_id,
        "gatewaySecret": gateway_secret,
    }
    if out_enrollment is not None:
        out_enrollment.parent.mkdir(parents=True, exist_ok=True)
        out_enrollment.write_text(
            json.dumps(enrollment, indent=2) + "\n", encoding="utf-8"
        )
        if os.name != "nt":
            os.chmod(out_enrollment, 0o600)

    return {
        "configPath": str(config_path),
        "fingerprint": fingerprint,
        "gatewayId": gateway_id,
    }


def load_server_from_config(
    config_path: pathlib.Path,
    *,
    bind_override: str | None = None,
    port_override: int | None = None,
) -> RelayServer:
    raw = json.loads(config_path.read_text(encoding="utf-8"))
    if raw.get("version") != 1:
        raise ValueError("Unsupported config version")
    bind = bind_override if bind_override is not None else str(raw.get("bind", "0.0.0.0"))
    port = port_override if port_override is not None else int(raw.get("port", 443))
    ipaddress.ip_address(bind)
    if not (0 <= port <= 65535):
        raise ValueError("port must be 0..65535")

    base_dir = config_path.parent
    cert_file = pathlib.Path(raw["certFile"])
    if not cert_file.is_absolute():
        cert_file = base_dir / cert_file
    key_file = pathlib.Path(raw["keyFile"])
    if not key_file.is_absolute():
        key_file = base_dir / key_file

    gateways = raw.get("gateways")
    if not isinstance(gateways, dict) or not gateways:
        raise ValueError("config.gateways must be a non-empty object")

    expected_fp = raw.get("fingerprint")
    limits = RelayLimits.from_dict(raw.get("limits"))
    return RelayServer(
        bind=bind,
        port=port,
        cert_file=cert_file,
        key_file=key_file,
        gateways=gateways,
        expected_fingerprint=expected_fp,
        limits=limits,
    )


async def run_server(server: RelayServer) -> int:
    actual_bind, actual_port, fp = await server.start()
    print(f"LISTEN {actual_bind} {actual_port} {fp}", flush=True)

    stop_event = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig_name in ("SIGINT", "SIGTERM"):
        sig = getattr(signal, sig_name, None)
        if sig is not None:
            try:
                loop.add_signal_handler(sig, stop_event.set)
            except (NotImplementedError, RuntimeError):
                pass

    try:
        await stop_event.wait()
    except asyncio.CancelledError:
        pass
    finally:
        await server.stop()
    return 0


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="AgentRelay AR-RELAY/1 Self-Hosted Encrypted Relay Server"
    )
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument(
        "--init-config",
        type=pathlib.Path,
        metavar="DIR",
        help="Initialize config.json and ECDSA P-256 certificate in DIR",
    )
    mode.add_argument(
        "--config",
        type=pathlib.Path,
        metavar="FILE",
        help="Run relay server using FILE",
    )
    parser.add_argument(
        "--bind",
        type=str,
        default=None,
        help="Bind IP address (use :: for dual-stack IPv4+IPv6)",
    )
    parser.add_argument("--port", type=int, default=None, help="TCP listen port (0..65535)")
    parser.add_argument(
        "--host",
        type=str,
        default=None,
        help="Public hostname or IP to record in --out-enrollment JSON",
    )
    parser.add_argument(
        "--out-enrollment",
        type=pathlib.Path,
        default=None,
        metavar="FILE",
        help="Write initial gateway enrollment JSON to FILE (only with --init-config)",
    )
    args = parser.parse_args(argv)
    if args.port is not None and not (0 <= args.port <= 65535):
        parser.error("--port must be 0..65535")
    if args.out_enrollment is not None and args.init_config is None:
        parser.error("--out-enrollment requires --init-config")
    return args


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    if args.init_config is not None:
        bind = args.bind if args.bind is not None else "0.0.0.0"
        port = args.port if args.port is not None else 443
        result = init_config(
            args.init_config,
            bind=bind,
            port=port,
            host=args.host,
            out_enrollment=args.out_enrollment,
        )
        # Never print gatewaySecret!
        print(
            f"INIT_OK {result['configPath']} {result['fingerprint']} {result['gatewayId']}",
            flush=True,
        )
        return 0

    server = load_server_from_config(
        args.config,
        bind_override=args.bind,
        port_override=args.port,
    )
    try:
        return asyncio.run(run_server(server))
    except KeyboardInterrupt:
        return 0


if __name__ == "__main__":
    sys.exit(main())
