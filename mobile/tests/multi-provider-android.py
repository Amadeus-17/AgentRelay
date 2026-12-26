"""Run provider smoke tests in a disposable DeskDuoAGMobQA emulator."""
import argparse
import asyncio
import json
from pathlib import Path
import re
import shlex
import subprocess
from threading import Event, Thread
import time
import xml.etree.ElementTree as ET

from aiohttp import web


APP = 'local.deskduo.app'
AVD = 'DeskDuoAGMobQA'
ADDRESS = '100.127.255.250'
ID = '20000000-0000-4000-8000-000000000001'
SECOND_ID = '20000000-0000-4000-8000-000000000002'
CREATED_ID = '20000000-0000-4000-8000-000000000004'
PROJECT = {'id': '10000000-0000-4000-8000-000000000001', 'name': 'Synthetic'}
EMPTY_PROJECT = {'id': '10000000-0000-4000-8000-000000000002', 'name': 'Project without any chats'}
CODE = 'abcdefghijklmnopqrstuvwxyz123456'
COOKIE = 'deskduo-isolated-provider-cookie'


class Fixture:
    def __init__(self, global_scope=False, creation_scope=False):
        self.started = Event()
        self.loop = asyncio.new_event_loop()
        self.sockets = set()
        self.posts = []
        self.creations = []
        self.project_reads = 0
        self.created_reads = 0
        self.created_visible = False
        self.operations = {}
        self.epoch = 'synthetic-provider-epoch'
        self.sequence = 0
        self.global_scope = global_scope
        self.creation_scope = creation_scope
        self.indexing = global_scope
        self.batch = 0
        self.state = ({'status': 'unknown', 'revision': None, 'nativeRevision': ID, 'canSteer': False}
                      if global_scope else {'status': 'idle', 'revision': 'idle-1', 'canSteer': False})

    async def event(self, kind, values):
        self.sequence += 1
        event = {'type': 'event', 'method': f'provider/antigravity/{kind}', 'provider': 'antigravity',
                 'params': {'provider': 'antigravity', **values}, 'epoch': self.epoch, 'sequence': self.sequence}
        for socket in list(self.sockets):
            if not socket.closed:
                await socket.send_json(event)

    async def running(self):
        self.state = {'status': 'running', 'revision': 'run-1', 'canSteer': True}
        await self.event('conversation/changed', {'conversationId': ID, **self.state, 'historyChanged': False})

    async def idle(self):
        self.state = {'status': 'idle', 'revision': 'idle-1', 'nativeRevision': None, 'canSteer': False}
        await self.event('conversation/changed', {'conversationId': ID, **self.state, 'historyChanged': False})

    async def discover(self, batch, indexing):
        self.batch = batch
        self.indexing = indexing
        await self.event('catalogue/changed', {'indexing': indexing})

    async def receipt(self, index, status):
        receipt = self.operations[self.posts[index]['opId']]
        receipt['status'] = status
        await self.event('operation/changed', receipt)

    async def creation_receipt(self, status):
        receipt = self.operations[self.creations[-1]['opId']]
        receipt['status'] = status
        if status == 'applied':
            receipt['conversationId'] = CREATED_ID
            self.created_visible = True
        await self.event('operation/changed', receipt)
        if self.created_visible:
            await self.event('catalogue/changed', {'indexing': False})

    def background(self, coro):
        return asyncio.run_coroutine_threadsafe(coro, self.loop).result(timeout=5)

    async def route(self, request):
        path = request.path
        if path == '/qa/ready':
            return web.Response(text='QA-DUAL-PROVIDER')
        if path == '/api/app/pair':
            assert (await request.json())['code'] == CODE
            response = web.json_response({'ok': True})
            response.headers['Set-Cookie'] = f'codex_remote_session={COOKIE}; Path=/; Max-Age=604800; HttpOnly; SameSite=Strict'
            return response
        if request.cookies.get('codex_remote_session') != COOKIE:
            raise web.HTTPUnauthorized()
        if path == '/ws':
            socket = web.WebSocketResponse()
            await socket.prepare(request)
            self.sockets.add(socket)
            try:
                async for frame in socket:
                    request = frame.json()
                    if request['type'] == 'sync.resume':
                        await socket.send_json({'type': 'sync.ready', 'epoch': self.epoch, 'sequence': self.sequence, 'resumed': False})
                    if request['type'] == 'rpc':
                        result = {'thread': {'id': ID, 'status': {'type': 'idle'}}} if request['method'] == 'thread/read' else {}
                        await socket.send_json({'type': 'rpc.result', 'id': request['id'], 'result': result})
            finally:
                self.sockets.discard(socket)
            return socket
        if path == '/api/auth/status':
            return web.json_response({'configured': True, 'authenticated': True})
        if path == '/api/threads':
            return web.json_response({'data': [{'id': ID, 'name': 'Codex synthetic', 'updatedAt': 1,
                                               'status': {'type': 'idle'}}], 'nextCursor': None})
        if path == '/api/thread/history':
            assert request.query['threadId'] == ID
            item = {'type': 'agentMessage', 'id': 'same-message-id', 'text': 'Codex own history'}
            return web.json_response({'items': [{'turnId': 'codex-run', 'item': item}],
                                      'nextCursor': None, 'activeTurnId': None})
        if path == '/api/permissions':
            return web.json_response({'defaults': {}})
        if path == '/api/metadata':
            return web.json_response({'data': [], 'nextCursor': None, 'complete': True,
                                      'generation': 'qa', 'fetchedAt': 1})
        prefix = '/api/providers/antigravity'
        provider = {'provider': 'antigravity'}
        if path == prefix + '/status':
            capabilities = {'list': True, 'history': True, 'send': True, 'steer': True, 'stop': False}
            status = {**provider, 'status': 'ready', 'capabilities': capabilities}
            if self.global_scope:
                capabilities['nativeSend'] = True
                status.update(scope='global', indexing=self.indexing)
            if self.creation_scope:
                capabilities['createConversation'] = True
            return web.json_response(status)
        if self.creation_scope and path == prefix + '/projects' and request.method == 'GET':
            self.project_reads += 1
            return web.json_response({**provider, 'data': [PROJECT, EMPTY_PROJECT]})
        if self.creation_scope and path == f"{prefix}/projects/{EMPTY_PROJECT['id']}/conversations" and request.method == 'POST':
            post = await request.json()
            assert set(post) == {'opId', 'text', 'model'}
            assert re.fullmatch(r'[\da-f-]{36}', post['opId']) and post['model'] == 'claude-sonnet-5-5-medium'
            self.creations.append(post)
            receipt = {**provider, 'opId': post['opId'], 'mode': 'create', 'projectId': EMPTY_PROJECT['id'],
                       'conversationId': None, 'status': 'pending'}
            self.operations[post['opId']] = receipt
            return web.json_response(receipt, status=202)
        if path == prefix + '/conversations':
            primary = {'id': ID, 'title': 'Antigravity synthetic', 'project': PROJECT,
                       'updatedAt': '2026-12-02T07:15:00Z', **self.state}
            listing = {**provider, 'data': [primary], 'nextCursor': None}
            if self.global_scope:
                listing['indexing'] = self.indexing
                if self.batch == 0:
                    listing['data'] = []
                elif self.batch >= 2:
                    listing['data'].append({**primary, 'id': SECOND_ID, 'nativeRevision': SECOND_ID,
                                            'title': 'Antigravity second batch'})
            if self.created_visible:
                listing['data'].insert(0, {**primary, 'id': CREATED_ID, 'nativeRevision': CREATED_ID,
                                          'project': EMPTY_PROJECT, 'title': 'Created synthetic AG chat'})
            return web.json_response(listing)
        if self.created_visible and path == f'{prefix}/conversations/{CREATED_ID}/messages':
            self.created_reads += 1
            first = {'id': 'created-user', 'kind': 'user', 'text': self.creations[-1]['text'], 'createdAt': None}
            return web.json_response({**provider, **self.state, 'conversationId': CREATED_ID,
                                      'nativeRevision': CREATED_ID, 'items': [first], 'nextCursor': None})
        if path == f'{prefix}/conversations/{ID}/messages':
            item = {'id': 'same-message-id', 'kind': 'assistant', 'text': 'Antigravity own history', 'createdAt': None}
            return web.json_response({**provider, 'conversationId': ID, **self.state, 'items': [item], 'nextCursor': None})
        if path == f'{prefix}/conversations/{ID}/send':
            post = await request.json()
            assert request.method == 'POST'
            mode = {'unknown': 'native', 'idle': 'idle', 'running': 'steer'}[self.state['status']]
            revision = self.state['nativeRevision'] if mode == 'native' else self.state['revision']
            assert post['mode'] == mode and post['revision'] == revision
            assert set(post) == {'text', 'opId', 'revision', 'mode'}
            self.posts.append(post)
            operation = {**provider, 'opId': post['opId'], 'conversationId': ID, 'mode': post['mode'], 'status': 'pending'}
            self.operations[post['opId']] = operation
            return web.json_response(operation, status=202)
        if path.startswith(prefix + '/operations/'):
            return web.json_response(self.operations[path.rsplit('/', 1)[-1]])
        raise web.HTTPNotFound()

    def serve(self):
        async def start():
            app = web.Application()
            app.router.add_route('*', '/{path:.*}', self.route)
            self.runner = web.AppRunner(app, access_log=None)
            await self.runner.setup()
            site = web.TCPSite(self.runner, '127.0.0.1', 0)
            await site.start()
            self.port = site._server.sockets[0].getsockname()[1]
        asyncio.set_event_loop(self.loop)
        self.loop.run_until_complete(start())
        self.started.set()
        self.loop.run_forever()
        self.loop.run_until_complete(self.runner.cleanup())
        self.loop.close()


class Emulator:
    def __init__(self, adb, port, emulator):
        assert re.fullmatch(r'emulator-\d+', emulator)
        self.command = [str(adb), '-P', str(port), '-s', emulator]
        assert self.adb('emu', 'avd', 'name').splitlines()[0] == AVD, 'Use the dedicated provider test emulator.'

    def adb(self, *args, timeout=18):
        return subprocess.check_output([*self.command, *args], timeout=timeout, stderr=subprocess.STDOUT).decode('utf-8', 'replace').strip()

    def nodes(self):
        raw = self.adb('exec-out', 'uiautomator', 'dump', '/dev/tty')
        return list(ET.fromstring(raw[raw.index('<hierarchy'):raw.index('</hierarchy>') + 12]).iter('node'))

    def label(self, node):
        return node.get('text') or node.get('content-desc') or ''

    def wait(self, predicate, seconds=18):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            try:
                value = predicate()
                if value is not None and value is not False:
                    return value
            except (ValueError, ET.ParseError, subprocess.CalledProcessError):
                pass
            time.sleep(.18)
        raise AssertionError([(self.label(node), node.get('bounds')) for node in self.nodes() if self.label(node)])

    def find(self, label, *, exact=True, last=False):
        def match():
            nodes = self.nodes()
            return next((node for node in (reversed(nodes) if last else nodes) if node.get('enabled') == 'true' and
                         node.get('bounds') != '[0,0][0,0]' and
                         (self.label(node) == label if exact else label in self.label(node))), None)
        return self.wait(match)

    def tap(self, node):
        x, y, right, bottom = map(int, re.findall(r'\d+', node.get('bounds')))
        self.adb('shell', 'input', 'tap', str((x + right) // 2), str((y + bottom) // 2))

    def enter(self, text):
        self.tap(self.wait(lambda: next((node for node in self.nodes() if node.get('class') == 'android.widget.EditText'), None)))
        self.adb('shell', 'input text ' + shlex.quote(text.replace(' ', '%s')))
        if 'mInputShown=true' in self.adb('shell', 'dumpsys', 'input_method'):
            self.adb('shell', 'input', 'keyevent', '4')

    def route(self, port):
        self.adb('root')
        self.adb('wait-for-device', timeout=25)
        assert self.adb('shell', 'id', '-u') == '0'
        self.adb('reverse', f'tcp:{port}', f'tcp:{port}')
        args = ['iptables', '-t', 'nat', '-A', 'OUTPUT', '-d', ADDRESS, '-p', 'tcp', '--dport', str(port), '-j',
                'DNAT', '--to-destination', f'127.0.0.1:{port}']
        self.adb('shell', *args)
        return args


def test(emulator, fixture, apk):
    assert emulator.adb('shell', 'getprop', 'ro.build.version.sdk') == '36'
    assert emulator.adb('shell', 'getconf', 'PAGE_SIZE') == '16384'
    assert 'Success' in emulator.adb('install', '--no-streaming', '-r', str(apk), timeout=60)
    emulator.adb('shell', 'pm', 'clear', APP)
    emulator.adb('shell', 'wm', 'dismiss-keyguard')
    emulator.adb('shell', 'am', 'start', '-W', '-n', APP + '/.MainActivity')
    try:
        emulator.tap(emulator.find('改为粘贴配对信息'))
    except AssertionError:
        emulator.tap(emulator.find('粘贴配对信息', exact=False))
    offer = {'v': 1, 'name': 'Synthetic providers', 'urls': [f'http://{ADDRESS}:{fixture.port}'], 'code': CODE}
    emulator.enter(json.dumps(offer, separators=(',', ':')))
    emulator.tap(emulator.find('配对'))
    if fixture.global_scope:
        emulator.tap(emulator.find('全部对话'))
        emulator.tap(emulator.find('Antigravity'))
        emulator.find('正在发现 Antigravity 对话', exact=False)
        assert not any(emulator.label(n) == '还没有对话' for n in emulator.nodes())
        fixture.background(fixture.discover(1, True))
        emulator.find('Antigravity synthetic', exact=False)
        fixture.background(fixture.discover(2, False))
        emulator.find('Antigravity second batch', exact=False)
    # The open drawer duplicates the workbench's latest row in the accessibility tree.
    emulator.tap(emulator.find('Antigravity synthetic', exact=False, last=fixture.global_scope))
    emulator.find('Antigravity own history')
    assert not any(emulator.label(n) in ('模型', '停止', '推理强度', '模型与推理') for n in emulator.nodes())
    count = 0
    if fixture.global_scope:
        emulator.enter('Synthetic native reply')
        emulator.tap(emulator.find('发送'))
        emulator.wait(lambda: True if len(fixture.posts) == 1 else None)
        assert fixture.posts[0]['mode'] == 'native'
        assert fixture.posts[0]['revision'] == ID
        emulator.find('已提交', exact=False)
        assert not any('已出现在原对话' in emulator.label(n) for n in emulator.nodes())
        fixture.background(fixture.receipt(0, 'accepted'))
        emulator.find('已提交', exact=False)
        assert not any('已出现在原对话' in emulator.label(n) for n in emulator.nodes())
        fixture.background(fixture.receipt(0, 'applied'))
        emulator.find('已出现在原对话', exact=False)
        fixture.background(fixture.idle())
        count = 1
    emulator.enter('Synthetic idle reply')
    emulator.tap(emulator.find('发送'))
    emulator.wait(lambda: True if len(fixture.posts) == count + 1 else None)
    assert fixture.posts[count]['text'] == 'Synthetic idle reply'
    fixture.background(fixture.receipt(count, 'applied'))
    fixture.background(fixture.running())
    emulator.enter('Synthetic same-run steering')
    emulator.tap(emulator.find('下一步引导'))
    emulator.wait(lambda: True if len(fixture.posts) == count + 2 else None)
    assert fixture.posts[count + 1]['text'] == 'Synthetic same-run steering'
    fixture.background(fixture.receipt(count + 1, 'applied'))
    emulator.tap(emulator.find('全部对话'))
    emulator.tap(emulator.find('回到工作台'))
    emulator.tap(emulator.find('Codex 待命', exact=False))
    emulator.tap(emulator.find('Codex synthetic', exact=False))
    emulator.find('Codex own history')
    assert not any('Antigravity own history' in emulator.label(n) for n in emulator.nodes())
    exercised = ', catalogue batches and native send receipt phases' if fixture.global_scope else ''
    print('PASS Android 16/16 KB: real APK auth, overlap ID isolation, idle send and same-run steer' + exercised + ' through the synthetic gateway.')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--adb', type=Path, required=True)
    parser.add_argument('--adb-port', type=int, default=5078)
    parser.add_argument('--emulator', default='emulator-5588')
    parser.add_argument('--apk', type=Path, required=True)
    parser.add_argument('--global-scope', action='store_true')
    args = parser.parse_args()
    emulator = Emulator(args.adb, args.adb_port, args.emulator)
    fixture = Fixture(args.global_scope)
    server = Thread(target=fixture.serve, daemon=True)
    server.start()
    assert fixture.started.wait(8)
    route = emulator.route(fixture.port)
    try:
        test(emulator, fixture, args.apk.resolve())
    finally:
        route[3] = '-D'
        try:
            emulator.adb('shell', *route)
            emulator.adb('reverse', '--remove', f'tcp:{fixture.port}')
        finally:
            fixture.loop.call_soon_threadsafe(fixture.loop.stop)
            server.join(timeout=5)


if __name__ == '__main__':
    main()
