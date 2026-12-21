const pushText = new TextEncoder();
const webTokens = new Map();

function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function decodePushKey(key) {
  return Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
}

function concatenate(...parts) {
  const bytes = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

async function derivePushBits(input, salt, info, bits) {
  const key = await crypto.subtle.importKey('raw', input, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, bits));
}

export async function encryptWebPush(subscription, payload) {
  const receiver = decodePushKey(subscription.keys.p256dh);
  const receiverKey = await crypto.subtle.importKey('raw', receiver, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const sender = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: receiverKey }, pair.privateKey, 256);
  const info = concatenate(pushText.encode('WebPush: info\0'), receiver, sender);
  const ikm = await derivePushBits(shared, decodePushKey(subscription.keys.auth), info, 256);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const secret = await derivePushBits(ikm, salt, pushText.encode('Content-Encoding: aes128gcm\0'), 128);
  const nonce = await derivePushBits(ikm, salt, pushText.encode('Content-Encoding: nonce\0'), 96);
  const aes = await crypto.subtle.importKey('raw', secret, 'AES-GCM', false, ['encrypt']);
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes,
    concatenate(pushText.encode(payload), Uint8Array.of(2)));
  return concatenate(salt, Uint8Array.of(0, 0, 16, 0, sender.length), sender, new Uint8Array(ciphertext));
}

async function webToken(env, origin) {
  const key = origin + '|' + env.WEB_PUSH_PUBLIC;
  const now = Math.floor(Date.now() / 1000);
  const previous = webTokens.get(key);
  if (previous?.expires > now + 300) return previous.token;
  const signingKey = await crypto.subtle.importKey('jwk', JSON.parse(env.WEB_PUSH_PRIVATE),
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const encode = value => base64url(pushText.encode(JSON.stringify(value)));
  const expires = now + 12 * 60 * 60;
  const input = encode({ typ: 'JWT', alg: 'ES256' }) + '.' + encode({
    aud: origin, exp: expires, sub: 'https://uri-dul-family-n7vwfq.moonlitoatmeal5.chatgpt.site'
  });
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signingKey, pushText.encode(input));
  const token = input + '.' + base64url(new Uint8Array(signature));
  webTokens.set(key, { expires, token });
  return token;
}

export async function sendWebPush(env, subscription, message, reminderDate) {
  if (!env.WEB_PUSH_PRIVATE || !env.WEB_PUSH_PUBLIC) return 503;
  let phase = 'signing';
  try {
    const origin = new URL(subscription.endpoint).origin;
    const token = await webToken(env, origin);
    phase = 'encryption';
    const payload = reminderDate
      ? { title: '나란히 · 기념일', body: message, tag: 'days-' + reminderDate }
      : { title: '나란히', body: message };
    const body = await encryptWebPush(subscription, JSON.stringify(payload));
    phase = 'gateway';
    const res = await fetch(subscription.endpoint, {
      // This Workers runtime supports manual redirects. Treat every 3xx as a failed delivery.
      redirect: 'manual',
      signal: AbortSignal.timeout(6000),
      method: 'POST',
      headers: {
        Authorization: 'vapid t=' + token + ', k=' + env.WEB_PUSH_PUBLIC,
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: '3600',
        Urgency: 'normal'
      },
      body
    });
    if (!res.ok) {
      const payload = await res.json().catch(() => ({}));
      const reason = typeof payload?.reason === 'string' && /^[a-zA-Z0-9_ -]{1,64}$/.test(payload.reason)
        ? payload.reason : 'unknown';
      console.error('Web Push gateway response', res.status, reason);
    }
    return res.status;
  } catch (error) {
    const detail = String(error.message || '').replace(/https?:[^\s"']+/gi, '[주소]').replace(/[A-Za-z0-9_-]{32,}/g, '[값]').slice(0, 180);
    console.error('Web Push delivery failed', phase, error.name, detail);
    return 502;
  }
}

export async function notifyWebPartner(env, subscriptions, kind) {
  const messages = {
    event: '상대가 새 일정을 추가했어요.',
    task: '상대가 새 할 일을 추가했어요.',
    grocery: '상대가 장보기 항목을 추가했어요.'
  };
  if (!subscriptions.length) return 'unregistered';
  const statuses = await Promise.all(subscriptions.map(async subscription => {
    const status = await sendWebPush(env, subscription, messages[kind]);
    if (status >= 400 && status !== 404 && status !== 410) console.error('Web Push endpoint responded', status);
    return status;
  }));
  if (statuses.some(status => status >= 200 && status < 300)) return 'accepted';
  if (statuses.every(status => status === 404 || status === 410)) return 'expired';
  return 'failed';
}
