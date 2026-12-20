import { createHash, createPublicKey, randomBytes, sign, verify as check } from 'node:crypto';
import { createServer } from 'node:http';
import canonical from 'canonicalize';
import { verifyAuthenticationResponse } from '@simplewebauthn/server';
import { openLedger } from './ghub-owner-relay-store.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const random = () => randomBytes(32).toString('base64url');
const bytes = value => Buffer.from(canonical(value));
const signature = (key, data) => sign(null, bytes(data), key).toString('base64url');
const maxSize = 65536;
const time = () => Math.floor(Date.now() / 1000);

function requireValid(ok) {
  if (!ok) throw Error('unverified');
}
function text(s) {
  requireValid(typeof s === 'string' && s.length && s.length <= 8192 && s.isWellFormed());
  return s;
}
function decode(s) {
  const b = Buffer.from(text(s), 'base64url');
  requireValid(b.toString('base64url') === s);
  return b;
}
function parse(wire) {
  requireValid(typeof wire === 'string' && Buffer.byteLength(wire) <= maxSize);
  const data = JSON.parse(wire);
  requireValid(canonical(data) === wire);
  return data;
}
function exact(obj, keys) {
  requireValid(obj && Object.getPrototypeOf(obj) === Object.prototype &&
    canonical(Object.keys(obj).sort()) === canonical(keys.split(' ').sort()));
}
function actionDigest(action) {
  exact(action, 'domain version executor_id kind parameters');
  requireValid(action.domain === 'ghub.owner-relay.action.v1' && action.version === 1);
  text(action.executor_id);
  text(action.kind);
  requireValid(Object.getPrototypeOf(action.parameters) === Object.prototype);
  return hash(text(canonical(action)));
}
function proofFor(input, token, challenge) {
  return {
    domain: 'ghub.owner-relay.receiver-proof.v1', version: 1,
    audience: token.audience, token_digest: hash(input.token),
    instruction_digest: hash(text(input.instruction)), action_digest: actionDigest(input.action),
    receiver_key_id: text(input.receiver), challenge, expires_at: String(token.expires),
  };
}
function confirmation(proof) {
  return { domain: 'ghub.owner-relay.confirmation.v1', token_digest: proof.token_digest,
    request_digest: hash(bytes(proof)) };
}
function validSignature(key, data, sig) {
  return key?.type === 'public' && key.asymmetricKeyType === 'ed25519' && check(null, bytes(data), key, decode(sig));
}

// Provision only from a protected host. No network enrollment or issuance route.
export function createAuthority({ path, origin, rpID, audience, key, receivers, bootstrap, acceptCredential, now = time }) {
  requireValid(text(path) !== ':memory:' && text(origin) === 'https://' + text(rpID));
  requireValid(key?.type === 'private' && key.asymmetricKeyType === 'ed25519' && receivers?.size);
  text(audience);
  const ledger = openLedger(path);
  const registry = new Map(receivers);
  function approvedOwner(p) {
    const owner = ledger.owner();
    requireValid(owner && now() < p.expires && ledger.pending(p.challenge, hash(bytes(p))));
    requireValid(acceptCredential?.({ id: owner.id, publicKey: owner.public_key, origin, rpID }) === true);
    return owner;
  }
  return {
    confirmation(input) {
      const p = parse(canonical(input));
      const owner = approvedOwner(p);
      return { ...p, origin, action: canonical(p.action), options: {
        challenge: p.challenge, rpId: rpID, userVerification: 'required',
        allowCredentials: [{ type: 'public-key', id: owner.id }],
        timeout: (p.expires - now()) * 1000,
      } };
    },
    close: ledger.close,
    enroll(cap, credential) {
      try {
        requireValid(decode(cap).length === 32 && hash(cap) === bootstrap.digest && now() < bootstrap.expires);
        decode(credential.id);
        decode(credential.publicKey);
        requireValid(acceptCredential?.({ id: credential.id, publicKey: credential.publicKey, origin, rpID }) === true);
        return ledger.enroll(credential.id, credential.publicKey);
      } catch { return false; }
    },
    begin(input) {
      exact(input, 'authorization receiver action instruction expires');
      const pending = parse(canonical(input));
      const { authorization, receiver, action, instruction, expires } = pending;
      requireValid(registry.has(text(receiver)) && Number.isSafeInteger(expires) && expires > now() && expires <= now() + 120);
      text(instruction);
      actionDigest(action);
      pending.challenge = random();
      ledger.begin(text(authorization), pending.challenge, hash(bytes(pending)));
      return pending;
    },
    async issue(input, assertion) {
      try {
        const p = parse(canonical(input));
        const owner = approvedOwner(p);
        requireValid(p.expires > now() && owner.id === assertion.id && assertion.rawId === owner.id);
        const result = await verifyAuthenticationResponse({
          response: assertion, expectedOrigin: origin, expectedRPID: rpID,
          expectedChallenge: p.challenge, requireUserVerification: true,
          credential: { id: owner.id, publicKey: decode(owner.public_key), counter: owner.counter },
        });
        const info = result.authenticationInfo;
        requireValid(result.verified && info.credentialDeviceType === 'singleDevice' && !info.credentialBackedUp);
        const data = { domain: 'ghub.owner-relay.token.v1', audience, nonce: random(),
          instruction: hash(p.instruction), action: actionDigest(p.action), receiver: p.receiver,
          authorization: p.authorization, expires: p.expires };
        const token = canonical({ data, signature: signature(key, data) });
        ledger.issue(p.authorization, p.challenge, hash(bytes(p)), data.nonce,
          owner.counter, info.newCounter, () => now() < p.expires);
        return token;
      } catch { return null; }
    },
    confirm(wire) {
      try {
        const request = parse(wire);
        exact(request, 'token proof signature');
        const { proof, token } = request;
        const envelope = parse(token);
        exact(envelope, 'data signature');
        const d = envelope.data;
        requireValid(d.domain === 'ghub.owner-relay.token.v1' && d.audience === audience &&
          validSignature(createPublicKey(key), d, envelope.signature));
        requireValid(decode(proof.challenge).length === 32);
        const expected = { domain: 'ghub.owner-relay.receiver-proof.v1', version: 1, audience,
          token_digest: hash(token), instruction_digest: d.instruction, action_digest: d.action,
          receiver_key_id: d.receiver, challenge: proof.challenge, expires_at: String(d.expires) };
        requireValid(canonical(proof) === canonical(expected) &&
          validSignature(registry.get(d.receiver), proof, request.signature));
        if (!ledger.consume(d.nonce, d.expires, now)) return null;
        return signature(key, confirmation(proof));
      } catch { return null; }
    },
  };
}

export async function verify(client, input) {
  let timer;
  try {
    const { receiver, audience, hub, key, exchange, now = time } = client;
    const { data, signature: sig } = parse(input.token);
    requireValid(validSignature(hub, data, sig) && data.domain === 'ghub.owner-relay.token.v1' &&
      data.audience === audience && data.receiver === receiver && input.receiver === receiver &&
      now() < data.expires && key.type === 'private' && key.asymmetricKeyType === 'ed25519');
    const proof = proofFor(input, data, random());
    const wire = canonical({ token: input.token, proof, signature: signature(key, proof) });
    const answer = await Promise.race([exchange(wire), new Promise(resolve => {
      timer = setTimeout(() => resolve(null), 3000);
    })]);
    return now() < data.expires && validSignature(hub, confirmation(proof), answer);
  } catch { return false; }
  finally { clearTimeout(timer); }
}

export const verifier = (client, resolveAction) => async ({ instruction, token, action }) => {
  try {
    const expected = structuredClone(await resolveAction());
    requireValid(actionDigest(expected) === actionDigest(action));
    return { verified: await verify(client, { instruction, token, action: expected, receiver: client.receiver }) };
  } catch { return { verified: false }; }
};

export function listen(authority) {
  return createServer({ requestTimeout: 3000 }, async (req, res) => {
    try {
      requireValid(req.method === 'POST' && req.url === '/confirm');
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        requireValid(size <= maxSize);
        chunks.push(chunk);
      }
      const answer = authority.confirm(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
      requireValid(answer);
      res.writeHead(200, { 'Cache-Control': 'no-store', 'Content-Length': 86 }).end(answer);
    } catch { res.writeHead(403).end(); }
  }).listen(0, '127.0.0.1');
}

export function transport(port) {
  requireValid(Number.isInteger(port) && port > 0 && port <= 65535);
  return async wire => {
    const response = await fetch('http://127.0.0.1:' + port + '/confirm', {
      method: 'POST', body: wire, redirect: 'error', signal: AbortSignal.timeout(3000),
    });
    if (!response.ok || response.headers.get('content-length') !== '86') {
      await response.body?.cancel();
      return null;
    }
    return response.text();
  };
}
