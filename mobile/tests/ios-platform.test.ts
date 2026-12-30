import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import capacitorConfig from '../capacitor.config';
import { isNativeMobilePlatform } from '../src/gateway';
import { computeIosKeyboardInset } from '../src/ios-keyboard';

test('isNativeMobilePlatform recognizes ios and android only', () => {
  assert.equal(isNativeMobilePlatform('ios'), true);
  assert.equal(isNativeMobilePlatform('android'), true);
  assert.equal(isNativeMobilePlatform('web'), false);
  assert.equal(isNativeMobilePlatform(''), false);
});

test('computeIosKeyboardInset handles closed, open, offset viewports, and edge cases', () => {
  // Closed keyboard
  assert.equal(computeIosKeyboardInset(844, 844, 0), 0);

  // Open keyboard without viewport offset
  assert.equal(computeIosKeyboardInset(844, 508, 0), 336);

  // Open keyboard with visual viewport scroll offset and fractional pixels
  assert.equal(computeIosKeyboardInset(844, 507.6, 20.2), 316);

  // Edge cases: negative clamping, overflow offset, non-finite values
  assert.equal(computeIosKeyboardInset(844, 900, 0), 0);
  assert.equal(computeIosKeyboardInset(844, 500, 400), 0);
  assert.equal(computeIosKeyboardInset(0, 0, 0), 0);
  assert.equal(computeIosKeyboardInset(Number.NaN, 500, 0), 0);
  assert.equal(computeIosKeyboardInset(844, Number.POSITIVE_INFINITY, 0), 0);
  assert.equal(computeIosKeyboardInset(844, 500, Number.NEGATIVE_INFINITY), 0);
});

test('capacitor.config.ts configures iOS cleanly without MLKit barcode scanner and index.html sets viewport-fit=cover', () => {
  const ios = capacitorConfig.ios;
  assert.ok(ios, 'expected ios configuration in capacitor.config.ts');
  assert.equal(ios.contentInset, 'never');
  assert.equal(ios.scrollEnabled, false);
  assert.equal(ios.preferredContentMode, 'mobile');
  assert.equal(ios.backgroundColor, '#1e222a');
  assert.equal(ios.handleApplicationNotifications, false);
  assert.ok(Array.isArray(ios.includePlugins), 'expected ios.includePlugins array');
  assert.equal(ios.includePlugins.includes('@capacitor-mlkit/barcode-scanning'), false);
  assert.equal(ios.includePlugins.includes('@capacitor/app'), true);
  assert.equal(ios.includePlugins.includes('@capacitor/network'), true);

  const indexHtml = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(indexHtml, /<meta\s+name="viewport"\s+content="[^"]*viewport-fit=cover[^"]*">/);
});
