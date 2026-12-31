// Android message notifications (#335).
// Run: node --test tools/ghub-notify.test.mjs
// The rules are proven in tools/ghub-notify-rules.ts. The Kotlin functions in
// NotifyRules.kt are run by android/app/src/test/.../NotifyRulesTest.kt (needs
// the Android SDK); here the proven functions are exercised and the Kotlin
// source is checked to follow them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { cursorNext, notifyDecision, summaryCollapsed } from './ghub-notify-rules.ts';

const root = new URL('../android/app/src/', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');
const kotlin = (name) => read(`main/java/com/anima/gardenhub/${name}.kt`);

test('NOTIFY-1: only an unseen incoming message in an unmuted conversation of a paired, enabled device notifies', () => {
  for (let bits = 0; bits < 32; bits += 1) {
    const [enabled, paired, incoming, newer, muted] = [bits & 1, (bits >> 1) & 1, (bits >> 2) & 1, (bits >> 3) & 1, (bits >> 4) & 1];
    const expected = enabled && paired && incoming && newer && !muted ? 1 : 0;
    assert.equal(notifyDecision(enabled, paired, incoming, newer, muted), expected, `bits ${bits}`);
  }
});

test('NOTIFY-2: the cursor never moves back and a backlog is one summary', () => {
  assert.equal(cursorNext(3, 5), 5);
  assert.equal(cursorNext(5, 3), 5);
  assert.equal(cursorNext(5, 5), 5);
  assert.equal(summaryCollapsed(0), 0);
  assert.equal(summaryCollapsed(1), 0);
  assert.equal(summaryCollapsed(2), 1);
  assert.equal(summaryCollapsed(40), 1);
});

test('NOTIFY-3: the Kotlin rule follows the proven functions', () => {
  const rules = kotlin('NotifyRules');
  const decision = rules.slice(rules.indexOf('fun notifyDecision'), rules.indexOf('/** Mirrors `cursorNext`'));
  for (const guard of ['if (!enabled) return false', 'if (!paired) return false', 'if (!incoming) return false', 'if (!newer) return false', 'if (muted) return false']) {
    assert.ok(decision.includes(guard), guard);
  }
  assert.match(rules, /fun summaryCollapsed\(fresh: Int\): Boolean = fresh >= 2/);
  assert.match(rules, /if \(seen > cursor\) seen else cursor/);
  // The cursor is stored before the caller posts anything, a refused credential drops it.
  assert.ok(rules.indexOf('prefs.saveCursor') < rules.indexOf('return Outcome(planned.notify'));
  assert.match(rules, /reply\.status == 401\) \{\s*prefs\.clearCursor\(\)/);
  assert.match(kotlin('NotifyStore'), /\.commit\(\)/, 'the cursor write is synchronous');
});

test('NOTIFY-4: no third-party push service, and the permissions are the ones the feature needs', () => {
  const manifest = read('main/AndroidManifest.xml');
  const gradle = readFileSync(new URL("../build.gradle.kts", root), 'utf8');
  assert.equal(/gms|firebase|fcm|onesignal|pushy|unifiedpush/i.test(manifest + gradle), false);
  for (const permission of ['INTERNET', 'POST_NOTIFICATIONS', 'FOREGROUND_SERVICE', 'FOREGROUND_SERVICE_SPECIAL_USE', 'ACCESS_NETWORK_STATE', 'RECEIVE_BOOT_COMPLETED']) {
    assert.ok(manifest.includes(`android.permission.${permission}"`), permission);
  }
  assert.match(manifest, /<service[^>]*NotifyService[^>]*exported="false"[^>]*specialUse/s);
  assert.equal(manifest.includes('usesCleartextTraffic="true"'), false);
});

test('NOTIFY-5: the service uses the bridge route rule and keeps text off the lock screen by default', () => {
  const service = kotlin('NotifyService');
  assert.match(service, /current\.handle\("GET", "\/api\/hub\/api\/mail\/threads", null\)/);
  assert.match(service, /VISIBILITY_PRIVATE/);
  assert.match(service, /setPublicVersion\(if \(showText\) null else hidden\)/);
  assert.match(service, /areNotificationsEnabled\(\)/);
  assert.match(kotlin('NotifyStore'), /getBoolean\("showText", false\)/);
  assert.match(kotlin('NotifyStore'), /getBoolean\("enabled", false\)/);
});

test('NOTIFY-6: the shell answers the notification routes and the page is byte-identical in the app', () => {
  const activity = kotlin('MainActivity');
  assert.match(activity, /"\/api\/client\/notify"/);
  assert.match(activity, /"\/api\/client\/pending-thread"/);
  assert.match(activity, /POST_NOTIFICATIONS/);
  for (const file of ['index.html', 'client.js', 'client.css']) {
    assert.equal(read(`main/assets/${file}`), readFileSync(new URL(`../../../clients/shared/${file}`, root), 'utf8'), file);
  }
  const page = read('main/assets/client.js');
  assert.match(page, /\/api\/client\/notify/);
  assert.match(page, /Notifications are off: the notification permission was refused\./);
});
