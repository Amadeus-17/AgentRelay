"""Verify historical media in a signed APK against the disposable provider fixture."""

import argparse
import importlib.util
from io import BytesIO
import json
from pathlib import Path
import re
import subprocess
from threading import Thread
from urllib.parse import quote

from aiohttp import web
from PIL import Image


spec = importlib.util.spec_from_file_location('multi_provider_android', Path(__file__).with_name('multi-provider-android.py'))
provider = importlib.util.module_from_spec(spec)
spec.loader.exec_module(provider)

AG_IMAGE = 'E:/Projects/Synthetic/Results/4K 双层 NsSAR 总图.png'
CODEX_IMAGE = 'E:/Projects/Synthetic/Images/之前上传的图.png'
AG_COLOR = (30, 200, 125)
CODEX_COLOR = (153, 50, 232)
IMAGE_LABEL = '4K 双层 NsSAR 系统总图'
DOCUMENTS = {
    'E:/Projects/Synthetic/Reports/汇总报告.md': ('最终报告', '# 汇总\n<b>保持纯文本</b>'),
    'E:/Projects/Synthetic/Reports/recorder.csv': ('统计指标', 'field,value\nsimulated,4'),
    'E:/Projects/Synthetic/Reports/audit.json': ('审计记录', '{"source":"synthetic"}'),
}


def png(color):
    buffer = BytesIO()
    Image.new('RGB', (192, 108), color).save(buffer, format='PNG')
    return buffer.getvalue()


def markdown_link(label, path):
    return f'[{label}](file:///{quote(path, safe=":/")})'


class HistoryMediaFixture(provider.Fixture):
    def __init__(self):
        super().__init__(global_scope=True)
        self.indexing = False
        self.batch = 1
        self.reads = []
        self.denied_reads = []
        self.images = {AG_IMAGE: png(AG_COLOR), CODEX_IMAGE: png(CODEX_COLOR)}

    async def route(self, request):
        path = request.path
        ag_messages = f'/api/providers/antigravity/conversations/{provider.ID}/messages'
        mock_paths = {ag_messages, '/api/thread/history', '/api/local-image', '/api/file-preview'}
        if path not in mock_paths:
            return await super().route(request)
        if request.cookies.get('codex_remote_session') != provider.COOKIE:
            self.denied_reads.append(path)
            raise web.HTTPUnauthorized()
        if path == ag_messages:
            links = ['生成结果 ' + markdown_link(IMAGE_LABEL, AG_IMAGE)]
            links.extend(markdown_link(label, file) for file, (label, _) in DOCUMENTS.items())
            item = {'id': 'same-message-id', 'kind': 'assistant', 'text': '\n\n'.join(links), 'createdAt': None}
            return web.json_response({'provider': 'antigravity', 'conversationId': provider.ID,
                                      **self.state, 'items': [item], 'nextCursor': None})
        if path == '/api/thread/history':
            assert request.query['threadId'] == provider.ID
            item = {'type': 'userMessage', 'id': 'same-message-id', 'content': [
                {'type': 'text', 'text': 'Codex 历史图片标记'},
                {'type': 'localImage', 'path': CODEX_IMAGE.replace('/', '\\')},
            ]}
            return web.json_response({'items': [{'turnId': 'codex-run', 'item': item}], 'nextCursor': None,
                                      'activeTurnId': None})
        assert request.method == 'GET'
        assert set(request.query) == {'path'}
        file = request.query['path']
        accept = request.headers.get('Accept', '')
        self.reads.append((path, file, accept))
        if path == '/api/local-image' and file in self.images:
            assert 'image/png' in accept
            return web.Response(body=self.images[file], content_type='image/png')
        if path == '/api/file-preview' and file in DOCUMENTS:
            assert accept == 'application/json'
            _, text = DOCUMENTS[file]
            name = file.rsplit('/', 1)[1]
            kind = 'markdown' if name.endswith('.md') else 'text'
            return web.json_response({'path': file, 'name': name, 'kind': kind, 'text': text, 'truncated': False})
        raise web.HTTPNotFound()


def frame(emulator):
    return subprocess.check_output([*emulator.command, 'exec-out', 'screencap', '-p'], timeout=8)


def expect_image(emulator, color, evidence, name):
    def visible():
        data = frame(emulator)
        with Image.open(BytesIO(data)) as image:
            pixels = image.convert('RGB').getcolors(1 << 16)
        if pixels and any(count > 1200 and pixel == color for count, pixel in pixels):
            return data
    data = emulator.wait(visible, seconds=8)
    if evidence is not None:
        (evidence / name).write_bytes(data)


def open_history(emulator, agent):
    destination = f'agentrelay://conversation/{agent}/{provider.ID}'
    launch = emulator.adb('shell', 'am', 'start', '-W', '-a', 'android.intent.action.VIEW', '-d', destination,
                          '-p', provider.APP)
    assert 'Status: ok' in launch
    emulator.find('会话 ID ' + provider.ID, exact=False)


def test(emulator, fixture, apk, version, evidence):
    assert emulator.adb('shell', 'getprop', 'ro.build.version.sdk') == '36'
    assert emulator.adb('shell', 'getconf', 'PAGE_SIZE') == '16384'
    assert 'Success' in emulator.adb('install', '--no-streaming', '-r', str(apk), timeout=60)
    version_info = emulator.adb('shell', 'dumpsys', 'package', provider.APP)
    assert re.search(r'^\s*versionName=' + re.escape(version) + r'\s*$', version_info, re.MULTILINE), version
    emulator.adb('shell', 'pm', 'clear', provider.APP)
    emulator.adb('shell', 'wm', 'dismiss-keyguard')
    emulator.adb('shell', 'am', 'start', '-W', '-n', provider.APP + '/.MainActivity')
    emulator.tap(emulator.find('粘贴配对信息', exact=False))
    offer = {'v': 1, 'name': 'Synthetic history media', 'urls': [f'http://{provider.ADDRESS}:{fixture.port}'],
             'code': provider.CODE}
    emulator.enter(json.dumps(offer, separators=(',', ':')))
    emulator.tap(emulator.find('配对'))
    emulator.find('AgentRelay 工作台')

    open_history(emulator, 'antigravity')
    logo = emulator.find(IMAGE_LABEL)
    assert not fixture.reads, 'A Markdown link should fetch only when opened'
    emulator.tap(logo)
    emulator.find('关闭图片预览')
    expect_image(emulator, AG_COLOR, evidence, 'android-antigravity-history-image.png')
    assert [(endpoint, path) for endpoint, path, _ in fixture.reads] == [('/api/local-image', AG_IMAGE)]
    source = emulator.find(IMAGE_LABEL, last=True)
    x1, y1, x2, y2 = map(int, re.findall(r'\d+', source.get('bounds')))
    x, y = (x1 + x2) // 2, (y1 + y2) // 2
    emulator.adb('shell', f'input tap {x} {y}; input tap {x} {y}')
    emulator.find('恢复图片大小')
    expect_image(emulator, AG_COLOR, evidence, 'android-antigravity-double-tap.png')
    emulator.adb('shell', 'input', 'keyevent', '4')
    emulator.find('会话 ID ' + provider.ID, exact=False)
    assert not any(emulator.label(node) == '关闭图片预览' for node in emulator.nodes())
    print('PASS Antigravity PNG file link opened over the authenticated native bridge.', flush=True)

    for path, (label, body) in DOCUMENTS.items():
        emulator.tap(emulator.find(label))
        close = emulator.find('关闭文件预览')
        marker = body.split('\n')[-1]
        emulator.find(marker, exact=False)
        assert fixture.reads[-1][:2] == ('/api/file-preview', path)
        if evidence is not None:
            (evidence / f'android-antigravity-{Path(path).suffix[1:]}-preview.png').write_bytes(frame(emulator))
        emulator.tap(close)
        print(f'PASS Antigravity {Path(path).suffix} text preview used the authenticated native bridge.', flush=True)

    open_history(emulator, 'codex')
    emulator.find('Codex 历史图片标记')
    emulator.tap(emulator.find('查看图片：已发送的图片 1'))
    close_image = emulator.find('关闭图片预览')
    expect_image(emulator, CODEX_COLOR, evidence, 'android-codex-history-image.png')
    emulator.tap(close_image)
    assert fixture.reads[-1][:2] == ('/api/local-image', CODEX_IMAGE)
    assert not fixture.denied_reads and not fixture.posts and not fixture.creations
    print('PASS Codex local history image opened independently with the same conversation and item IDs.', flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--adb', type=Path, required=True)
    parser.add_argument('--adb-port', type=int, default=5078)
    parser.add_argument('--emulator', default='emulator-5588')
    parser.add_argument('--apk', type=Path, required=True)
    parser.add_argument('--version', default='0.6.8')
    parser.add_argument('--evidence', type=Path)
    args = parser.parse_args()
    if args.evidence is not None:
        args.evidence.mkdir(parents=True, exist_ok=True)
    emulator = provider.Emulator(args.adb, args.adb_port, args.emulator)
    fixture = HistoryMediaFixture()
    server = Thread(target=fixture.serve, daemon=True)
    server.start()
    assert fixture.started.wait(8)
    try:
        route = emulator.route(fixture.port)
        try:
            test(emulator, fixture, args.apk.resolve(), args.version, args.evidence)
        finally:
            route[3] = '-D'
            emulator.adb('shell', *route)
            emulator.adb('reverse', '--remove', f'tcp:{fixture.port}')
    finally:
        fixture.loop.call_soon_threadsafe(fixture.loop.stop)
        server.join(timeout=5)


if __name__ == '__main__':
    main()
