import { test, expect } from 'vitest';
import { runNodeCase } from '../../support/node-case.mjs';

test('CHAT-236 single-use', () => {
  expect(() => runNodeCase('tools/ghub-chat.test.mjs', 'CHAT-2: pairing code is single use, expires in ten minutes, and only digests are stored')).not.toThrow();
});

test('CHAT-236 expired-code', () => {
  expect(() => runNodeCase('tools/ghub-chat.test.mjs', 'CHAT-3: an expired code is refused and the token stops working after revocation')).not.toThrow();
});

test('CHAT-236 rate-limited', () => {
  expect(() => runNodeCase('tools/ghub-chat.test.mjs', 'CHAT-4: wrong codes are rate limited, and a fresh code replaces the old one')).not.toThrow();
});

test('CHAT-236 revoked-device', () => {
  expect(() => runNodeCase('tools/ghub-chat.test.mjs', 'CHAT-3: an expired code is refused and the token stops working after revocation')).not.toThrow();
});

test('CHAT-236 group-message', () => {
  expect(() => runNodeCase('tools/ghub-chat.test.mjs', 'CHAT-6: a group message sends one copy per recipient with a result each')).not.toThrow();
});

test('CHAT-236 colony-message', () => {
  expect(() => runNodeCase('tools/ghub-chat.test.mjs', 'CHAT-7: the whole colony is one message per peer, bounded by the fan-out rule')).not.toThrow();
});

test('CHAT-236 accepted-not-delivered', () => {
  expect(() => runNodeCase('tools/ghub-chat.test.mjs', 'CHAT-8: an agent or lane worker the status view knows is addressable, and delivery stays honest')).not.toThrow();
});

test('CHAT-236 cross-site-refused', () => {
  expect(() => runNodeCase('tools/ghub-chat.test.mjs', 'CHAT-11: the private-network web view needs no token by default; cross-site is refused')).not.toThrow();
});

test('CHAT-236 retention-prunes', () => {
  expect(() => runNodeCase('tools/ghub-chat.test.mjs', 'CHAT-9: retention prunes stored message text by age and count')).not.toThrow();
});

test('CHAT-236 hub-mesh-identity', () => {
  expect(() => runNodeCase('tools/ghub-mesh.test.mjs', 'MESH-2: the hub joins Mesh under its own identity and sends as itself, never as an agent')).not.toThrow();
});

test('CHAT-236 mesh-transport', () => {
  expect(() => runNodeCase('tools/ghub-mesh.test.mjs', 'MESH-4: a message travels through Mesh and its stage comes from recorded events, not from acceptance')).not.toThrow();
});

test('CHAT-236 mesh-inbound-evidence', () => {
  expect(() => runNodeCase('tools/ghub-mesh.test.mjs', 'MESH-5: an inbound Mesh item is recorded as delivered evidence and can be answered')).not.toThrow();
});

test('CHAT-236 mesh-stage-rules', () => {
  expect(() => runNodeCase('tools/ghub-mesh.test.mjs', 'MESH-1: the proven meshStage rule decides the stage; accepted is not delivered')).not.toThrow();
});

test('CHAT-236 mesh-unverified-frame', () => {
  expect(() => runNodeCase('tools/ghub-mesh.test.mjs', 'MESH-3: the Mesh inbox trusts only the verified sender line, and delivery evidence is read back')).not.toThrow();
});

test('CHAT-236 mesh-accepted-not-delivered', () => {
  expect(() => runNodeCase('tools/ghub-mesh.test.mjs', 'MESH-4: a message travels through Mesh and its stage comes from recorded events, not from acceptance')).not.toThrow();
});
