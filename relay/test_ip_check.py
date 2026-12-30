"""Loopback-only integration tests for ip-check.py, Python 3.6+."""
import contextlib
import io
import os
from pathlib import Path
import runpy
import socket
import subprocess
import sys
import unittest

SERVER = Path(__file__).with_name('ip-check.py')
parse = runpy.run_path(str(SERVER))['arguments']


def random_hex(n):
    return os.urandom(n).hex().encode('ascii')


def line(sock):
    result = b''
    while len(result) < 128 and not result.endswith(b'\n'):
        try:
            part = sock.recv(1)
        except (ConnectionResetError, ConnectionAbortedError):
            break
        if not part:
            break
        result += part
    return result


class LoopbackTest(unittest.TestCase):
    def start(self, host='127.0.0.1', *args):
        self.host = host
        self.process = subprocess.Popen(
            [sys.executable, '-B', '-u', str(SERVER), '--bind', host, '--port', '0'] + list(args),
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        self.addCleanup(self.stop)
        startup = self.process.stdout.readline().split()
        self.assertEqual(startup[:2], [b'LISTEN', host.encode('ascii')])
        self.port = int(startup[2])
        self.tag = random_hex(24)

    def stop(self):
        if self.process.poll() is None:
            self.process.terminate()
        self.process.communicate(timeout=3)

    def client(self):
        self.assertIn(self.host, ('127.0.0.1', '::1'))
        client = socket.create_connection((self.host, self.port), timeout=3)
        self.addCleanup(client.close)
        return client

    def join(self):
        desktop = self.client()
        desktop.sendall(b'ARC')
        desktop.sendall(b'HECK1 A ' + self.tag + b'\n')
        self.assertEqual(line(desktop), b'READY\n')
        second = self.client()
        second.sendall(b'ARCHECK1 B ' + self.tag + b'\n')
        self.assertEqual(line(desktop), b'JOIN\n')
        self.assertEqual(line(second), b'JOIN\n')
        return desktop, second

    def complete(self):
        desktop, second = self.join()
        challenge = random_hex(32)
        receipt = random_hex(32).upper()
        desktop.sendall(challenge[:13])
        desktop.sendall(challenge[13:] + b'\n')
        self.assertEqual(line(second), challenge + b'\n')
        second.sendall(receipt + b'\n')
        self.assertEqual(line(desktop), receipt + b'\n')
        for sock in (desktop, second):
            self.assertEqual(line(sock), b'DONE\n')
            self.assertEqual(line(sock), b'')
        self.assertEqual(self.process.wait(timeout=2), 0)
        self.assertEqual(self.process.stdout.read(), b'')
        self.assertEqual(self.process.stderr.read(), b'')

    def test_ipv4_once_no_credential_output(self):
        self.start()
        self.complete()

    @unittest.skipUnless(socket.has_ipv6, 'IPv6 not enabled')
    def test_ipv6_loopback(self):
        try:
            with socket.socket(socket.AF_INET6, socket.SOCK_STREAM) as check:
                check.bind(('::1', 0))
        except OSError:
            self.skipTest('No IPv6 loopback')
        self.start('::1', '--allow', '::1')
        self.complete()

    def test_cli_is_literal_and_bounded_without_binding_any_external_ip(self):
        self.assertEqual(str(parse([]).bind), '127.0.0.1')
        valid = parse(['--bind', '192.0.2.5', '--allow', '192.0.2.6'])
        self.assertEqual(str(valid.allow), '192.0.2.6')
        for argv in (['--bind', '0.0.0.0'], ['--bind', '::'], ['--allow', '0.0.0.0'],
                     ['--bind', '192.0.2.1'], ['--bind', 'example.invalid'],
                     ['--allow', '127.0.0.0/8'], ['--allow', '::1'],
                     ['--ttl', '0'], ['--ttl', '301'], ['--port', '65536'],
                     ['--target', '192.0.2.5']):
            with self.subTest(argv=argv), contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                parse(argv)

    def test_rejects_wrong_source(self):
        self.start('127.0.0.1', '--allow', '127.0.0.2')
        self.assertEqual(line(self.client()), b'')

    def test_rejects_wrong_tag_duplicates_and_out_of_order_clients(self):
        self.start()
        early = self.client()
        early.sendall(b'ARCHECK1 B ' + self.tag + b'\n')
        self.assertEqual(line(early), b'')
        desktop = self.client()
        desktop.sendall(b'ARCHECK1 A ' + self.tag + b'\n')
        self.assertEqual(line(desktop), b'READY\n')
        for payload in (b'A ' + self.tag, b'B ' + random_hex(24), b'B ' + b'X' * 48, b'B ' + random_hex(20)):
            denied = self.client()
            denied.sendall(b'ARCHECK1 ' + payload + b'\n')
            self.assertEqual(line(denied), b'')
        other = self.client()
        other.sendall(b'ARCHECK1 B ' + self.tag + b'\n')
        self.assertEqual(line(other), b'JOIN\n')

    def test_rejects_arbitrary_bytes(self):
        self.start()
        first, second = self.join()
        first.sendall(b'GET / HTTP/1.1\n')
        self.assertEqual(line(second), b'')
        self.assertEqual(self.process.wait(timeout=2), 3)

    def test_rejects_oversize_and_extra_payload(self):
        self.start()
        first, second = self.join()
        first.sendall(random_hex(32) + b'0\n')
        self.assertEqual(line(second), b'')
        self.assertEqual(self.process.wait(timeout=2), 3)

    def test_rejects_premature_reply(self):
        self.start()
        first, second = self.join()
        second.sendall(random_hex(32) + b'\n')
        self.assertEqual(line(first), b'')
        self.assertEqual(self.process.wait(timeout=2), 3)

    def test_limits_incomplete_connections(self):
        self.start()
        pending = [self.client() for _ in range(4)]
        self.assertEqual(line(self.client()), b'')
        self.assertEqual(len(pending), 4)

    def test_waiting_client_cannot_extend_ttl(self):
        self.start('127.0.0.1', '--ttl', '1')
        desktop = self.client()
        desktop.sendall(b'ARCHECK1 A ' + self.tag + b'\n')
        self.assertEqual(line(desktop), b'READY\n')
        self.assertEqual(self.process.wait(timeout=3), 2)
        self.assertEqual(line(desktop), b'')


if __name__ == '__main__':
    unittest.main()
