import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { computeAgentAvailability, linkFrom } from '../src/ui/agent-lights';
import { LanMismatchNotice, lanMismatchDetailText, lanMismatchNoticeText, Settings } from '../src/ui/Pairing';

test('computeAgentAvailability returns false for all 3 agents when offline even with sticky agCanList and cached rows', () => {
  const stickyPopulated = {
    codexRows: [{ id: 'codex-1' }],
    agRows: [{ id: 'ag-1' }, { id: 'ag-2' }],
    claudeRows: [{ id: 'claude-1' }],
    agIncompatible: false,
    agCanList: true,
    claudeCanList: true,
  };

  assert.deepEqual(computeAgentAvailability('offline', stickyPopulated), {
    codex: false,
    antigravity: false,
    claude: false,
  });

  // Pairing/restoring states must also never leave any agent highlighted.
  assert.deepEqual(computeAgentAvailability('restoring', stickyPopulated), {
    codex: false,
    antigravity: false,
    claude: false,
  });
  assert.deepEqual(computeAgentAvailability('unpaired', stickyPopulated), {
    codex: false,
    antigravity: false,
    claude: false,
  });
});

test('computeAgentAvailability returns true appropriately for connected, reconnecting, and connecting with cached rows', () => {
  const emptyCaches = {
    codexRows: [],
    agRows: [],
    claudeRows: [],
    agIncompatible: false,
    agCanList: true,
    claudeCanList: true,
  };

  for (const activeDisplay of ['connected', 'reconnecting'] as const) {
    assert.deepEqual(computeAgentAvailability(activeDisplay, emptyCaches), {
      codex: true,
      antigravity: true,
      claude: true,
    });
    assert.deepEqual(
      computeAgentAvailability(activeDisplay, {
        ...emptyCaches,
        agIncompatible: true,
        claudeCanList: false,
      }),
      {
        codex: true,
        antigravity: false,
        claude: false,
      },
    );
    assert.deepEqual(
      computeAgentAvailability(activeDisplay, {
        ...emptyCaches,
        agCanList: false,
      }),
      {
        codex: true,
        antigravity: false,
        claude: true,
      },
    );
  }

  // Cold start ('connecting'): only highlights providers that already have cached rows (and list capability).
  assert.deepEqual(computeAgentAvailability('connecting', emptyCaches), {
    codex: false,
    antigravity: false,
    claude: false,
  });
  assert.deepEqual(
    computeAgentAvailability('connecting', {
      codexRows: [{ id: 'codex-1' }],
      agRows: [{ id: 'ag-1' }],
      claudeRows: [{ id: 'claude-1' }],
      agIncompatible: false,
      agCanList: true,
      claudeCanList: true,
    }),
    {
      codex: true,
      antigravity: true,
      claude: true,
    },
  );
  assert.deepEqual(
    computeAgentAvailability('connecting', {
      codexRows: [{ id: 'codex-1' }],
      agRows: [{ id: 'ag-1' }],
      claudeRows: [],
      agIncompatible: true,
      agCanList: true,
      claudeCanList: true,
    }),
    {
      codex: true,
      antigravity: false,
      claude: false,
    },
  );
});

test('linkFrom projects subnet-mismatch diagnostics alongside route metadata', () => {
  assert.deepEqual(
    linkFrom({
      phase: 'offline',
      name: 'QL',
      route: 'lan',
      needsLanPairing: false,
      lanMismatch: true,
      phoneIp: '10.181.65.42',
      savedLanHosts: ['192.168.1.100', '192.168.50.12'],
    }),
    {
      phase: 'offline',
      computer: 'QL',
      via: '局域网',
      needsLanPairing: false,
      lanMismatch: true,
      phoneIp: '10.181.65.42',
      savedLanHosts: ['192.168.1.100', '192.168.50.12'],
    },
  );
});

test('Workbench LanMismatchNotice renders only when offline with lanMismatch and formats phoneIp fallback', () => {
  assert.equal(
    lanMismatchNoticeText('10.181.65.42'),
    '当前 Wi-Fi（10.181.65.42）与上次保存的电脑局域网地址不一致。打开 Tailscale 或前往设置输入电脑局域网 IP 即可直连。',
  );
  assert.equal(
    lanMismatchNoticeText(undefined),
    '当前 Wi-Fi（新网段）与上次保存的电脑局域网地址不一致。打开 Tailscale 或前往设置输入电脑局域网 IP 即可直连。',
  );

  for (const hiddenCase of [
    { shown: 'connected' as const, lanMismatch: true },
    { shown: 'reconnecting' as const, lanMismatch: true },
    { shown: 'connecting' as const, lanMismatch: true },
    { shown: 'offline' as const, lanMismatch: false },
    { shown: 'offline' as const, lanMismatch: undefined },
  ]) {
    const html = renderToStaticMarkup(
      createElement(LanMismatchNotice, {
        shown: hiddenCase.shown,
        link: { lanMismatch: hiddenCase.lanMismatch, phoneIp: '10.181.65.42' },
        onOpenSettings: () => {},
      }),
    );
    assert.equal(html, '');
  }

  const visibleHtml = renderToStaticMarkup(
    createElement(LanMismatchNotice, {
      shown: 'offline',
      link: { lanMismatch: true, phoneIp: '10.181.65.42' },
      onOpenSettings: () => {},
    }),
  );
  assert.match(visibleHtml, /当前 Wi-Fi（10\.181\.65\.42）与上次保存的电脑局域网地址不一致。/);
  assert.match(visibleHtml, />去设置连接<svg/);
});

test('a cellular lease is never presented as a mismatched Wi-Fi address', () => {
  for (const cellularStatus of ['vpn', 'no-vpn', 'no-route'] as const) {
    const link = linkFrom({ phase: 'offline', cellularStatus, lanMismatch: true, phoneIp: '10.25.36.156' });
    const html = renderToStaticMarkup(createElement(LanMismatchNotice, {
      shown: 'offline', link, onOpenSettings: () => {},
    }));
    assert.match(html, /Tailscale/);
    assert.doesNotMatch(html, /当前 Wi-Fi|10\.25\.36\.156/);
    assert.equal(renderToStaticMarkup(createElement(LanMismatchNotice, {
      shown: 'connected', link, onOpenSettings: () => {},
    })), '');
  }
});

test('Settings auto-opens direct LAN IP probe section on lanMismatch and keeps collapsible helper when normal', () => {
  const actions = {
    busy: false,
    reconnect: () => {},
    forget: () => {},
    probeLanAddress: async () => {},
  };

  const mismatchHtml = renderToStaticMarkup(
    createElement(Settings, {
      link: {
        phase: 'offline',
        computer: 'QL',
        lanMismatch: true,
        phoneIp: '10.181.65.42',
        savedLanHosts: ['192.168.1.100', '192.168.50.12'],
      },
      actions,
      onBack: () => {},
    }),
  );
  assert.match(mismatchHtml, /<details class="dd-lan-probe" open=""/);
  assert.match(mismatchHtml, /局域网直连（同 Wi-Fi）/);
  assert.ok(mismatchHtml.includes(lanMismatchDetailText('10.181.65.42', ['192.168.1.100', '192.168.50.12'])));
  assert.match(mismatchHtml, /192\.168\.1\.100、192\.168\.50\.12/);
  assert.match(mismatchHtml, /inputMode="decimal"|inputmode="decimal"/i);
  assert.match(mismatchHtml, /placeholder="电脑局域网 IP，如 10\.181\.65\.171"/);
  assert.match(mismatchHtml, /disabled=""[^>]*>验证并连接<\/button>/);
  assert.match(mismatchHtml, /仅校验已配对电脑的证书指纹，无需重新扫码。/);

  const normalHtml = renderToStaticMarkup(
    createElement(Settings, {
      link: {
        phase: 'connected',
        computer: 'QL',
        via: 'Tailscale',
      },
      actions,
      onBack: () => {},
    }),
  );
  assert.match(normalHtml, /<details class="dd-lan-probe"><summary>/);
  assert.doesNotMatch(normalHtml, /dd-lan-probe-mismatch/);
});
