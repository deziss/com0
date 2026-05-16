// coturn shared-secret credential minter.
//
// coturn supports REST-API-issued time-limited credentials per
// https://github.com/coturn/coturn/blob/master/README.turnserver — the
// username is `<expiry_unix>:<userId>` and the password is HMAC-SHA1 of
// that username keyed by a server-side shared secret.

import crypto from 'node:crypto';

export function mintTurnCredential(userId, sharedSecret, ttlSeconds, uris) {
  const expiry = Math.floor(Date.now() / 1000) + ttlSeconds;
  const username = `${expiry}:${userId}`;
  const password = crypto
    .createHmac('sha1', sharedSecret)
    .update(username)
    .digest('base64');
  return {
    username,
    password,
    ttlSeconds,
    iceServers: uris.map((u) => ({ urls: u, username, credential: password })),
  };
}
