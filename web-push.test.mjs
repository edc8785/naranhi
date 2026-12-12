import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto';
import { encryptWebPush } from './worker/web-push.mjs';
import { apply, webPushRecipients } from './model.mjs';

test('Web Push payload decrypts as a single RFC 8188 record', async () => {
  const receiver = createECDH('prime256v1');
  const publicKey = receiver.generateKeys();
  const auth = randomBytes(16);
  const subscription = { keys: { p256dh: publicKey.toString('base64url'), auth: auth.toString('base64url') } };
  const message = '{"title":"나란히","body":"테스트"}';
  const record = Buffer.from(await encryptWebPush(subscription, message));
  assert.equal(record.readUInt32BE(16), 4096);
  const keyLength = record[20];
  assert.equal(keyLength, 65);
  const sender = record.subarray(21, 21 + keyLength);
  const salt = record.subarray(0, 16);
  const input = receiver.computeSecret(sender);
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), publicKey, sender]);
  const ikm = hkdfSync('sha256', input, auth, info, 32);
  const key = hkdfSync('sha256', ikm, salt, 'Content-Encoding: aes128gcm\0', 16);
  const nonce = hkdfSync('sha256', ikm, salt, 'Content-Encoding: nonce\0', 12);
  const aes = createDecipheriv('aes-128-gcm', Buffer.from(key), Buffer.from(nonce));
  aes.setAuthTag(record.subarray(-16));
  const decrypted = Buffer.concat([aes.update(record.subarray(21 + keyLength, -16)), aes.final()]);
  assert.equal(decrypted.at(-1), 2);
  assert.equal(decrypted.subarray(0,-1).toString(), message);
});

test('web subscriptions are private and routed to the other member only', () => {
  const rooms = [];
  const owner = apply(rooms, 'create', { name: '나' });
  const partner = apply(rooms, 'join', { name: '상대', invite: owner.invite });
  const subscription = { endpoint: 'https://web.push.apple.com/test', keys: { p256dh: 'A'.repeat(87), auth: 'B'.repeat(22) } };
  assert.throws(() => apply(rooms, 'web-push', { ...subscription, endpoint: 'https://example.com/test' }, partner.token), { status: 400 });
  apply(rooms, 'web-push', subscription, partner.token);
  const item = apply(rooms, 'add', { title: '회의', kind: 'event', date: '2026-12-18' }, owner.token);
  assert.deepEqual(webPushRecipients(rooms, owner.token, item), [subscription]);
  assert.deepEqual(webPushRecipients(rooms, partner.token, item), []);
  assert.throws(() => apply(rooms, 'web-test', { endpoint: subscription.endpoint }, owner.token), { status: 404 });
  assert.ok(!JSON.stringify(apply(rooms, 'state', {}, owner.token)).includes(subscription.endpoint));
});
