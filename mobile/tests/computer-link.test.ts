import assert from 'node:assert/strict';
import test from 'node:test';
import { computerLink } from '../src/computer-link';

test('old Markdown links keep application routes, query strings and deep links', () => {
  for (const host of ['localhost','127.0.0.1','[::1]']) {
    const url = 'http://' + host + ':8080/?tab=cpu#server/example';
    assert.deepEqual(computerLink(url), { url, port: '8080' });
  }
  assert.equal(computerLink('HTTPS://LOCALHOST:8443#logs')?.url, 'https://localhost:8443/#logs');
});

test('other sites and files keep their old behavior, suspicious loopback links never open', () => {
  for (const url of ['file:///C:/x.pdf', 'https://localhost.example:8080/', 'http://192.168.0.3:9000/', 'C:/docs/help.md']) {
    assert.equal(computerLink(url), null);
  }
  for (const url of ['http://127.0.0.1/', 'http://user@localhost:8000/', 'http://127.1:8080/', 'http://localhost:22/']) {
    assert.equal(computerLink(url)?.url, '');
  }
});
