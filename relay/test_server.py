"""Comprehensive tests for AgentRelay AR-RELAY/1 server (work/relay/server.py).

Python 3.11+ stdlib only. Loopback only. Never logs secrets.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import pathlib
import secrets
import socket
import ssl
import subprocess
import sys
import tempfile
import time
import unittest

RELAY_DIR = pathlib.Path(__file__).resolve().parent
if str(RELAY_DIR) not in sys.path:
    sys.path.insert(0, str(RELAY_DIR))

import server as relay_mod


class InnerTlsStream:
    """True TLS-over-TLS wrapper using stdlib ssl.MemoryBIO on top of an asyncio stream."""

    def __init__(
        self,
        outer_reader: asyncio.StreamReader,
        outer_writer: asyncio.StreamWriter,
        ssl_ctx: ssl.SSLContext,
        *,
        server_side: bool,
        server_hostname: str | None = None,
    ) -> None:
        self.outer_reader = outer_reader
        self.outer_writer = outer_writer
        self.in_bio = ssl.MemoryBIO()
        self.out_bio = ssl.MemoryBIO()
        self.ssl_obj = ssl_ctx.wrap_bio(
            self.in_bio,
            self.out_bio,
            server_side=server_side,
            server_hostname=None if server_side else server_hostname,
        )

    async def _flush_out(self) -> None:
        data = self.out_bio.read()
        if data:
            self.outer_writer.write(data)
            await self.outer_writer.drain()

    async def _feed_in(self, timeout: float = 5.0) -> None:
        chunk = await asyncio.wait_for(self.outer_reader.read(16384), timeout=timeout)
        if not chunk:
            self.in_bio.write_eof()
        else:
            self.in_bio.write(chunk)

    async def do_handshake(self, timeout: float = 5.0) -> None:
        deadline = time.monotonic() + timeout
        while True:
            try:
                self.ssl_obj.do_handshake()
                await self._flush_out()
                return
            except ssl.SSLWantReadError:
                await self._flush_out()
                rem = deadline - time.monotonic()
                if rem <= 0:
                    raise asyncio.TimeoutError("Inner TLS handshake timeout")
                await self._feed_in(timeout=rem)
            except ssl.SSLWantWriteError:
                await self._flush_out()

    async def write_all(self, data: bytes, timeout: float = 10.0) -> None:
        view = memoryview(data)
        offset = 0
        deadline = time.monotonic() + timeout
        while offset < len(view):
            try:
                written = self.ssl_obj.write(view[offset:])
                offset += written
                await self._flush_out()
            except ssl.SSLWantWriteError:
                await self._flush_out()
            except ssl.SSLWantReadError:
                await self._flush_out()
                rem = deadline - time.monotonic()
                if rem <= 0:
                    raise asyncio.TimeoutError("Inner TLS write timeout")
                await self._feed_in(timeout=rem)

    async def read(self, n: int = 16384, timeout: float = 5.0) -> bytes:
        deadline = time.monotonic() + timeout
        while True:
            try:
                data = self.ssl_obj.read(n)
                await self._flush_out()
                return data
            except ssl.SSLWantReadError:
                await self._flush_out()
                rem = deadline - time.monotonic()
                if rem <= 0:
                    raise asyncio.TimeoutError("Inner TLS read timeout")
                await self._feed_in(timeout=rem)
            except ssl.SSLWantWriteError:
                await self._flush_out()
            except ssl.SSLZeroReturnError:
                return b""

    async def read_exact(self, n: int, timeout: float = 10.0) -> bytes:
        buf = bytearray()
        deadline = time.monotonic() + timeout
        while len(buf) < n:
            rem = deadline - time.monotonic()
            if rem <= 0:
                raise asyncio.TimeoutError("Inner TLS read_exact timeout")
            chunk = await self.read(n - len(buf), timeout=rem)
            if not chunk:
                raise EOFError(f"Inner TLS EOF after {len(buf)}/{n} bytes")
            buf.extend(chunk)
        return bytes(buf)

    async def close(self) -> None:
        try:
            self.ssl_obj.unwrap()
        except Exception:
            pass
        try:
            await self._flush_out()
        except Exception:
            pass
        try:
            self.outer_writer.close()
            await asyncio.wait_for(self.outer_writer.wait_closed(), timeout=1.0)
        except Exception:
            pass


def make_outer_client_ctx(alpn: list[str] | None = None) -> ssl.SSLContext:
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    if alpn is not None:
        ctx.set_alpn_protocols(alpn)
    return ctx


async def open_outer(
    host: str,
    port: int,
    expected_fp: str | None,
    alpn: list[str] | None = None,
) -> tuple[asyncio.StreamReader, asyncio.StreamWriter, str]:
    ctx = make_outer_client_ctx(alpn)
    reader, writer = await asyncio.wait_for(
        asyncio.open_connection(host, port, ssl=ctx), timeout=5.0
    )
    ssl_obj = writer.get_extra_info("ssl_object")
    der = ssl_obj.getpeercert(binary_form=True)
    fp = hashlib.sha256(der).hexdigest()
    if expected_fp is not None and fp != expected_fp:
        writer.close()
        raise AssertionError(f"Outer fingerprint mismatch: {fp} != {expected_fp}")
    nonce_line = await asyncio.wait_for(reader.readline(), timeout=5.0)
    parts = nonce_line.decode("ascii").rstrip("\n").split(" ")
    assert len(parts) == 3 and parts[0] == "AR1" and parts[1] == "NONCE", nonce_line
    return reader, writer, parts[2]


async def send_auth(
    writer: asyncio.StreamWriter,
    role: str,
    gw_id: str,
    subject_id: str,
    raw_secret: str,
    nonce: str,
    fp: str,
    *,
    extra_bytes: bytes = b"",
) -> None:
    derived = relay_mod.derive_key_hex(raw_secret)
    mac = relay_mod.compute_mac_hex(derived, role, gw_id, subject_id, nonce, fp)
    writer.write(f"AR1 {role} {gw_id} {subject_id} {mac}\n".encode("ascii") + extra_bytes)
    await writer.drain()


async def read_line_str(reader: asyncio.StreamReader, timeout: float = 5.0) -> str:
    data = await asyncio.wait_for(reader.readline(), timeout=timeout)
    return data.decode("ascii")


def make_inner_tls_contexts(
    td: pathlib.Path,
    *,
    tls_version: ssl.TLSVersion | None = None,
) -> tuple[ssl.SSLContext, ssl.SSLContext, str]:
    cert_path = td / "inner-cert.pem"
    key_path = td / "inner-key.pem"
    inner_fp = relay_mod.generate_self_signed_cert(cert_path, key_path)

    sctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    sctx.minimum_version = ssl.TLSVersion.TLSv1_2
    if tls_version is not None:
        sctx.minimum_version = tls_version
        sctx.maximum_version = tls_version
    sctx.load_cert_chain(str(cert_path), str(key_path))

    cctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    cctx.minimum_version = ssl.TLSVersion.TLSv1_2
    if tls_version is not None:
        cctx.minimum_version = tls_version
        cctx.maximum_version = tls_version
    cctx.check_hostname = False
    cctx.verify_mode = ssl.CERT_NONE
    return sctx, cctx, inner_fp


class RelayServerTest(unittest.TestCase):
    def setUp(self) -> None:
        self._td_obj = tempfile.TemporaryDirectory()
        self.td = pathlib.Path(self._td_obj.name)
        self.cfg_dir = self.td / "cfg"
        self.enroll_path = self.td / "enroll.json"
        relay_mod.init_config(
            self.cfg_dir,
            bind="127.0.0.1",
            port=0,
            host="127.0.0.1",
            out_enrollment=self.enroll_path,
        )
        self.enroll = json.loads(self.enroll_path.read_text(encoding="utf-8"))
        self.gw_id: str = self.enroll["gatewayId"]
        self.gw_secret: str = self.enroll["gatewaySecret"]
        self.fp: str = self.enroll["fingerprint"]

    def tearDown(self) -> None:
        self._td_obj.cleanup()

    def _create_inproc_server(
        self,
        *,
        limits: relay_mod.RelayLimits | None = None,
        on_record_tap=None,
    ) -> relay_mod.RelayServer:
        cfg = json.loads((self.cfg_dir / "config.json").read_text(encoding="utf-8"))
        return relay_mod.RelayServer(
            bind="127.0.0.1",
            port=0,
            cert_file=self.cfg_dir / cfg["certFile"],
            key_file=self.cfg_dir / cfg["keyFile"],
            gateways=cfg["gateways"],
            expected_fingerprint=cfg["fingerprint"],
            limits=limits,
            on_record_tap=on_record_tap,
        )

    async def _connect_control(
        self, port: int
    ) -> tuple[asyncio.StreamReader, asyncio.StreamWriter]:
        r, w, nonce = await open_outer(
            "127.0.0.1", port, self.fp, alpn=[relay_mod.ALPN_PROTOCOL]
        )
        await send_auth(w, "CONTROL", self.gw_id, "control", self.gw_secret, nonce, self.fp)
        reply = await read_line_str(r)
        self.assertEqual(reply, "AR1 OK CONTROL\n")
        return r, w

    async def _open_pool(
        self, port: int
    ) -> tuple[asyncio.StreamReader, asyncio.StreamWriter]:
        r, w, nonce = await open_outer(
            "127.0.0.1", port, self.fp, alpn=[relay_mod.ALPN_PROTOCOL]
        )
        await send_auth(w, "POOL", self.gw_id, "pool", self.gw_secret, nonce, self.fp)
        reply = await read_line_str(r)
        self.assertEqual(reply, "AR1 OK POOL\n")
        return r, w

    async def _open_paired_stream(
        self,
        port: int,
        ctl_r: asyncio.StreamReader,
        role: str,
        subject_id: str,
        subject_secret: str,
    ) -> tuple[
        tuple[asyncio.StreamReader, asyncio.StreamWriter],
        tuple[asyncio.StreamReader, asyncio.StreamWriter],
    ]:
        cr, cw, c_nonce = await open_outer(
            "127.0.0.1", port, self.fp, alpn=[relay_mod.ALPN_PROTOCOL]
        )
        await send_auth(cw, role, self.gw_id, subject_id, subject_secret, c_nonce, self.fp)

        open_line = await read_line_str(ctl_r)
        parts = open_line.rstrip("\n").split(" ")
        self.assertEqual(len(parts), 4, open_line)
        self.assertEqual(parts[0], "OPEN")
        stream_id, kind, sub = parts[1], parts[2], parts[3]
        self.assertEqual(kind, role)
        self.assertEqual(sub, subject_id)

        ar, aw, a_nonce = await open_outer(
            "127.0.0.1", port, self.fp, alpn=[relay_mod.ALPN_PROTOCOL]
        )
        await send_auth(aw, "ACCEPT", self.gw_id, stream_id, self.gw_secret, a_nonce, self.fp)

        c_ok, a_ok = await asyncio.gather(read_line_str(cr), read_line_str(ar))
        self.assertEqual(c_ok, "AR1 OK STREAM\n")
        self.assertEqual(a_ok, "AR1 OK STREAM\n")
        return (cr, cw), (ar, aw)

    def test_cli_init_config_no_secret_leak_and_subprocess_e2e(self) -> None:
        cli_cfg = self.td / "cli_cfg"
        cli_enroll = self.td / "cli_enroll.json"
        res = subprocess.run(
            [
                sys.executable,
                "-B",
                str(RELAY_DIR / "server.py"),
                "--init-config",
                str(cli_cfg),
                "--port",
                "0",
                "--bind",
                "127.0.0.1",
                "--out-enrollment",
                str(cli_enroll),
            ],
            capture_output=True,
            text=True,
            check=True,
        )
        enroll = json.loads(cli_enroll.read_text(encoding="utf-8"))
        cfg_text = (cli_cfg / "config.json").read_text(encoding="utf-8")
        cfg = json.loads(cfg_text)

        # Raw secret must NEVER appear in stdout, stderr, or config.json
        self.assertNotIn(enroll["gatewaySecret"], res.stdout)
        self.assertNotIn(enroll["gatewaySecret"], res.stderr)
        self.assertNotIn(enroll["gatewaySecret"], cfg_text)
        self.assertEqual(len(enroll["gatewaySecret"]), 43)
        self.assertEqual(
            cfg["gateways"][enroll["gatewayId"]],
            relay_mod.derive_key_hex(enroll["gatewaySecret"]),
        )

        # Verify ECDSA P-256 certificate properties via openssl
        cert_info = subprocess.run(
            [
                "openssl",
                "x509",
                "-in",
                str(cli_cfg / "server-cert.pem"),
                "-noout",
                "-text",
            ],
            capture_output=True,
            text=True,
            check=True,
        ).stdout
        self.assertIn("prime256v1", cert_info)

        # Launch server subprocess with --port 0
        proc = subprocess.Popen(
            [
                sys.executable,
                "-B",
                "-u",
                str(RELAY_DIR / "server.py"),
                "--config",
                str(cli_cfg / "config.json"),
                "--port",
                "0",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        try:
            listen_line = proc.stdout.readline().strip()
            parts = listen_line.split(" ")
            self.assertEqual(parts[0], "LISTEN")
            self.assertEqual(parts[1], "127.0.0.1")
            port = int(parts[2])
            self.assertGreater(port, 0)
            self.assertEqual(parts[3], enroll["fingerprint"])

            async def run_check() -> None:
                r, w, nonce = await open_outer(
                    "127.0.0.1", port, enroll["fingerprint"], alpn=[relay_mod.ALPN_PROTOCOL]
                )
                await send_auth(
                    w,
                    "CONTROL",
                    enroll["gatewayId"],
                    "control",
                    enroll["gatewaySecret"],
                    nonce,
                    enroll["fingerprint"],
                )
                self.assertEqual(await read_line_str(r), "AR1 OK CONTROL\n")
                w.write(b"PING 1735520000\n")
                await w.drain()
                self.assertEqual(await read_line_str(r), "PONG 1735520000\n")
                w.close()
                await w.wait_closed()

            asyncio.run(run_check())
        finally:
            proc.terminate()
            out, err = proc.communicate(timeout=5)
            self.assertNotIn(enroll["gatewaySecret"], out)
            self.assertNotIn(enroll["gatewaySecret"], err)

    def test_alpn_negotiation_and_mismatch_rejection(self) -> None:
        async def run() -> None:
            srv = self._create_inproc_server()
            _, port, fp = await srv.start()
            try:
                # 1. Matching ALPN succeeds and selects agentrelay-relay/1
                r, w, _ = await open_outer(
                    "127.0.0.1", port, fp, alpn=[relay_mod.ALPN_PROTOCOL]
                )
                so = w.get_extra_info("ssl_object")
                self.assertEqual(so.selected_alpn_protocol(), relay_mod.ALPN_PROTOCOL)
                self.assertIn(so.version(), ("TLSv1.3", "TLSv1.2"))
                w.close()
                await w.wait_closed()

                # 2. No ALPN offered is allowed
                r2, w2, _ = await open_outer("127.0.0.1", port, fp, alpn=None)
                so2 = w2.get_extra_info("ssl_object")
                self.assertIsNone(so2.selected_alpn_protocol())
                w2.close()
                await w2.wait_closed()

                # 3. Mismatched ALPN MUST be rejected
                for bad_alpn in (["http/1.1"], ["h2"], ["h2", "http/1.1"]):
                    ctx = make_outer_client_ctx(alpn=bad_alpn)
                    with self.assertRaises((ssl.SSLError, ConnectionError, OSError)):
                        await asyncio.wait_for(
                            asyncio.open_connection("127.0.0.1", port, ssl=ctx),
                            timeout=3.0,
                        )

                # 4. Raw non-TLS plaintext TCP on outer port is immediately dropped
                pr, pw = await asyncio.open_connection("127.0.0.1", port)
                pw.write(b"GET / HTTP/1.1\r\nHost: x\r\n\r\n")
                await pw.drain()
                try:
                    resp = await asyncio.wait_for(pr.read(64), timeout=3.0)
                    self.assertEqual(resp, b"")
                except (ConnectionError, OSError):
                    pass
                pw.close()
            finally:
                await srv.stop()

        asyncio.run(run())

    def test_double_tls_e2e_and_zero_plaintext_at_relay(self) -> None:
        async def run() -> None:
            for label, tls_ver in (
                ("tls13", ssl.TLSVersion.TLSv1_3),
                ("tls12", ssl.TLSVersion.TLSv1_2),
            ):
                wire_capture = bytearray()
                srv = self._create_inproc_server(
                    on_record_tap=lambda rec, buf=wire_capture: buf.extend(rec)
                )
                _, port, _ = await srv.start()
                try:
                    ctl_r, ctl_w = await self._connect_control(port)
                    dev_id = secrets.token_hex(16)
                    dev_secret = secrets.token_urlsafe(32)
                    dev_key = relay_mod.derive_key_hex(dev_secret)

                    ctl_w.write(
                        f"SYNC_DEVICES 1\nDEV {dev_id} {dev_key}\nEND_SYNC\n".encode("ascii")
                    )
                    await ctl_w.drain()
                    self.assertEqual(await read_line_str(ctl_r), "ACK\n")

                    (cr, cw), (ar, aw) = await self._open_paired_stream(
                        port, ctl_r, "DEVICE", dev_id, dev_secret
                    )
                    sctx, cctx, inner_fp = make_inner_tls_contexts(
                        self.td, tls_version=tls_ver
                    )
                    inner_client = InnerTlsStream(
                        cr, cw, cctx, server_side=False, server_hostname="agentrelay.local"
                    )
                    inner_gw = InnerTlsStream(ar, aw, sctx, server_side=True)
                    await asyncio.gather(
                        inner_client.do_handshake(), inner_gw.do_handshake()
                    )

                    # Verify pinned inner cert fingerprint
                    peer_der = inner_client.ssl_obj.getpeercert(binary_form=True)
                    self.assertEqual(hashlib.sha256(peer_der).hexdigest(), inner_fp)

                    req_marker = f"CLIENT_SECRET_PAYLOAD_{label}_{secrets.token_hex(8)}".encode()
                    resp_marker = f"GATEWAY_SECRET_PAYLOAD_{label}_{secrets.token_hex(8)}".encode()

                    await inner_client.write_all(req_marker)
                    got_req = await inner_gw.read_exact(len(req_marker))
                    self.assertEqual(got_req, req_marker)

                    await inner_gw.write_all(resp_marker)
                    got_resp = await inner_client.read_exact(len(resp_marker))
                    self.assertEqual(got_resp, resp_marker)

                    # Zero plaintext at the relay!
                    self.assertGreater(len(wire_capture), 100)
                    self.assertNotIn(req_marker, bytes(wire_capture))
                    self.assertNotIn(resp_marker, bytes(wire_capture))

                    # Mutual close propagation
                    await inner_client.close()
                    eof_chunk = await asyncio.wait_for(inner_gw.read(64), timeout=3.0)
                    self.assertEqual(eof_chunk, b"")

                    ctl_w.close()
                finally:
                    await srv.stop()

        asyncio.run(run())

    def test_dynamic_ip_control_takeover(self) -> None:
        async def run() -> None:
            srv = self._create_inproc_server()
            _, port, fp = await srv.start()
            try:
                ctl1_r, ctl1_w = await self._connect_control(port)
                dev_id = secrets.token_hex(16)
                dev_secret = secrets.token_urlsafe(32)
                dev_key = relay_mod.derive_key_hex(dev_secret)
                ctl1_w.write(
                    f"SYNC_DEVICES 1\nDEV {dev_id} {dev_key}\nEND_SYNC\n".encode("ascii")
                )
                await ctl1_w.drain()
                self.assertEqual(await read_line_str(ctl1_r), "ACK\n")

                # Second CONTROL takes over atomically (dynamic PC IP change)
                ctl2_r, ctl2_w = await self._connect_control(port)

                # Prior CONTROL MUST be closed immediately and old grants cleared
                try:
                    old_eof = await asyncio.wait_for(ctl1_r.read(64), timeout=2.0)
                    self.assertEqual(old_eof, b"")
                except (ConnectionError, OSError):
                    pass

                # Before new CONTROL completes SYNC_DEVICES, DEVICE dial gets gateway_offline
                r_pre, w_pre, n_pre = await open_outer("127.0.0.1", port, fp)
                await send_auth(w_pre, "DEVICE", self.gw_id, dev_id, dev_secret, n_pre, fp)
                self.assertEqual(await read_line_str(r_pre), "AR1 ERR gateway_offline\n")
                w_pre.close()

                # Re-sync on new CONTROL; OPEN + ACCEPT works seamlessly
                ctl2_w.write(
                    f"SYNC_DEVICES 1\nDEV {dev_id} {dev_key}\nEND_SYNC\n".encode("ascii")
                )
                await ctl2_w.drain()
                self.assertEqual(await read_line_str(ctl2_r), "ACK\n")

                (cr, cw), (ar, aw) = await self._open_paired_stream(
                    port, ctl2_r, "DEVICE", dev_id, dev_secret
                )
                sctx, cctx, _ = make_inner_tls_contexts(self.td)
                ic = InnerTlsStream(cr, cw, cctx, server_side=False, server_hostname="agentrelay.local")
                ig = InnerTlsStream(ar, aw, sctx, server_side=True)
                await asyncio.gather(ic.do_handshake(), ig.do_handshake())
                await ic.write_all(b"after-takeover")
                self.assertEqual(await ig.read_exact(14), b"after-takeover")
                await ic.close()
                ctl2_w.close()
            finally:
                await srv.stop()

        asyncio.run(run())

    def test_offline_bad_secret_and_unpaired_refusal(self) -> None:
        async def run() -> None:
            srv = self._create_inproc_server()
            _, port, fp = await srv.start()
            try:
                dev_id = secrets.token_hex(16)
                dev_secret = secrets.token_urlsafe(32)

                # 1. DEVICE while CONTROL offline -> gateway_offline
                r, w, nonce = await open_outer("127.0.0.1", port, fp)
                await send_auth(w, "DEVICE", self.gw_id, dev_id, dev_secret, nonce, fp)
                self.assertEqual(await read_line_str(r), "AR1 ERR gateway_offline\n")
                w.close()

                # 2. Unknown gatewayId -> unauthorized
                r, w, nonce = await open_outer("127.0.0.1", port, fp)
                await send_auth(
                    w, "DEVICE", secrets.token_hex(16), dev_id, dev_secret, nonce, fp
                )
                self.assertEqual(await read_line_str(r), "AR1 ERR unauthorized\n")
                w.close()

                # 3. CONTROL wrong secret -> unauthorized
                r, w, nonce = await open_outer("127.0.0.1", port, fp)
                await send_auth(
                    w, "CONTROL", self.gw_id, "control", secrets.token_urlsafe(32), nonce, fp
                )
                self.assertEqual(await read_line_str(r), "AR1 ERR unauthorized\n")
                w.close()

                # Connect valid CONTROL
                ctl_r, ctl_w = await self._connect_control(port)

                # 4a. Before SYNC_DEVICES completes -> gateway_offline (never false unauthorized)
                r, w, nonce = await open_outer("127.0.0.1", port, fp)
                await send_auth(w, "DEVICE", self.gw_id, dev_id, dev_secret, nonce, fp)
                self.assertEqual(await read_line_str(r), "AR1 ERR gateway_offline\n")
                w.close()

                # Complete empty SYNC_DEVICES
                ctl_w.write(b"SYNC_DEVICES 0\nEND_SYNC\n")
                await ctl_w.drain()
                self.assertEqual(await read_line_str(ctl_r), "ACK\n")

                # 4b. Unpaired device after SYNC_DEVICES -> unauthorized
                r, w, nonce = await open_outer("127.0.0.1", port, fp)
                await send_auth(w, "DEVICE", self.gw_id, dev_id, dev_secret, nonce, fp)
                self.assertEqual(await read_line_str(r), "AR1 ERR unauthorized\n")
                w.close()

                # Register device
                ctl_w.write(
                    f"ALLOW_DEVICE {dev_id} {relay_mod.derive_key_hex(dev_secret)}\n".encode(
                        "ascii"
                    )
                )
                await ctl_w.drain()
                self.assertEqual(await read_line_str(ctl_r), "ACK\n")

                # 5. Wrong device secret -> unauthorized
                r, w, nonce = await open_outer("127.0.0.1", port, fp)
                await send_auth(
                    w, "DEVICE", self.gw_id, dev_id, secrets.token_urlsafe(32), nonce, fp
                )
                self.assertEqual(await read_line_str(r), "AR1 ERR unauthorized\n")
                w.close()

                # 6. Wrong relayFingerprint in MAC -> unauthorized
                r, w, nonce = await open_outer("127.0.0.1", port, fp)
                await send_auth(
                    w, "DEVICE", self.gw_id, dev_id, dev_secret, nonce, "0" * 64
                )
                self.assertEqual(await read_line_str(r), "AR1 ERR unauthorized\n")
                w.close()

                # 7. ACCEPT unknown streamId -> not_found
                r, w, nonce = await open_outer("127.0.0.1", port, fp)
                await send_auth(
                    w, "ACCEPT", self.gw_id, secrets.token_hex(16), self.gw_secret, nonce, fp
                )
                self.assertEqual(await read_line_str(r), "AR1 ERR not_found\n")
                w.close()

                ctl_w.close()
            finally:
                await srv.stop()

        asyncio.run(run())

    def test_immediate_mid_stream_revoke_and_sync_removal_teardown(self) -> None:
        async def run() -> None:
            srv = self._create_inproc_server()
            _, port, fp = await srv.start()
            try:
                ctl_r, ctl_w = await self._connect_control(port)
                dev1_id = secrets.token_hex(16)
                dev1_sec = secrets.token_urlsafe(32)
                dev2_id = secrets.token_hex(16)
                dev2_sec = secrets.token_urlsafe(32)

                ctl_w.write(
                    (
                        f"SYNC_DEVICES 2\n"
                        f"DEV {dev1_id} {relay_mod.derive_key_hex(dev1_sec)}\n"
                        f"DEV {dev2_id} {relay_mod.derive_key_hex(dev2_sec)}\n"
                        f"END_SYNC\n"
                    ).encode("ascii")
                )
                await ctl_w.drain()
                self.assertEqual(await read_line_str(ctl_r), "ACK\n")

                # Open live double-TLS tunnel for dev1
                (cr1, cw1), (ar1, aw1) = await self._open_paired_stream(
                    port, ctl_r, "DEVICE", dev1_id, dev1_sec
                )
                sctx, cctx, _ = make_inner_tls_contexts(self.td)
                ic1 = InnerTlsStream(cr1, cw1, cctx, server_side=False, server_hostname="agentrelay.local")
                ig1 = InnerTlsStream(ar1, aw1, sctx, server_side=True)
                await asyncio.gather(ic1.do_handshake(), ig1.do_handshake())
                await ic1.write_all(b"alive1")
                self.assertEqual(await ig1.read_exact(6), b"alive1")

                # Revoke dev1 mid-stream!
                t0 = time.monotonic()
                ctl_w.write(f"REVOKE_DEVICE {dev1_id}\n".encode("ascii"))
                await ctl_w.drain()
                self.assertEqual(await read_line_str(ctl_r), "ACK\n")

                # BOTH ends must immediately drop!
                for stream in (ic1, ig1):
                    try:
                        chunk = await asyncio.wait_for(stream.read(64), timeout=2.0)
                        self.assertEqual(chunk, b"")
                    except (ConnectionError, OSError, ssl.SSLError):
                        pass
                self.assertLess(time.monotonic() - t0, 2.0)

                # Subsequent dial for dev1 MUST return unauthorized
                r, w, nonce = await open_outer("127.0.0.1", port, fp)
                await send_auth(w, "DEVICE", self.gw_id, dev1_id, dev1_sec, nonce, fp)
                self.assertEqual(await read_line_str(r), "AR1 ERR unauthorized\n")
                w.close()

                # Open live double-TLS tunnel for dev2, then remove dev2 via SYNC_DEVICES 0
                (cr2, cw2), (ar2, aw2) = await self._open_paired_stream(
                    port, ctl_r, "DEVICE", dev2_id, dev2_sec
                )
                ic2 = InnerTlsStream(cr2, cw2, cctx, server_side=False, server_hostname="agentrelay.local")
                ig2 = InnerTlsStream(ar2, aw2, sctx, server_side=True)
                await asyncio.gather(ic2.do_handshake(), ig2.do_handshake())
                await ic2.write_all(b"alive2")
                self.assertEqual(await ig2.read_exact(6), b"alive2")

                ctl_w.write(b"SYNC_DEVICES 0\nEND_SYNC\n")
                await ctl_w.drain()
                self.assertEqual(await read_line_str(ctl_r), "ACK\n")

                for stream in (ic2, ig2):
                    try:
                        chunk = await asyncio.wait_for(stream.read(64), timeout=2.0)
                        self.assertEqual(chunk, b"")
                    except (ConnectionError, OSError, ssl.SSLError):
                        pass

                ctl_w.close()
            finally:
                await srv.stop()

        asyncio.run(run())

    def test_pair_ticket_clear_and_max_opens(self) -> None:
        async def run() -> None:
            limits = relay_mod.RelayLimits(pair_max_opens=2, max_pair_streams=4)
            srv = self._create_inproc_server(limits=limits)
            _, port, fp = await srv.start()
            try:
                ctl_r, ctl_w = await self._connect_control(port)
                pair_id = secrets.token_hex(16)
                pair_sec = secrets.token_urlsafe(32)
                ctl_w.write(
                    f"SET_PAIR {pair_id} {relay_mod.derive_key_hex(pair_sec)} 60\n".encode(
                        "ascii"
                    )
                )
                await ctl_w.drain()
                self.assertEqual(await read_line_str(ctl_r), "ACK\n")

                # First PAIR stream works and survives CLEAR_PAIR for in-flight reply
                (cr, cw), (ar, aw) = await self._open_paired_stream(
                    port, ctl_r, "PAIR", pair_id, pair_sec
                )
                sctx, cctx, _ = make_inner_tls_contexts(self.td)
                ic = InnerTlsStream(cr, cw, cctx, server_side=False, server_hostname="agentrelay.local")
                ig = InnerTlsStream(ar, aw, sctx, server_side=True)
                await asyncio.gather(ic.do_handshake(), ig.do_handshake())

                # CLEAR_PAIR prevents NEW opens without killing in-flight pairing response
                ctl_w.write(f"CLEAR_PAIR {pair_id}\n".encode("ascii"))
                await ctl_w.drain()
                self.assertEqual(await read_line_str(ctl_r), "ACK\n")

                await ig.write_all(b"pair-ok-reply")
                self.assertEqual(await ic.read_exact(13), b"pair-ok-reply")
                await ic.close()

                # New PAIR dial after CLEAR_PAIR -> unauthorized
                r, w, nonce = await open_outer("127.0.0.1", port, fp)
                await send_auth(w, "PAIR", self.gw_id, pair_id, pair_sec, nonce, fp)
                self.assertEqual(await read_line_str(r), "AR1 ERR unauthorized\n")
                w.close()

                # Re-set pair ticket with max_opens=2 -> 3rd open returns rate_limited
                ctl_w.write(
                    f"SET_PAIR {pair_id} {relay_mod.derive_key_hex(pair_sec)} 60\n".encode(
                        "ascii"
                    )
                )
                await ctl_w.drain()
                self.assertEqual(await read_line_str(ctl_r), "ACK\n")

                for _ in range(2):
                    (crx, cwx), (arx, awx) = await self._open_paired_stream(
                        port, ctl_r, "PAIR", pair_id, pair_sec
                    )
                    cwx.close()
                    awx.close()

                r3, w3, nonce3 = await open_outer("127.0.0.1", port, fp)
                await send_auth(w3, "PAIR", self.gw_id, pair_id, pair_sec, nonce3, fp)
                self.assertEqual(await read_line_str(r3), "AR1 ERR rate_limited\n")
                w3.close()
                ctl_w.close()
            finally:
                await srv.stop()

        asyncio.run(run())

    def test_plaintext_http_ssh_and_early_bytes_refused(self) -> None:
        async def run() -> None:
            srv = self._create_inproc_server()
            _, port, fp = await srv.start()
            try:
                ctl_r, ctl_w = await self._connect_control(port)
                dev_id = secrets.token_hex(16)
                dev_sec = secrets.token_urlsafe(32)
                ctl_w.write(
                    (
                        f"SYNC_DEVICES 1\n"
                        f"DEV {dev_id} {relay_mod.derive_key_hex(dev_sec)}\n"
                        f"END_SYNC\n"
                    ).encode("ascii")
                )
                await ctl_w.drain()
                self.assertEqual(await read_line_str(ctl_r), "ACK\n")

                # 1. Plaintext HTTP, SSH, wrong handshake type from client -> immediate teardown & zero leakage
                for bad_payload in (
                    b"GET / HTTP/1.1\r\nHost: evil\r\n\r\n",
                    b"SSH-2.0-OpenSSH_9.6\r\n",
                    b"\x16\x03\x03\x00\x05\x02\x00\x00\x01\x00",  # ServerHello instead of ClientHello
                ):
                    (cr, cw), (ar, aw) = await self._open_paired_stream(
                        port, ctl_r, "DEVICE", dev_id, dev_sec
                    )
                    cw.write(bad_payload)
                    await cw.drain()
                    # Gateway side must receive ZERO bytes and close immediately
                    try:
                        gw_seen = await asyncio.wait_for(ar.read(64), timeout=2.0)
                        self.assertEqual(gw_seen, b"")
                    except (ConnectionError, OSError):
                        pass
                    try:
                        cli_seen = await asyncio.wait_for(cr.read(64), timeout=2.0)
                        self.assertEqual(cli_seen, b"")
                    except (ConnectionError, OSError):
                        pass
                    cw.close()
                    aw.close()

                # 2. Plaintext from ACCEPT side -> immediate teardown & zero leakage
                (cr, cw), (ar, aw) = await self._open_paired_stream(
                    port, ctl_r, "DEVICE", dev_id, dev_sec
                )
                aw.write(b"HTTP/1.1 200 OK\r\n\r\n")
                await aw.drain()
                try:
                    cli_seen = await asyncio.wait_for(cr.read(64), timeout=2.0)
                    self.assertEqual(cli_seen, b"")
                except (ConnectionError, OSError):
                    pass
                cw.close()
                aw.close()

                # 3. Early pipelined bytes right after AR1 DEVICE line -> rejected before OPEN!
                r, w, nonce = await open_outer("127.0.0.1", port, fp)
                await send_auth(
                    w,
                    "DEVICE",
                    self.gw_id,
                    dev_id,
                    dev_sec,
                    nonce,
                    fp,
                    extra_bytes=b"\x16\x03\x01\x00\x04\x01\x00\x00\x00",
                )
                try:
                    got = await asyncio.wait_for(r.read(64), timeout=2.0)
                    self.assertEqual(got, b"")
                except (ConnectionError, OSError):
                    pass
                w.close()

                # 4. Early bytes sent while waiting for ACCEPT -> rejected!
                r2, w2, nonce2 = await open_outer("127.0.0.1", port, fp)
                await send_auth(w2, "DEVICE", self.gw_id, dev_id, dev_sec, nonce2, fp)
                open_line = await read_line_str(ctl_r)
                self.assertTrue(open_line.startswith("OPEN "))
                # Client jumps the gun before AR1 OK STREAM
                w2.write(b"\x16")
                await w2.drain()
                try:
                    got2 = await asyncio.wait_for(r2.read(64), timeout=2.0)
                    self.assertEqual(got2, b"")
                except (ConnectionError, OSError):
                    pass
                w2.close()

                ctl_w.close()
            finally:
                await srv.stop()

        asyncio.run(run())

    def test_rate_limit_stream_caps_backpressure_and_idle_timeout(self) -> None:
        async def run() -> None:
            # Part A: Per-IP burst limit & per-device active stream limit
            limits = relay_mod.RelayLimits(
                ip_burst=4.0,
                ip_refill_per_s=0.1,
                max_device_streams=2,
                max_pair_streams=2,
            )
            srv = self._create_inproc_server(limits=limits)
            _, port, fp = await srv.start()
            try:
                ctl_r, ctl_w = await self._connect_control(port)
                dev_id = secrets.token_hex(16)
                dev_sec = secrets.token_urlsafe(32)
                ctl_w.write(
                    (
                        f"SYNC_DEVICES 1\n"
                        f"DEV {dev_id} {relay_mod.derive_key_hex(dev_sec)}\n"
                        f"END_SYNC\n"
                    ).encode("ascii")
                )
                await ctl_w.drain()
                self.assertEqual(await read_line_str(ctl_r), "ACK\n")

                # Open 2 concurrent active streams (hits max_device_streams=2)
                streams = []
                for _ in range(2):
                    streams.append(
                        await self._open_paired_stream(
                            port, ctl_r, "DEVICE", dev_id, dev_sec
                        )
                    )

                # 3rd concurrent stream for same device -> rate_limited
                r3, w3, n3 = await open_outer("127.0.0.1", port, fp)
                await send_auth(w3, "DEVICE", self.gw_id, dev_id, dev_sec, n3, fp)
                self.assertEqual(await read_line_str(r3), "AR1 ERR rate_limited\n")
                w3.close()

                # Close active streams; 4th consumes last IP token, 5th hits per-IP rate_limited
                for (cr, cw), (ar, aw) in streams:
                    cw.close()
                    aw.close()
                await asyncio.sleep(0.1)

                r4, w4, n4 = await open_outer("127.0.0.1", port, fp)
                await send_auth(w4, "DEVICE", self.gw_id, secrets.token_hex(16), dev_sec, n4, fp)
                self.assertEqual(await read_line_str(r4), "AR1 ERR unauthorized\n")
                w4.close()

                r5, w5, n5 = await open_outer("127.0.0.1", port, fp)
                await send_auth(w5, "DEVICE", self.gw_id, dev_id, dev_sec, n5, fp)
                self.assertEqual(await read_line_str(r5), "AR1 ERR rate_limited\n")
                w5.close()
                ctl_w.close()
            finally:
                await srv.stop()

            # Part B: Per-stream token bucket shaping + slow-receiver backpressure + idle timeout
            limits_b = relay_mod.RelayLimits(
                stream_burst_bytes=32 * 1024,
                stream_rate_bytes_per_s=128 * 1024,
                stream_idle_timeout_s=0.8,
            )
            srv_b = self._create_inproc_server(limits=limits_b)
            _, port_b, _ = await srv_b.start()
            try:
                ctl_r, ctl_w = await self._connect_control(port_b)
                dev_id = secrets.token_hex(16)
                dev_sec = secrets.token_urlsafe(32)
                ctl_w.write(
                    f"ALLOW_DEVICE {dev_id} {relay_mod.derive_key_hex(dev_sec)}\n".encode("ascii")
                )
                await ctl_w.drain()
                self.assertEqual(await read_line_str(ctl_r), "ACK\n")

                (cr, cw), (ar, aw) = await self._open_paired_stream(
                    port_b, ctl_r, "DEVICE", dev_id, dev_sec
                )
                sctx, cctx, _ = make_inner_tls_contexts(self.td)
                ic = InnerTlsStream(cr, cw, cctx, server_side=False, server_hostname="agentrelay.local")
                ig = InnerTlsStream(ar, aw, sctx, server_side=True)
                await asyncio.gather(ic.do_handshake(), ig.do_handshake())

                # Send 128 KiB with burst 32 KiB & rate 128 KiB/s -> must pace >= ~0.65s and deliver intact
                payload = secrets.token_bytes(128 * 1024)
                t0 = time.monotonic()

                async def slow_receiver() -> bytes:
                    received = bytearray()
                    while len(received) < len(payload):
                        chunk = await ig.read(8192, timeout=5.0)
                        self.assertTrue(chunk)
                        received.extend(chunk)
                        await asyncio.sleep(0.01)
                    return bytes(received)

                _, got = await asyncio.gather(
                    ic.write_all(payload, timeout=10.0),
                    slow_receiver(),
                )
                elapsed = time.monotonic() - t0
                self.assertEqual(got, payload)
                self.assertGreaterEqual(elapsed, 0.65)

                # Now stay quiet > 0.8s -> idle timeout MUST tear down both sides
                try:
                    eof_c = await asyncio.wait_for(ic.read(64), timeout=2.5)
                    self.assertEqual(eof_c, b"")
                except (ConnectionError, OSError, ssl.SSLError):
                    pass
                try:
                    eof_g = await asyncio.wait_for(ig.read(64), timeout=2.5)
                    self.assertEqual(eof_g, b"")
                except (ConnectionError, OSError, ssl.SSLError):
                    pass

                ctl_w.close()
            finally:
                await srv_b.stop()

        asyncio.run(run())

    def test_global_max_connections_and_pair_stream_cap(self) -> None:
        async def run() -> None:
            # Test global max connections cap
            limits_g = relay_mod.RelayLimits(max_global_conns=2)
            srv_g = self._create_inproc_server(limits=limits_g)
            _, port_g, fp = await srv_g.start()
            try:
                r1, w1, _ = await open_outer("127.0.0.1", port_g, fp)
                r2, w2, _ = await open_outer("127.0.0.1", port_g, fp)
                # 3rd concurrent connection exceeds max_global_conns=2 -> immediately rejected
                with self.assertRaises((ssl.SSLError, ConnectionError, OSError, asyncio.TimeoutError, AssertionError)):
                    r3, w3, _ = await open_outer("127.0.0.1", port_g, fp)
                    w3.close()
                w1.close()
                w2.close()
            finally:
                await srv_g.stop()

            # Test per-pair max active streams cap (default 4, test with 2) & TTL expiry
            limits_p = relay_mod.RelayLimits(max_pair_streams=2, pair_max_opens=8)
            srv_p = self._create_inproc_server(limits=limits_p)
            _, port_p, fp = await srv_p.start()
            try:
                ctl_r, ctl_w = await self._connect_control(port_p)
                pair_id = secrets.token_hex(16)
                pair_sec = secrets.token_urlsafe(32)
                ctl_w.write(
                    f"SET_PAIR {pair_id} {relay_mod.derive_key_hex(pair_sec)} 60\n".encode("ascii")
                )
                await ctl_w.drain()
                self.assertEqual(await read_line_str(ctl_r), "ACK\n")

                active = []
                for _ in range(2):
                    active.append(
                        await self._open_paired_stream(
                            port_p, ctl_r, "PAIR", pair_id, pair_sec
                        )
                    )

                # 3rd concurrent PAIR stream exceeds max_pair_streams=2 -> rate_limited
                r_cap, w_cap, n_cap = await open_outer("127.0.0.1", port_p, fp)
                await send_auth(w_cap, "PAIR", self.gw_id, pair_id, pair_sec, n_cap, fp)
                self.assertEqual(await read_line_str(r_cap), "AR1 ERR rate_limited\n")
                w_cap.close()

                for (_, cw), (_, aw) in active:
                    cw.close()
                    aw.close()

                # Test TTL expiry (clamped min 1s)
                pair2_id = secrets.token_hex(16)
                pair2_sec = secrets.token_urlsafe(32)
                ctl_w.write(
                    f"SET_PAIR {pair2_id} {relay_mod.derive_key_hex(pair2_sec)} 0.2\n".encode("ascii")
                )
                await ctl_w.drain()
                self.assertEqual(await read_line_str(ctl_r), "ACK\n")
                # Immediately valid (clamped up to >=1s), then expires after ~1.1s
                await asyncio.sleep(1.15)
                r_exp, w_exp, n_exp = await open_outer("127.0.0.1", port_p, fp)
                await send_auth(w_exp, "PAIR", self.gw_id, pair2_id, pair2_sec, n_exp, fp)
                self.assertEqual(await read_line_str(r_exp), "AR1 ERR unauthorized\n")
                w_exp.close()
                ctl_w.close()
            finally:
                await srv_p.stop()

        asyncio.run(run())

    def test_pending_pair_and_control_lifecycle_regressions(self) -> None:
        async def run() -> None:
            srv = self._create_inproc_server()
            _, port, fp = await srv.start()
            try:
                ctl_r, ctl_w = await self._connect_control(port)

                # 1. Pending PAIR cancelled by CLEAR_PAIR (never hangs, late ACCEPT rejected)
                pair1_id = secrets.token_hex(16)
                pair1_sec = secrets.token_urlsafe(32)
                ctl_w.write(
                    f"SET_PAIR {pair1_id} {relay_mod.derive_key_hex(pair1_sec)} 30\n".encode("ascii")
                )
                await ctl_w.drain()
                self.assertEqual(await read_line_str(ctl_r), "ACK\n")

                # Also open an ACTIVE spliced PAIR tunnel first to prove CLEAR_PAIR preserves
                # the in-flight first redemption while cancelling the second pending PAIR!
                (act_cr, act_cw), (act_ar, act_aw) = await self._open_paired_stream(
                    port, ctl_r, "PAIR", pair1_id, pair1_sec
                )
                sctx, cctx, _ = make_inner_tls_contexts(self.td)
                act_ic = InnerTlsStream(act_cr, act_cw, cctx, server_side=False, server_hostname="agentrelay.local")
                act_ig = InnerTlsStream(act_ar, act_aw, sctx, server_side=True)
                await asyncio.gather(act_ic.do_handshake(), act_ig.do_handshake())

                # Second PAIR stream stays pending (before ACCEPT)
                pr1, pw1, pn1 = await open_outer("127.0.0.1", port, fp, alpn=[relay_mod.ALPN_PROTOCOL])
                await send_auth(pw1, "PAIR", self.gw_id, pair1_id, pair1_sec, pn1, fp)
                open1 = (await read_line_str(ctl_r)).strip().split(" ")
                self.assertEqual(open1[0], "OPEN")
                self.assertEqual(open1[2], "PAIR")
                sid1 = open1[1]

                ctl_w.write(f"CLEAR_PAIR {pair1_id}\n".encode("ascii"))
                await ctl_w.drain()
                self.assertEqual(await read_line_str(ctl_r), "ACK\n")

                # Pending client immediately receives unauthorized; late ACCEPT gets not_found
                self.assertEqual(await read_line_str(pr1, timeout=1.5), "AR1 ERR unauthorized\n")
                ar1, aw1, an1 = await open_outer("127.0.0.1", port, fp, alpn=[relay_mod.ALPN_PROTOCOL])
                await send_auth(aw1, "ACCEPT", self.gw_id, sid1, self.gw_secret, an1, fp)
                self.assertEqual(await read_line_str(ar1, timeout=1.5), "AR1 ERR not_found\n")
                pw1.close()
                aw1.close()

                # Meanwhile, the active first-redemption PAIR tunnel STILL completes its response!
                await act_ig.write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nok")
                self.assertEqual(
                    await act_ic.read_exact(len(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nok")),
                    b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nok",
                )
                await act_ic.close()

                # 2. Pending PAIR expires before ACCEPT -> immediate unauthorized, late ACCEPT rejected
                pair2_id = secrets.token_hex(16)
                pair2_sec = secrets.token_urlsafe(32)
                ctl_w.write(
                    f"SET_PAIR {pair2_id} {relay_mod.derive_key_hex(pair2_sec)} 1\n".encode("ascii")
                )
                await ctl_w.drain()
                self.assertEqual(await read_line_str(ctl_r), "ACK\n")

                pr2, pw2, pn2 = await open_outer("127.0.0.1", port, fp, alpn=[relay_mod.ALPN_PROTOCOL])
                await send_auth(pw2, "PAIR", self.gw_id, pair2_id, pair2_sec, pn2, fp)
                open2 = (await read_line_str(ctl_r)).strip().split(" ")
                sid2 = open2[1]

                await asyncio.sleep(1.15)
                self.assertEqual(await read_line_str(pr2, timeout=1.5), "AR1 ERR unauthorized\n")
                ar2, aw2, an2 = await open_outer("127.0.0.1", port, fp, alpn=[relay_mod.ALPN_PROTOCOL])
                await send_auth(aw2, "ACCEPT", self.gw_id, sid2, self.gw_secret, an2, fp)
                self.assertEqual(await read_line_str(ar2, timeout=1.5), "AR1 ERR not_found\n")
                pw2.close()
                aw2.close()

                # 3. Pending PAIR cancelled when SET_PAIR replaces ticket for same pairId
                pair3_id = secrets.token_hex(16)
                pair3_sec_a = secrets.token_urlsafe(32)
                pair3_sec_b = secrets.token_urlsafe(32)
                ctl_w.write(
                    f"SET_PAIR {pair3_id} {relay_mod.derive_key_hex(pair3_sec_a)} 30\n".encode("ascii")
                )
                await ctl_w.drain()
                self.assertEqual(await read_line_str(ctl_r), "ACK\n")

                pr3, pw3, pn3 = await open_outer("127.0.0.1", port, fp, alpn=[relay_mod.ALPN_PROTOCOL])
                await send_auth(pw3, "PAIR", self.gw_id, pair3_id, pair3_sec_a, pn3, fp)
                open3 = (await read_line_str(ctl_r)).strip().split(" ")
                sid3 = open3[1]

                # Replace ticket for same pair3_id
                ctl_w.write(
                    f"SET_PAIR {pair3_id} {relay_mod.derive_key_hex(pair3_sec_b)} 30\n".encode("ascii")
                )
                await ctl_w.drain()
                self.assertEqual(await read_line_str(ctl_r), "ACK\n")

                self.assertEqual(await read_line_str(pr3, timeout=1.5), "AR1 ERR unauthorized\n")
                ar3, aw3, an3 = await open_outer("127.0.0.1", port, fp, alpn=[relay_mod.ALPN_PROTOCOL])
                await send_auth(aw3, "ACCEPT", self.gw_id, sid3, self.gw_secret, an3, fp)
                self.assertEqual(await read_line_str(ar3, timeout=1.5), "AR1 ERR not_found\n")
                pw3.close()
                aw3.close()

                # 4. Pending stream cancelled when new CONTROL replaces old CONTROL
                pr4, pw4, pn4 = await open_outer("127.0.0.1", port, fp, alpn=[relay_mod.ALPN_PROTOCOL])
                await send_auth(pw4, "PAIR", self.gw_id, pair3_id, pair3_sec_b, pn4, fp)
                open4 = (await read_line_str(ctl_r)).strip().split(" ")
                sid4 = open4[1]

                ctl2_r, ctl2_w = await self._connect_control(port)
                self.assertEqual(await read_line_str(pr4, timeout=1.5), "AR1 ERR gateway_offline\n")
                ar4, aw4, an4 = await open_outer("127.0.0.1", port, fp, alpn=[relay_mod.ALPN_PROTOCOL])
                await send_auth(aw4, "ACCEPT", self.gw_id, sid4, self.gw_secret, an4, fp)
                self.assertEqual(await read_line_str(ar4, timeout=1.5), "AR1 ERR not_found\n")
                pw4.close()
                aw4.close()
                ctl2_w.close()
                ctl_w.close()
            finally:
                await srv.stop()

        asyncio.run(run())

    def test_control_sync_readiness_gate_and_reconnect_clears_grants(self) -> None:
        async def run() -> None:
            srv = self._create_inproc_server()
            _, port, fp = await srv.start()
            gw = srv.gateways[self.gw_id]
            try:
                dev1_id = secrets.token_hex(16)
                dev1_sec = secrets.token_urlsafe(32)
                dev1_key = relay_mod.derive_key_hex(dev1_sec)
                dev2_id = secrets.token_hex(16)
                dev2_sec = secrets.token_urlsafe(32)

                ctl1_r, ctl1_w = await self._connect_control(port)
                assert gw.control is not None
                self.assertFalse(gw.control.synced)

                # 1. Before SYNC_DEVICES, DEVICE dial gets gateway_offline (NOT unauthorized)
                r, w, nonce = await open_outer("127.0.0.1", port, fp)
                await send_auth(w, "DEVICE", self.gw_id, dev1_id, dev1_sec, nonce, fp)
                self.assertEqual(await read_line_str(r), "AR1 ERR gateway_offline\n")
                w.close()

                # 2. Direct ALLOW_DEVICE before SYNC_DEVICES still works (verifyNode/test_lifecycle)
                ctl1_w.write(f"ALLOW_DEVICE {dev1_id} {dev1_key}\n".encode("ascii"))
                await ctl1_w.drain()
                self.assertEqual(await read_line_str(ctl1_r), "ACK\n")
                self.assertFalse(gw.control.synced)

                (cr0, cw0), (ar0, aw0) = await self._open_paired_stream(
                    port, ctl1_r, "DEVICE", dev1_id, dev1_sec
                )
                cw0.close()
                aw0.close()

                # Explicitly revoking dev1 before SYNC_DEVICES returns unauthorized for dev1,
                # while other unsynced devices still get gateway_offline.
                ctl1_w.write(f"REVOKE_DEVICE {dev1_id}\n".encode("ascii"))
                await ctl1_w.drain()
                self.assertEqual(await read_line_str(ctl1_r), "ACK\n")

                r_rev, w_rev, n_rev = await open_outer("127.0.0.1", port, fp)
                await send_auth(w_rev, "DEVICE", self.gw_id, dev1_id, dev1_sec, n_rev, fp)
                self.assertEqual(await read_line_str(r_rev), "AR1 ERR unauthorized\n")
                w_rev.close()

                r_other, w_other, n_other = await open_outer("127.0.0.1", port, fp)
                await send_auth(w_other, "DEVICE", self.gw_id, dev2_id, dev2_sec, n_other, fp)
                self.assertEqual(await read_line_str(r_other), "AR1 ERR gateway_offline\n")
                w_other.close()

                # 3. Complete SYNC_DEVICES -> synced=True, dev1 allowed, dev2 unauthorized
                ctl1_w.write(
                    f"SYNC_DEVICES 1\nDEV {dev1_id} {dev1_key}\nEND_SYNC\n".encode("ascii")
                )
                await ctl1_w.drain()
                self.assertEqual(await read_line_str(ctl1_r), "ACK\n")
                self.assertTrue(gw.control.synced)

                r_u, w_u, n_u = await open_outer("127.0.0.1", port, fp)
                await send_auth(w_u, "DEVICE", self.gw_id, dev2_id, dev2_sec, n_u, fp)
                self.assertEqual(await read_line_str(r_u), "AR1 ERR unauthorized\n")
                w_u.close()

                # Open an active double-TLS tunnel for dev1 before disconnecting CONTROL
                (cr1, cw1), (ar1, aw1) = await self._open_paired_stream(
                    port, ctl1_r, "DEVICE", dev1_id, dev1_sec
                )
                sctx, cctx, _ = make_inner_tls_contexts(self.td)
                ic1 = InnerTlsStream(cr1, cw1, cctx, server_side=False, server_hostname="agentrelay.local")
                ig1 = InnerTlsStream(ar1, aw1, sctx, server_side=True)
                await asyncio.gather(ic1.do_handshake(), ig1.do_handshake())

                # 4. Closing CONTROL clears gw.device_grants immediately
                ctl1_w.close()
                await ctl1_w.wait_closed()
                for _ in range(50):
                    if gw.control is None:
                        break
                    await asyncio.sleep(0.02)
                self.assertIsNone(gw.control)
                self.assertEqual(gw.device_grants, {})

                # 5. Reconnecting CONTROL starts unsynced with empty grants -> dev1 gets gateway_offline
                ctl2_r, ctl2_w = await self._connect_control(port)
                assert gw.control is not None
                self.assertFalse(gw.control.synced)
                self.assertEqual(gw.device_grants, {})

                r_re, w_re, n_re = await open_outer("127.0.0.1", port, fp)
                await send_auth(w_re, "DEVICE", self.gw_id, dev1_id, dev1_sec, n_re, fp)
                self.assertEqual(await read_line_str(r_re), "AR1 ERR gateway_offline\n")
                w_re.close()

                # 6. SYNC_DEVICES 0 on reconnected CONTROL marks synced, revokes dev1, and tears down stale tunnel
                ctl2_w.write(b"SYNC_DEVICES 0\nEND_SYNC\n")
                await ctl2_w.drain()
                self.assertEqual(await read_line_str(ctl2_r), "ACK\n")
                self.assertTrue(gw.control.synced)

                for stream in (ic1, ig1):
                    try:
                        chunk = await asyncio.wait_for(stream.read(64), timeout=2.0)
                        self.assertEqual(chunk, b"")
                    except (ConnectionError, OSError, ssl.SSLError):
                        pass

                r_after, w_after, n_after = await open_outer("127.0.0.1", port, fp)
                await send_auth(w_after, "DEVICE", self.gw_id, dev1_id, dev1_sec, n_after, fp)
                self.assertEqual(await read_line_str(r_after), "AR1 ERR unauthorized\n")
                w_after.close()
                ctl2_w.close()
            finally:
                await srv.stop()

        asyncio.run(run())

    def test_standby_pool_bind_e2e_and_backward_compat_accept(self) -> None:
        async def run() -> None:
            wire_capture = bytearray()
            srv = self._create_inproc_server(
                on_record_tap=lambda rec: wire_capture.extend(rec)
            )
            _, port, fp = await srv.start()
            gw = srv.gateways[self.gw_id]
            try:
                # 1. POOL while CONTROL offline -> gateway_offline
                r_off, w_off, n_off = await open_outer("127.0.0.1", port, fp)
                await send_auth(w_off, "POOL", self.gw_id, "pool", self.gw_secret, n_off, fp)
                self.assertEqual(await read_line_str(r_off), "AR1 ERR gateway_offline\n")
                w_off.close()

                # 2. POOL auth validation: bad subject_id, unknown gw_id, bad MAC
                r_sub, w_sub, n_sub = await open_outer("127.0.0.1", port, fp)
                await send_auth(w_sub, "POOL", self.gw_id, "wrong", self.gw_secret, n_sub, fp)
                self.assertEqual(await read_line_str(r_sub), "AR1 ERR unauthorized\n")
                w_sub.close()

                r_gw, w_gw, n_gw = await open_outer("127.0.0.1", port, fp)
                await send_auth(w_gw, "POOL", secrets.token_hex(16), "pool", self.gw_secret, n_gw, fp)
                self.assertEqual(await read_line_str(r_gw), "AR1 ERR unauthorized\n")
                w_gw.close()

                r_mac, w_mac, n_mac = await open_outer("127.0.0.1", port, fp)
                await send_auth(w_mac, "POOL", self.gw_id, "pool", secrets.token_urlsafe(32), n_mac, fp)
                self.assertEqual(await read_line_str(r_mac), "AR1 ERR unauthorized\n")
                w_mac.close()

                # Connect CONTROL and sync device
                ctl_r, ctl_w = await self._connect_control(port)
                dev_id = secrets.token_hex(16)
                dev_sec = secrets.token_urlsafe(32)
                ctl_w.write(
                    (
                        f"SYNC_DEVICES 1\n"
                        f"DEV {dev_id} {relay_mod.derive_key_hex(dev_sec)}\n"
                        f"END_SYNC\n"
                    ).encode("ascii")
                )
                await ctl_w.drain()
                self.assertEqual(await read_line_str(ctl_r), "ACK\n")

                # 3. Early pipelined bytes right after AR1 POOL -> abort close, never pooled
                r_pipe, w_pipe, n_pipe = await open_outer("127.0.0.1", port, fp)
                await send_auth(
                    w_pipe,
                    "POOL",
                    self.gw_id,
                    "pool",
                    self.gw_secret,
                    n_pipe,
                    fp,
                    extra_bytes=b"BIND " + b"a" * 32 + b"\n",
                )
                try:
                    got_pipe = await asyncio.wait_for(r_pipe.read(64), timeout=2.0)
                    self.assertEqual(got_pipe, b"")
                except (ConnectionError, OSError):
                    pass
                w_pipe.close()
                self.assertEqual(len(gw.pooled_streams), 0)

                # 4. Malformed BIND and unknown stream_id on pooled stream
                for bad_bind, expected_err in (
                    (b"HELLO\n", "AR1 ERR bad_request\n"),
                    (b"BIND not-a-hex-id\n", "AR1 ERR bad_request\n"),
                    (f"BIND {secrets.token_hex(16)}\r\n".encode("ascii"), "AR1 ERR bad_request\n"),
                    (f"BIND {secrets.token_hex(16)}\n".encode("ascii"), "AR1 ERR not_found\n"),
                ):
                    pr, pw = await self._open_pool(port)
                    self.assertEqual(len(gw.pooled_streams), 1)
                    pw.write(bad_bind)
                    await pw.drain()
                    self.assertEqual(await read_line_str(pr), expected_err)
                    pw.close()
                    for _ in range(30):
                        if len(gw.pooled_streams) == 0:
                            break
                        await asyncio.sleep(0.01)
                    self.assertEqual(len(gw.pooled_streams), 0)

                # 5. Early pipelined bytes after BIND -> abort close
                pr_eb, pw_eb = await self._open_pool(port)
                pw_eb.write(
                    f"BIND {secrets.token_hex(16)}\n".encode("ascii")
                    + b"\x16\x03\x03\x00\x04\x02\x00\x00\x00"
                )
                await pw_eb.drain()
                try:
                    got_eb = await asyncio.wait_for(pr_eb.read(64), timeout=2.0)
                    self.assertEqual(got_eb, b"")
                except (ConnectionError, OSError):
                    pass
                pw_eb.close()

                # 6. Full end-to-end AR1 POOL + BIND double-TLS splice with zero plaintext at relay
                pool_r, pool_w = await self._open_pool(port)
                self.assertEqual(len(gw.pooled_streams), 1)

                cr, cw, c_nonce = await open_outer(
                    "127.0.0.1", port, fp, alpn=[relay_mod.ALPN_PROTOCOL]
                )
                await send_auth(cw, "DEVICE", self.gw_id, dev_id, dev_sec, c_nonce, fp)
                open_parts = (await read_line_str(ctl_r)).strip().split(" ")
                self.assertEqual(open_parts[0], "OPEN")
                stream_id = open_parts[1]
                self.assertEqual(open_parts[2], "DEVICE")
                self.assertEqual(open_parts[3], dev_id)

                pool_w.write(f"BIND {stream_id}\n".encode("ascii"))
                await pool_w.drain()

                c_ok, g_ok = await asyncio.gather(read_line_str(cr), read_line_str(pool_r))
                self.assertEqual(c_ok, "AR1 OK STREAM\n")
                self.assertEqual(g_ok, "AR1 OK STREAM\n")
                self.assertEqual(len(gw.pooled_streams), 0)

                sctx, cctx, inner_fp = make_inner_tls_contexts(self.td)
                ic = InnerTlsStream(cr, cw, cctx, server_side=False, server_hostname="agentrelay.local")
                ig = InnerTlsStream(pool_r, pool_w, sctx, server_side=True)
                await asyncio.gather(ic.do_handshake(), ig.do_handshake())

                peer_der = ic.ssl_obj.getpeercert(binary_form=True)
                self.assertEqual(hashlib.sha256(peer_der).hexdigest(), inner_fp)

                req_msg = f"POOL_BIND_CLIENT_{secrets.token_hex(8)}".encode()
                resp_msg = f"POOL_BIND_GATEWAY_{secrets.token_hex(8)}".encode()
                await ic.write_all(req_msg)
                self.assertEqual(await ig.read_exact(len(req_msg)), req_msg)
                await ig.write_all(resp_msg)
                self.assertEqual(await ic.read_exact(len(resp_msg)), resp_msg)

                self.assertGreater(len(wire_capture), 100)
                self.assertNotIn(req_msg, bytes(wire_capture))
                self.assertNotIn(resp_msg, bytes(wire_capture))

                await ic.close()
                self.assertEqual(await asyncio.wait_for(ig.read(64), timeout=3.0), b"")

                # 7. Classic AR1 ACCEPT remains 100% intact
                (cr2, cw2), (ar2, aw2) = await self._open_paired_stream(
                    port, ctl_r, "DEVICE", dev_id, dev_sec
                )
                ic2 = InnerTlsStream(cr2, cw2, cctx, server_side=False, server_hostname="agentrelay.local")
                ig2 = InnerTlsStream(ar2, aw2, sctx, server_side=True)
                await asyncio.gather(ic2.do_handshake(), ig2.do_handshake())
                await ic2.write_all(b"classic-accept")
                self.assertEqual(await ig2.read_exact(14), b"classic-accept")
                await ic2.close()
                ctl_w.close()
            finally:
                await srv.stop()

        asyncio.run(run())

    def test_pool_cap_idle_timeout_and_control_drop_cleanup(self) -> None:
        async def run() -> None:
            limits = relay_mod.RelayLimits(max_pool_streams=2, pool_idle_timeout_s=0.35)
            srv = self._create_inproc_server(limits=limits)
            _, port, fp = await srv.start()
            gw = srv.gateways[self.gw_id]
            try:
                ctl1_r, ctl1_w = await self._connect_control(port)

                # 1. Pool cap enforcement (max_pool_streams=2)
                p1_r, p1_w = await self._open_pool(port)
                p2_r, p2_w = await self._open_pool(port)
                self.assertEqual(len(gw.pooled_streams), 2)

                r3, w3, n3 = await open_outer("127.0.0.1", port, fp)
                await send_auth(w3, "POOL", self.gw_id, "pool", self.gw_secret, n3, fp)
                self.assertEqual(await read_line_str(r3), "AR1 ERR rate_limited\n")
                w3.close()

                # 2. Idle timeout automatically closes pooled streams and frees capacity
                for pr in (p1_r, p2_r):
                    try:
                        eof = await asyncio.wait_for(pr.read(64), timeout=2.0)
                        self.assertEqual(eof, b"")
                    except (ConnectionError, OSError):
                        pass
                p1_w.close()
                p2_w.close()
                for _ in range(30):
                    if len(gw.pooled_streams) == 0:
                        break
                    await asyncio.sleep(0.02)
                self.assertEqual(len(gw.pooled_streams), 0)

                # 3. CONTROL replacement closes all pooled streams from prior CONTROL
                p3_r, p3_w = await self._open_pool(port)
                p4_r, p4_w = await self._open_pool(port)
                self.assertEqual(len(gw.pooled_streams), 2)

                ctl2_r, ctl2_w = await self._connect_control(port)
                self.assertEqual(len(gw.pooled_streams), 0)
                for pr in (p3_r, p4_r):
                    try:
                        eof = await asyncio.wait_for(pr.read(64), timeout=2.0)
                        self.assertEqual(eof, b"")
                    except (ConnectionError, OSError):
                        pass
                p3_w.close()
                p4_w.close()
                ctl1_w.close()

                # 4. CONTROL disconnect closes all active pooled streams
                p5_r, p5_w = await self._open_pool(port)
                self.assertEqual(len(gw.pooled_streams), 1)
                ctl2_w.close()
                await ctl2_w.wait_closed()
                try:
                    eof = await asyncio.wait_for(p5_r.read(64), timeout=2.0)
                    self.assertEqual(eof, b"")
                except (ConnectionError, OSError):
                    pass
                p5_w.close()
                for _ in range(30):
                    if len(gw.pooled_streams) == 0:
                        break
                    await asyncio.sleep(0.02)
                self.assertEqual(len(gw.pooled_streams), 0)
            finally:
                await srv.stop()

        asyncio.run(run())

    def test_pool_bind_races_clear_pair_and_revoke_device(self) -> None:
        async def run() -> None:
            srv = self._create_inproc_server()
            _, port, fp = await srv.start()
            gw = srv.gateways[self.gw_id]
            try:
                ctl_r, ctl_w = await self._connect_control(port)
                dev_id = secrets.token_hex(16)
                dev_sec = secrets.token_urlsafe(32)
                dev_key = relay_mod.derive_key_hex(dev_sec)
                ctl_w.write(
                    f"SYNC_DEVICES 1\nDEV {dev_id} {dev_key}\nEND_SYNC\n".encode("ascii")
                )
                await ctl_w.drain()
                self.assertEqual(await read_line_str(ctl_r), "ACK\n")

                # 1. CLEAR_PAIR before BIND -> pending client gets unauthorized, BIND gets not_found
                pair1_id = secrets.token_hex(16)
                pair1_sec = secrets.token_urlsafe(32)
                ctl_w.write(
                    f"SET_PAIR {pair1_id} {relay_mod.derive_key_hex(pair1_sec)} 30\n".encode("ascii")
                )
                await ctl_w.drain()
                self.assertEqual(await read_line_str(ctl_r), "ACK\n")

                pool1_r, pool1_w = await self._open_pool(port)
                cr1, cw1, cn1 = await open_outer("127.0.0.1", port, fp)
                await send_auth(cw1, "PAIR", self.gw_id, pair1_id, pair1_sec, cn1, fp)
                sid1 = (await read_line_str(ctl_r)).strip().split(" ")[1]

                ctl_w.write(f"CLEAR_PAIR {pair1_id}\n".encode("ascii"))
                await ctl_w.drain()
                self.assertEqual(await read_line_str(ctl_r), "ACK\n")

                pool1_w.write(f"BIND {sid1}\n".encode("ascii"))
                await pool1_w.drain()
                self.assertEqual(await read_line_str(cr1, timeout=2.0), "AR1 ERR unauthorized\n")
                self.assertEqual(await read_line_str(pool1_r, timeout=2.0), "AR1 ERR not_found\n")
                cw1.close()
                pool1_w.close()

                # 2. Expired PAIR ticket still in gw.pending racing BIND -> BOTH sides rejected with unauthorized
                pair2_id = secrets.token_hex(16)
                pair2_sec = secrets.token_urlsafe(32)
                ctl_w.write(
                    f"SET_PAIR {pair2_id} {relay_mod.derive_key_hex(pair2_sec)} 30\n".encode("ascii")
                )
                await ctl_w.drain()
                self.assertEqual(await read_line_str(ctl_r), "ACK\n")

                pool2_r, pool2_w = await self._open_pool(port)
                cr2, cw2, cn2 = await open_outer("127.0.0.1", port, fp)
                await send_auth(cw2, "PAIR", self.gw_id, pair2_id, pair2_sec, cn2, fp)
                sid2 = (await read_line_str(ctl_r)).strip().split(" ")[1]

                # Force ticket expiry while pending stream is still in gw.pending
                gw.pair_tickets[pair2_id].expires_at = time.monotonic() - 0.1
                pool2_w.write(f"BIND {sid2}\n".encode("ascii"))
                await pool2_w.drain()
                self.assertEqual(await read_line_str(pool2_r, timeout=2.0), "AR1 ERR unauthorized\n")
                self.assertEqual(await read_line_str(cr2, timeout=2.0), "AR1 ERR unauthorized\n")
                cw2.close()
                pool2_w.close()

                # 3. REVOKE_DEVICE before BIND -> client gets unauthorized, BIND gets not_found
                pool3_r, pool3_w = await self._open_pool(port)
                cr3, cw3, cn3 = await open_outer("127.0.0.1", port, fp)
                await send_auth(cw3, "DEVICE", self.gw_id, dev_id, dev_sec, cn3, fp)
                sid3 = (await read_line_str(ctl_r)).strip().split(" ")[1]

                ctl_w.write(f"REVOKE_DEVICE {dev_id}\n".encode("ascii"))
                await ctl_w.drain()
                self.assertEqual(await read_line_str(ctl_r), "ACK\n")

                pool3_w.write(f"BIND {sid3}\n".encode("ascii"))
                await pool3_w.drain()
                self.assertEqual(await read_line_str(cr3, timeout=2.0), "AR1 ERR unauthorized\n")
                self.assertEqual(await read_line_str(pool3_r, timeout=2.0), "AR1 ERR not_found\n")
                cw3.close()
                pool3_w.close()

                # 4. Tight race where grant is removed while pending is still queued before BIND
                ctl_w.write(f"ALLOW_DEVICE {dev_id} {dev_key}\n".encode("ascii"))
                await ctl_w.drain()
                self.assertEqual(await read_line_str(ctl_r), "ACK\n")

                pool4_r, pool4_w = await self._open_pool(port)
                cr4, cw4, cn4 = await open_outer("127.0.0.1", port, fp)
                await send_auth(cw4, "DEVICE", self.gw_id, dev_id, dev_sec, cn4, fp)
                sid4 = (await read_line_str(ctl_r)).strip().split(" ")[1]

                gw.device_grants.pop(dev_id, None)
                pool4_w.write(f"BIND {sid4}\n".encode("ascii"))
                await pool4_w.drain()
                self.assertEqual(await read_line_str(pool4_r, timeout=2.0), "AR1 ERR unauthorized\n")
                self.assertEqual(await read_line_str(cr4, timeout=2.0), "AR1 ERR unauthorized\n")
                cw4.close()
                pool4_w.close()

                ctl_w.close()
            finally:
                await srv.stop()

        asyncio.run(run())

    def test_alpn_three_state_matrix_and_fragmented_client_hello_backoff(self) -> None:
        async def run() -> None:
            srv = self._create_inproc_server()
            _, port, fp = await srv.start()
            try:
                async def do_fragmented_handshake(
                    alpn: list[str] | None,
                ) -> tuple[bool, str | None, bytes]:
                    raw_r, raw_w = await asyncio.open_connection("127.0.0.1", port)
                    try:
                        ctx = make_outer_client_ctx(alpn=alpn)
                        in_bio = ssl.MemoryBIO()
                        out_bio = ssl.MemoryBIO()
                        so = ctx.wrap_bio(in_bio, out_bio, server_side=False)
                        try:
                            so.do_handshake()
                        except ssl.SSLWantReadError:
                            pass
                        ch = out_bio.read()
                        self.assertGreater(len(ch), 40)

                        # Deliver ClientHello in 3 delayed fragments to trigger need_more backoff
                        raw_w.write(ch[:3])
                        await raw_w.drain()
                        await asyncio.sleep(0.03)
                        raw_w.write(ch[3:20])
                        await raw_w.drain()
                        await asyncio.sleep(0.03)
                        raw_w.write(ch[20:])
                        await raw_w.drain()

                        # Continue TLS handshake or capture fatal alert
                        raw_seen = bytearray()
                        deadline = time.monotonic() + 3.0
                        while True:
                            rem = deadline - time.monotonic()
                            if rem <= 0:
                                return (False, None, bytes(raw_seen))
                            chunk = await asyncio.wait_for(raw_r.read(4096), timeout=rem)
                            if not chunk:
                                return (False, None, bytes(raw_seen))
                            raw_seen.extend(chunk)
                            if raw_seen.startswith(relay_mod.TLS_ALERT_NO_APPLICATION_PROTOCOL):
                                return (False, None, bytes(raw_seen))
                            in_bio.write(chunk)
                            try:
                                so.do_handshake()
                                out = out_bio.read()
                                if out:
                                    raw_w.write(out)
                                    await raw_w.drain()
                                return (True, so.selected_alpn_protocol(), bytes(raw_seen))
                            except ssl.SSLWantReadError:
                                out = out_bio.read()
                                if out:
                                    raw_w.write(out)
                                    await raw_w.drain()
                            except ssl.SSLError:
                                return (False, None, bytes(raw_seen))
                    finally:
                        raw_w.close()
                        try:
                            await asyncio.wait_for(raw_w.wait_closed(), timeout=1.0)
                        except Exception:
                            pass

                # 3-state ALPN matrix over fragmented ClientHello:
                # 1. Matching ALPN accepted
                ok1, sel1, _ = await do_fragmented_handshake([relay_mod.ALPN_PROTOCOL])
                self.assertTrue(ok1)
                self.assertEqual(sel1, relay_mod.ALPN_PROTOCOL)

                # 2. No ALPN allowed
                ok2, sel2, _ = await do_fragmented_handshake(None)
                self.assertTrue(ok2)
                self.assertIsNone(sel2)

                # 3. Wrong ALPN rejected with RFC 7301 fatal alert
                ok3, sel3, raw3 = await do_fragmented_handshake(["http/1.1"])
                self.assertFalse(ok3)
                self.assertIsNone(sel3)
                self.assertEqual(raw3, relay_mod.TLS_ALERT_NO_APPLICATION_PROTOCOL)

                # Direct unit check of exponential backoff progression (0.005 -> 0.050) & reset on growth
                class FakePeekSocket:
                    def __init__(self, steps: list[bytes]) -> None:
                        self._steps = list(steps)
                        self._idx = 0

                    def recv(self, _n: int, _flags: int = 0) -> bytes:
                        val = self._steps[min(self._idx, len(self._steps) - 1)]
                        self._idx += 1
                        return val

                # Build a minimal valid no-ALPN ClientHello record
                ch_body = b"\x03\x03" + (b"\x00" * 32) + b"\x00" + b"\x00\x02\x13\x01" + b"\x01\x00"
                hs = b"\x01" + len(ch_body).to_bytes(3, "big") + ch_body
                full_rec = b"\x16\x03\x01" + len(hs).to_bytes(2, "big") + hs

                # Stalled at 3 bytes (6 times), grows to 10 bytes, stalls twice, then full record
                fake_sock = FakePeekSocket(
                    [full_rec[:3]] * 7 + [full_rec[:10]] * 3 + [full_rec]
                )
                sleeps: list[float] = []
                orig_sleep = asyncio.sleep

                async def record_sleep(delay: float) -> None:
                    sleeps.append(round(delay, 4))

                asyncio.sleep = record_sleep  # type: ignore[assignment]
                try:
                    res = await srv._peek_and_check_alpn(fake_sock)  # type: ignore[arg-type]
                finally:
                    asyncio.sleep = orig_sleep  # type: ignore[assignment]

                self.assertTrue(res)
                self.assertEqual(
                    sleeps,
                    [0.005, 0.01, 0.02, 0.04, 0.05, 0.05, 0.005, 0.01],
                )
            finally:
                await srv.stop()

        asyncio.run(run())

    def test_ipv6_dual_stack_bind_policy(self) -> None:
        if not socket.has_ipv6:
            self.skipTest("IPv6 not supported on this platform")

        async def run() -> None:
            cfg = json.loads((self.cfg_dir / "config.json").read_text(encoding="utf-8"))

            # 1. bind="::" sets IPV6_V6ONLY = 0 (dual-stack: accepts both ::1 and 127.0.0.1)
            srv_dual = relay_mod.RelayServer(
                bind="::",
                port=0,
                cert_file=self.cfg_dir / cfg["certFile"],
                key_file=self.cfg_dir / cfg["keyFile"],
                gateways=cfg["gateways"],
                expected_fingerprint=cfg["fingerprint"],
            )
            try:
                _, port_dual, fp = await srv_dual.start()
            except OSError as exc:
                self.skipTest(f"IPv6 bind :: unavailable in environment: {exc}")
                return
            try:
                assert srv_dual._listen_sock is not None
                v6only_dual = srv_dual._listen_sock.getsockopt(
                    socket.IPPROTO_IPV6, socket.IPV6_V6ONLY
                )
                self.assertEqual(v6only_dual, 0)

                # Both IPv4 127.0.0.1 and IPv6 ::1 succeed against the same dual-stack port
                _, w4, _ = await open_outer("127.0.0.1", port_dual, fp, alpn=[relay_mod.ALPN_PROTOCOL])
                w4.close()
                await w4.wait_closed()
                _, w6, _ = await open_outer("::1", port_dual, fp, alpn=[relay_mod.ALPN_PROTOCOL])
                w6.close()
                await w6.wait_closed()
            finally:
                await srv_dual.stop()

            # 2. bind="::1" keeps IPV6_V6ONLY = 1
            srv_v6only = relay_mod.RelayServer(
                bind="::1",
                port=0,
                cert_file=self.cfg_dir / cfg["certFile"],
                key_file=self.cfg_dir / cfg["keyFile"],
                gateways=cfg["gateways"],
                expected_fingerprint=cfg["fingerprint"],
            )
            _, port_v6, fp = await srv_v6only.start()
            try:
                assert srv_v6only._listen_sock is not None
                v6only_loopback = srv_v6only._listen_sock.getsockopt(
                    socket.IPPROTO_IPV6, socket.IPV6_V6ONLY
                )
                self.assertEqual(v6only_loopback, 1)
                _, w6_only, _ = await open_outer("::1", port_v6, fp, alpn=[relay_mod.ALPN_PROTOCOL])
                w6_only.close()
                await w6_only.wait_closed()
            finally:
                await srv_v6only.stop()

        asyncio.run(run())


if __name__ == "__main__":
    unittest.main()
