import base64
import random
import struct
import zlib

from playwright.sync_api import expect


def sample_png(width):
    def chunk(kind, content):
        return struct.pack('>I', len(content)) + kind + content + struct.pack('>I', zlib.crc32(kind + content))
    rng = random.Random(12)
    pixels = b''.join(b'\0' + rng.randbytes(width * 3) for _ in range(width))
    return (b'\x89PNG\r\n\x1a\n'
            + chunk(b'IHDR', struct.pack('>2I5B', width, width, 8, 2, 0, 0, 0))
            + chunk(b'IDAT', zlib.compress(pixels))
            + chunk(b'IEND', b''))


def test_historical_images(page):
    png = base64.b64encode(sample_png(24)).decode('ascii')
    desktop_path = 'E:/Projects/Review/screenshots/评审 截图.png'
    assistant_path = 'E:/Projects/Review/results/assistant output.png'
    relative_path = 'E:/Projects/Review/results/chart.png'
    retry_path = 'E:/Projects/Review/results/retry.png'
    external_image = 'https://deskduo-image-fixture.invalid/unrelated.png'
    page.evaluate("""([image, desktopPath, assistantPath, relativePath, retryPath, externalImage]) => {
      fixture.historyImageFixture = {
        png: image,
        paths: [desktopPath, assistantPath, relativePath, retryPath],
        reads: [],
        retry: retryPath,
      };
      fixture.historyPage = () => ({items: [
        {turnId:'historical-image-turn', item:{id:'historical-user', type:'userMessage', content:[
          {type:'text',text:'这是电脑之前发的截图'},
          {type:'localImage',path:desktopPath.replaceAll('/', '\\\\')},
          {type:'image',url:`data:image/png;base64,${image}`},
          {type:'image',url:externalImage},
        ]}},
        {turnId:'historical-image-turn', item:{id:'historical-assistant', type:'agentMessage', text:[
          '这是之前生成的图。',
          `![旧回复绝对路径图片](<file:///${encodeURI(assistantPath)}>)`,
          '![旧回复项目内图片](results/chart.png)',
          '![旧回复需重试图片](results/retry.png)',
        ].join('\\n\\n')}},
      ],nextCursor:null,activeTurnId:null});
    }""", [png, desktop_path, assistant_path, relative_path, retry_path, external_image])
    bad_requests = []

    def check_request(request):
        if request.url == external_image or '/api/local-image?' in request.url or '/api/file-preview/' in request.url:
            bad_requests.append(request.url)

    def check_image(image):
        image.scroll_into_view_if_needed()
        page.wait_for_function('img => img.naturalWidth === 24 && img.naturalHeight === 24', arg=image.element_handle())

    page.route(external_image, lambda route: route.abort())
    page.on('request', check_request)
    try:
        page.evaluate("fixture.connect('connected')")
        page.get_by_role('button', name='项目评审记录', exact=False).first.click()
        expect(page.get_by_text('这是电脑之前发的截图', exact=False)).to_be_visible()
        history = page.locator('.dd-chat-scroll')
        user_images = history.locator('.dd-msg-user img')
        expect(user_images).to_have_count(2)
        for image in [user_images.nth(0), user_images.nth(1),
                      history.get_by_role('img', name='旧回复绝对路径图片'),
                      history.get_by_role('img', name='旧回复项目内图片')]:
            check_image(image)

        history.get_by_role('button', name='查看图片：旧回复绝对路径图片').click()
        preview = page.get_by_role('dialog', name='图片预览')
        check_image(preview.get_by_role('img', name='旧回复绝对路径图片'))
        preview.get_by_role('button', name='关闭图片预览').click()
        expect(preview).to_have_count(0)

        history.get_by_role('button', name='图片暂不可用，重试').click()
        check_image(history.get_by_role('img', name='旧回复需重试图片'))
        reads = page.evaluate('fixture.historyImageFixture.reads')
        assert set(item['path'] for item in reads) == {desktop_path, assistant_path, relative_path, retry_path}, reads
        assert all(item['gateway'] == 'http://100.64.0.1:4556' for item in reads), reads
        assert sum(item['path'] == retry_path for item in reads) >= 2, reads
        assert not bad_requests, bad_requests
        assert page.evaluate("fixture.calls.every(c => !['turn/start','turn/steer','thread/queue/add'].includes(c.method))")
    finally:
        page.remove_listener('request', check_request)
        page.unroute(external_image)


def test_image_attachments(page):
    def enter():
        page.get_by_role('button', name='项目评审记录', exact=False).first.click()

    def pick(name, payload):
        page.get_by_role('button', name='添加与本对话设置', exact=True).click()
        with page.expect_file_chooser() as event:
            page.get_by_role('dialog', name='添加与本对话设置').get_by_role('button', name='添加图片', exact=True).click()
        event.value.set_files({'name': name, 'mimeType': 'image/png', 'buffer': payload})
        img = page.get_by_role('img', name=name)
        expect(img).to_be_visible()
        page.wait_for_function('name => [...document.images].some(i => i.alt === name && i.naturalWidth > 0)', arg=name)

    def sent(method):
        page.wait_for_function('m => fixture.calls.some(r => r.method === m)', arg=method)
        return page.evaluate('m => fixture.calls.filter(r => r.method === m).at(-1).params', method)

    def verify(method, name, expected_text=None, data=None):
        msg = sent(method)
        assert msg['threadId'] == 'existing-project'
        inputs = msg['input']
        assert [i['type'] for i in inputs] == (['image'] if expected_text is None else ['text', 'image'])
        if expected_text is not None:
            assert inputs[0]['text'] == expected_text
        raw = base64.b64decode(inputs[-1]['url'].split(',', 1)[1], validate=True)
        assert 0 < len(raw) <= 600 * 1024
        if data:
            assert raw == data
        else:
            assert raw.startswith(b'RIFF') and raw[8:12] == b'WEBP'
        expect(page.get_by_role('img', name=name)).to_have_count(0)
        return msg

    enter()
    page.locator('.dd-composer textarea').fill('')
    photo = sample_png(235)
    assert 65_536 < len(photo) < 600 * 1024
    send = page.get_by_role('button', name='发送', exact=True)
    # Android delivers the chosen file while writes are still suspended by App.pause.
    page.get_by_role('button', name='添加与本对话设置', exact=True).click()
    with page.expect_file_chooser() as chooser:
        page.get_by_role('dialog', name='添加与本对话设置').get_by_role('button', name='添加图片', exact=True).click()
    page.evaluate("fixture.nativeEvent('pause', {})")
    page.evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")
    chooser.value.set_files({'name': '相册返回.png', 'mimeType': 'image/png', 'buffer': photo})
    expect(page.get_by_role('img', name='相册返回.png')).to_be_visible()
    expect(page.get_by_text('请先连接电脑并打开对话。')).to_have_count(0)
    assert not page.evaluate("fixture.calls.some(r => r.method === 'turn/start')")
    page.evaluate("fixture.nativeEvent('resume', {})")
    expect(page.get_by_role('img', name='相册返回.png')).to_be_visible()
    page.get_by_role('button', name='移除图片 相册返回.png').click()
    pick('已选截图.png', photo)
    saved = page.evaluate("""async name => {
      const db = await new Promise((resolve, reject) => {
        const open = indexedDB.open('deskduo-draft-images', 1);
        open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error);
      });
      try {
        return await new Promise((resolve, reject) => {
          const read = db.transaction('images').objectStore('images').getAll();
          read.onsuccess = () => {
            const image = read.result.find(i => i.name === name);
            resolve([image?.mime, image?.bytes?.byteLength, Boolean(image?.blob)]);
          };
          read.onerror = () => reject(read.error);
        });
      } finally { db.close(); }
    }""", '已选截图.png')
    assert saved == ['image/png', len(photo), False], saved
    tiny = sample_png(8)
    page.locator('input[type=file]').set_input_files([
        {'name': f'too-many-{i}.png', 'mimeType': 'image/png', 'buffer': tiny} for i in range(20)
    ])
    expect(page.get_by_role('alert')).to_contain_text('最多')
    expect(page.get_by_role('img', name='已选截图.png')).to_be_visible()
    page.get_by_role('button', name='移除图片 已选截图.png').click()
    expect(send).to_be_disabled()
    pick('已选截图.png', photo)
    page.reload()
    enter()
    expect(page.get_by_role('img', name='已选截图.png')).to_be_visible()
    send.click()
    verify('turn/start', '已选截图.png', data=photo)

    pick('补充图.png', sample_png(512))
    page.locator('.dd-composer textarea').fill('请看补充图')
    page.get_by_role('button', name='立即引导', exact=True).click()
    assert verify('turn/steer', '补充图.png', expected_text='请看补充图')['expectedTurnId'] == 'turn-a'
    pick('排队图.png', photo)
    page.get_by_role('button', name='排队', exact=True).click()
    verify('thread/queue/add', '排队图.png', data=photo)

    page.reload()
    enter()
    page.locator('input[type=file]').set_input_files([
        {'name': f'group-{i}.png', 'mimeType': 'image/png', 'buffer': photo} for i in range(5)
    ])
    expect(page.locator('.dd-draft-image img')).to_have_count(5)
    send.click()
    parts = sent('turn/start')['input']
    assert len(parts) == 5 and all(p['type'] == 'image' for p in parts)
    payload = [base64.b64decode(p['url'].split(',', 1)[1], validate=True) for p in parts]
    assert 65_536 < sum(map(len, payload)) <= 600 * 1024
    expect(page.locator('.dd-draft-image')).to_have_count(0)
    page.reload()
    enter()
    pick('待核对图.png', photo)
    page.locator('.dd-composer textarea').fill('核对这张图')
    page.evaluate("fixture.resumeId='stale-thread'")
    send.click()
    expect(page.get_by_role('alert')).to_contain_text('变化')
    expect(page.get_by_role('img', name='待核对图.png')).to_be_visible()
    assert not page.evaluate("fixture.calls.some(r=>r.method==='turn/start')")
    page.evaluate("fixture.resumeId=fixture.id; fixture.loseOnSend=true")
    send.click()
    page.wait_for_function("() => fixture.calls.some(r=>r.method==='turn/start')")
    page.reload()
    enter()
    expect(page.get_by_role('button', name='我已在电脑上核对')).to_be_visible()
    expect(page.get_by_role('img', name='待核对图.png')).to_be_visible()
    expect(page.locator('.dd-composer textarea')).to_have_value('核对这张图')
    assert not page.evaluate("fixture.calls.some(r=>r.method==='turn/start')")
