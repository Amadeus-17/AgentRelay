import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { routeChoices, phoneRouteHint, type PhoneRouteMode } from '../src/phone-route-settings';
import { linkFrom } from '../src/ui/agent-lights';
import { LanMismatchNotice, Settings } from '../src/ui/Pairing';

const pc = { revision: 1, lanEnabled: true, tailscaleEnabled: true, preferred: 'tailscale' } as const;
const actions = {
  reconnect: () => {}, forget: () => {}, busy: false,
  probeLanAddress: async () => {}, setRouteMode: async () => {},
};

function render(mode: PhoneRouteMode, lanEnabled = true) {
  const link = linkFrom({
    phase: 'offline', name: 'test computer', routeMode: mode, routePolicy: { ...pc, lanEnabled },
  });
  return renderToStaticMarkup(createElement(Settings, { link, actions, onBack: () => {} }));
}

test('offline device settings preserve all six choices and current mode', () => {
  assert.equal(routeChoices.length, 6);
  for (const { id } of routeChoices) {
    const html = render(id);
    assert.match(html, /仅用于这台电脑/);
    assert.match(html, new RegExp('<option value="' + id + '" selected=""'));
    for (const { label } of routeChoices) assert.ok(html.includes(label));
    assert.ok(html.includes(phoneRouteHint(id, pc)));
  }
});

test('disabled LAN routes hide manual IP connection and explain incompatible policies', () => {
  assert.doesNotMatch(render('tailscale'), /验证并连接/);
  assert.doesNotMatch(render('lan', false), /验证并连接/);
  assert.match(render('lan', false), /电脑已关闭局域网/);
  assert.match(render('auto'), /验证并连接/);
  assert.match(phoneRouteHint('follow', pc), /优先连接 Tailscale/);
  assert.match(phoneRouteHint('auto', pc), /自动选择/);
  assert.match(phoneRouteHint('follow'), /智能选路/);
});

test('strict offline routes expose settings even without a subnet mismatch', () => {
  const html = renderToStaticMarkup(createElement(LanMismatchNotice, {
    shown: 'offline', link: { routeMode: 'lan' }, onOpenSettings: () => {},
  }));
  assert.match(html, /去设置连接/);
  assert.doesNotMatch(html, /可以通过 Tailscale/);
});

test('stale addresses offer rescan but an explicit pause retains the pairing', () => {
  assert.match(render('follow'), /重新扫码可更新地址/);
  for (const accessNotice of ['paused', 'readonly'] as const) {
    const link = linkFrom({ phase: 'offline', name: 'fixture', routeMode: 'lan', routePolicy: pc, accessNotice });
    const html = renderToStaticMarkup(createElement(Settings, { link, actions, onBack: () => {} }));
    assert.match(html, /电脑的设备管理/);
    assert.doesNotMatch(html, /重新扫码可更新地址/);
  }
});
