import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { isNewerUpdate } from '../src/app-update';

const info = { available: true as const, versionCode: 42, versionName: '0.6.24', notes: '',
  publishedAt: new Date().toISOString(), downloadPath: '/api/app/update/apk', size: 100, sha256: 'ab'.repeat(32) };

test('only a strictly higher integer build is installable', () => {
  assert.ok(isNewerUpdate(41, info));
  for (const versionCode of [40, 41, 42.5, Infinity]) {
    assert.equal(isNewerUpdate(41, { ...info, versionCode }), false);
  }
});

test('requires an available release with a lowercase SHA-256', () => {
  for (const sha256 of ['', 'a'.repeat(63), 'A'.repeat(64), 'g'.repeat(64), 'a'.repeat(65)]) {
    assert.equal(isNewerUpdate(41, { ...info, sha256 }), false);
  }
  assert.equal(isNewerUpdate(41, { available: false }), false);
  assert.equal(isNewerUpdate(41, null), false);
});

test('Android update plugin reads live PackageManager version instead of inlined BuildConfig constants', () => {
  const plugin = readFileSync(new URL('../android/app/src/main/java/local/deskduo/app/GatewayClientPlugin.kt', import.meta.url), 'utf8');
  assert.match(plugin, /fun installedAppVersion\(\)/);
  assert.match(plugin, /context\.packageManager\.getPackageInfo\(context\.packageName, 0\)/);
  assert.match(plugin, /PackageInfoCompat\.getLongVersionCode/);
  const getVer = plugin.split('fun getAppVersion(')[1].split('private fun checkSession(')[0];
  const checkUp = plugin.split('fun checkAppUpdate(')[1].split('fun installAppUpdate(')[0];
  assert.doesNotMatch(getVer, /BuildConfig\.VERSION_/);
  assert.doesNotMatch(checkUp, /BuildConfig\.VERSION_/);
});
