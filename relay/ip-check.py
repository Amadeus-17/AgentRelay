"""One-shot two-client reachability check. Python 3.6+, standard library only."""
import argparse
import hmac
import ipaddress
import re
import select
import socket
import sys
import time

HELLO = re.compile(br'ARCHECK1 ([AB]) ([0-9a-fA-F]{48})\n')
VALUE = re.compile(br'[0-9a-fA-F]{64}\n')
MAX_PENDING = 4


def address(text):
    if '%' in text or '/' in text:
        raise argparse.ArgumentTypeError('expected a single IP address')
    try:
        ip = ipaddress.ip_address(text)
    except ValueError:
        raise argparse.ArgumentTypeError('expected a single IP address')
    if (ip.is_unspecified or ip.is_multicast or
            (ip.version == 6 and ip.ipv4_mapped is not None) or
            str(ip) == '255.255.255.255'):
        raise argparse.ArgumentTypeError('expected a unicast IP address')
    return ip


def arguments(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--bind', type=address, default='127.0.0.1')
    parser.add_argument('--allow', type=address)
    parser.add_argument('--port', type=int, default=0)
    parser.add_argument('--ttl', type=int, default=90)
    args = parser.parse_args(argv)
    if not 0 <= args.port <= 65535 or not 1 <= args.ttl <= 300:
        parser.error('port must be 0..65535 and ttl must be 1..300 seconds')
    if args.allow is None:
        if not args.bind.is_loopback:
            parser.error('--allow required outside loopback')
        args.allow = address('127.0.0.1' if args.bind.version == 4 else '::1')
    if args.bind.version != args.allow.version:
        parser.error('source and listener must use the same IP family')
    return args


def serve(args):
    family = socket.AF_INET if args.bind.version == 4 else socket.AF_INET6
    listener = socket.socket(family, socket.SOCK_STREAM)
    buffers = {}
    limits = {}
    a = b = tag = None
    end = time.monotonic() + args.ttl
    last, credit = time.monotonic(), 8.0
    phase = 'waiting'

    def drop(conn):
        conn.close()
        buffers.pop(conn, None)
        limits.pop(conn, None)

    def send(conn, line):
        # Each response is at most 65 bytes. Never queue or block on a slow peer.
        if conn.send(line) != len(line):
            raise OSError('short write')

    try:
        if family == socket.AF_INET6:
            listener.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
        listener.bind((str(args.bind), args.port))
        listener.listen(MAX_PENDING)
        listener.setblocking(False)
        print('LISTEN {} {}'.format(args.bind, listener.getsockname()[1]), flush=True)
        while True:
            now = time.monotonic()
            if now >= end:
                return 2
            for conn, until in list(limits.items()):
                if now >= until:
                    if conn in (a, b):
                        return 2
                    drop(conn)
            watch = list(buffers)
            if b is None:
                watch.append(listener)
            ready, _, _ = select.select(watch, [], [], max(0, min([end] + list(limits.values())) - now))
            for conn in ready:
                if time.monotonic() >= end:
                    return 2
                if conn is listener:
                    if b is not None:
                        continue
                    try:
                        candidate, peer = listener.accept()
                    except (BlockingIOError, ConnectionAbortedError):
                        continue
                    now = time.monotonic()
                    credit = min(8.0, credit + (now - last) * 2)
                    last = now
                    if (ipaddress.ip_address(peer[0]) != args.allow or
                            credit < 1 or len(buffers) >= MAX_PENDING):
                        candidate.close()
                        continue
                    credit -= 1
                    candidate.setblocking(False)
                    buffers[candidate] = b''
                    limits[candidate] = now + 3
                    continue
                if conn not in buffers:
                    continue
                if ((conn is a and phase != 'challenge') or
                        (conn is b and phase != 'receipt')):
                    return 3
                try:
                    part = conn.recv(66)
                except BlockingIOError:
                    continue
                except OSError:
                    part = b''
                line = buffers[conn] + part
                invalid = (not part or len(line) > 65 or b'\n' in line[:-1] or
                           (len(line) == 65 and not line.endswith(b'\n')))
                if invalid:
                    if conn in (a, b):
                        return 3
                    drop(conn)
                    continue
                if not line.endswith(b'\n'):
                    buffers[conn] = line
                    continue
                buffers[conn] = b''
                if conn not in (a, b):
                    match = HELLO.fullmatch(line)
                    if match and match.group(1) == b'A' and a is None:
                        a, tag = conn, match.group(2)
                        limits[a] = end
                        send(a, b'READY\n')
                    elif (match and match.group(1) == b'B' and a is not None and b is None
                          and hmac.compare_digest(match.group(2), tag)):
                        b = conn
                        listener.close()
                        phase = 'challenge'
                        for idle in list(buffers):
                            if idle not in (a, b):
                                drop(idle)
                        limits[a] = limits[b] = time.monotonic() + 5
                        send(a, b'JOIN\n')
                        send(b, b'JOIN\n')
                    else:
                        drop(conn)
                    continue
                if not VALUE.fullmatch(line):
                    return 3
                if phase == 'challenge' and conn is a:
                    send(b, line)
                    phase = 'receipt'
                    limits[a] = limits[b] = time.monotonic() + 5
                elif phase == 'receipt' and conn is b:
                    send(a, line)
                    send(a, b'DONE\n')
                    send(b, b'DONE\n')
                    return 0
                else:
                    return 3
    except OSError:
        return 4
    finally:
        listener.close()
        for conn in list(buffers):
            drop(conn)


if __name__ == '__main__':
    sys.exit(serve(arguments()))
