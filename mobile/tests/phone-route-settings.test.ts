import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { routeChoices, phoneRouteHint, type ComputerRoutePolicy, type PhoneRouteMode } from '../src/phone-route-settings';
import { linkFrom } from '../src/ui/agent-lights';
import { LanMismatchNotice, Pairing, Settings } from '../src/ui/Pairing';

const pc: ComputerRoutePolicy = {
  revision: 1,
  lanEnabled: true,
  tailscaleEnabled: true,
  relayEnabled: true,
  preferred: 'tailscale',
};
const actions = {
  reconnect: () => {}, forget: () => {}, busy: false,
  probeLanAddress: async () => {}, setRouteMode: async () => {},
};

function render(mode: PhoneRouteMode, policy: Partial<ComputerRoutePolicy> = {}) {
  const link = linkFrom({
    phase: 'offline',
    name: 'test computer',
    routeMode: mode,
    routePolicy: { ...pc, ...policy },
  });
  return renderToStaticMarkup(createElement(Settings, { link, actions, onBack: () => {} }));
}

test('offline device settings preserve all eight choices and current mode', () => {
  assert.equal(routeChoices.length, 8);
  assert.ok(routeChoices.some(choice => choice.id === 'relay' && choice.label === '仅自建中继'));
  assert.ok(routeChoices.some(choice => choice.id === 'relay-first' && choice.label === '自建中继优先'));
  for (const { id } of routeChoices) {
    const html = render(id);
    assert.match(html, /仅用于这台电脑/);
    assert.match(html, new RegExp('<option value="' + id + '" selected=""'));
    for (const { label } of routeChoices) assert.ok(html.includes(label));
    assert.ok(html.includes(phoneRouteHint(id, pc)));
  }
});

test('disabled LAN or relay routes hide manual IP connection and explain incompatible policies', () => {
  assert.doesNotMatch(render('tailscale'), /验证并连接/);
  assert.doesNotMatch(render('relay'), /验证并连接/);
  assert.doesNotMatch(render('lan', { lanEnabled: false }), /验证并连接/);
  assert.match(render('lan', { lanEnabled: false }), /电脑已关闭局域网/);
  assert.match(render('relay', { relayEnabled: false }), /电脑未开启自建中继/);
  assert.match(render('auto'), /验证并连接/);
  assert.match(phoneRouteHint('follow', pc), /优先连接 Tailscale/);
  assert.match(phoneRouteHint('follow', { ...pc, preferred: 'auto', preferredV2: 'relay' }), /优先连接自建中继/);
  assert.match(phoneRouteHint('relay-first', pc), /优先连接自建中继/);
  assert.match(phoneRouteHint('auto', pc), /自动选择/);
  assert.match(phoneRouteHint('follow'), /智能选路/);
});

test('relay-only and relay-enabled cellular modes never nag the user to open Tailscale', () => {
  const relayPolicy: ComputerRoutePolicy = {
    revision: 2,
    lanEnabled: false,
    tailscaleEnabled: false,
    relayEnabled: true,
    preferred: 'auto',
    preferredV2: 'relay',
  };
  const noticeRelayOnly = renderToStaticMarkup(createElement(LanMismatchNotice, {
    shown: 'offline',
    link: { routeMode: 'relay', routePolicy: relayPolicy, cellularStatus: 'no-vpn' },
    onOpenSettings: () => {},
  }));
  assert.match(noticeRelayOnly, /只通过自建中继连接/);
  assert.doesNotMatch(noticeRelayOnly, /请连接 Tailscale/);

  const settingsRelayOnly = renderToStaticMarkup(createElement(Settings, {
    link: linkFrom({
      phase: 'offline',
      name: 'relay-pc',
      route: '自建中继',
      routeKind: 'relay',
      routeMode: 'relay',
      routePolicy: relayPolicy,
      cellularStatus: 'no-vpn',
    }),
    actions,
    onBack: () => {},
  }));
  assert.doesNotMatch(settingsRelayOnly, /请连接 Tailscale/);
  assert.doesNotMatch(settingsRelayOnly, /验证并连接/);

  const connectedRelay = linkFrom({
    phase: 'connected',
    name: 'relay-pc',
    route: '自建中继',
    routeKind: 'relay',
  });
  assert.equal(connectedRelay.via, '自建中继');

  const pairingHtml = renderToStaticMarkup(createElement(Pairing, {
    actions: { busy: false, scan: () => {}, paste: () => {} },
  }));
  assert.match(pairingHtml, /自建中继/);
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
