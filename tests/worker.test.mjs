import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import worker, { __test } from "../frontend/_worker.js";
import '../frontend/assets/catalog-order.js';

function createLikeEnv(options = {}) {
  const state = {
    entryExists: options.entryExists ?? true,
    current: options.current ?? false,
    likeCount: options.likeCount ?? (options.current ? 1 : 0),
    mutationChanges: options.mutationChanges ?? 1,
    audits: [],
  };
  const env = {
    LIKE_HASH_SALT: 'dh_like_',
    VISITOR_ID_SECRET: options.visitorSecret ?? 'visitor-test-secret',
    DB: {
      prepare(sql) {
        return {
          bind(...params) {
            return {
              async first() {
                if (sql.includes('FROM entries WHERE')) return state.entryExists ? { id: 'dhm_test' } : null;
                if (sql.includes('SELECT 1 FROM entry_likes')) return state.current ? { 1: 1 } : null;
                if (sql.includes('SELECT COUNT(*) AS count')) {
                  if (options.countFails) throw new Error('like count unavailable');
                  return { count: state.likeCount };
                }
                throw new Error(`unexpected first query: ${sql}`);
              },
              async all() {
                if (sql.includes('SELECT entry_id FROM entry_likes')) return { results: [] };
                throw new Error(`unexpected all query: ${sql}`);
              },
              async run() {
                if (sql.includes('like_audit_events')) {
                  if (options.auditFails) throw new Error('audit unavailable');
                  state.audits.push({ sql, params });
                  return { meta: { changes: 1 } };
                }
                if (sql.startsWith('INSERT INTO entry_likes')) {
                  if (state.mutationChanges) {
                    state.current = true;
                    state.likeCount += 1;
                  }
                  return { meta: { changes: state.mutationChanges } };
                }
                if (sql.startsWith('DELETE FROM entry_likes')) {
                  if (state.mutationChanges) {
                    state.current = false;
                    state.likeCount -= 1;
                  }
                  return { meta: { changes: state.mutationChanges } };
                }
                throw new Error(`unexpected run query: ${sql}`);
              },
            };
          },
        };
      },
    },
  };
  return { env, state };
}

async function settleBackground(ctx) {
  await Promise.all(ctx.promises);
}

test('visitor credentials are HMAC-signed and reject tampering', async () => {
  const secret = 'visitor-test-secret';
  const nowMs = 1_789_000_000_123;
  const issued = await __test.issueVisitorCredential(secret, {
    id: '5d665931-7b1c-4a02-9299-c537f97a00d8',
    nowMs,
  });

  assert.deepEqual(
    await __test.verifyVisitorCredential(issued.token, secret, nowMs + 1),
    {
      id: '5d665931-7b1c-4a02-9299-c537f97a00d8',
      firstSeenAt: nowMs,
      exp: nowMs + (90 * 24 * 60 * 60 * 1000),
      version: 1,
    }
  );
  assert.equal(
    await __test.verifyVisitorCredential(`${issued.token}x`, secret, nowMs + 1),
    null
  );
});

test('like GET issues a fixed 90-day visitor credential without creating an audit event', async () => {
  const { env, state } = createLikeEnv();
  const response = await worker.fetch(
    new Request('https://dhvault.top/api/public/likes', { headers: { 'cf-connecting-ip': '203.0.113.10' } }),
    env,
    { waitUntil() {} }
  );

  const cookie = response.headers.get('set-cookie');
  assert.match(cookie, /^dh_market_visitor=/);
  assert.match(cookie, /Path=\//);
  assert.match(cookie, /Max-Age=7776000/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.match(cookie, /Secure/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(state.audits, []);
  const token = cookie.match(/^dh_market_visitor=([^;]+)/)[1];
  const payload = await __test.verifyVisitorCredential(token, env.VISITOR_ID_SECRET, Date.now());
  assert.equal(payload.exp - payload.firstSeenAt, 90 * 24 * 60 * 60 * 1000);
  assert.equal(await __test.verifyVisitorCredential(token, env.VISITOR_ID_SECRET, payload.exp), null);
});

test('coarse user-agent classification never retains the raw user agent', () => {
  assert.deepEqual(
    __test.classifyUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Version/17.0 Mobile/15E148 Safari/604.1'),
    { browserFamily: 'Safari', osFamily: 'iOS', deviceClass: 'mobile' }
  );
  assert.deepEqual(
    __test.classifyUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/123.0.0.0 Safari/537.36'),
    { browserFamily: 'Chrome', osFamily: 'Windows', deviceClass: 'desktop' }
  );
  assert.deepEqual(__test.classifyUserAgent(''), {
    browserFamily: 'unknown', osFamily: 'unknown', deviceClass: 'unknown',
  });
  assert.deepEqual(
    __test.classifyUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 EdgiOS/120.0 Mobile/15E148 Safari/604.1'),
    { browserFamily: 'Edge', osFamily: 'iOS', deviceClass: 'mobile' }
  );
  assert.deepEqual(
    __test.classifyUserAgent('Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/120.0.0.0 Mobile Safari/537.36 EdgA/120.0.2210.89'),
    { browserFamily: 'Edge', osFamily: 'Android', deviceClass: 'mobile' }
  );
});

test('successful like writes a queued +1 privacy-safe audit event with millisecond timestamp', async () => {
  const { env, state } = createLikeEnv();
  const ctx = { promises: [], waitUntil(promise) { this.promises.push(promise); } };
  const response = await worker.fetch(
    new Request('https://dhvault.top/api/public/like/dhm_test', {
      method: 'POST',
      headers: {
        'cf-connecting-ip': '203.0.113.10',
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/123.0 Safari/537.36',
      },
    }),
    env,
    ctx
  );
  await settleBackground(ctx);

  assert.deepEqual(await response.json(), { liked: true, likeCount: 1 });
  assert.match(response.headers.get('set-cookie'), /^dh_market_visitor=/);
  assert.equal(state.audits.length, 1);
  const values = state.audits[0].params;
  assert.match(values[0], /^[0-9a-f-]{36}$/);
  assert.match(values[1], /^\d{4}-\d{2}-\d{2}T.*\.\d{3}Z$/);
  assert.deepEqual(values.slice(2), [
    'dhm_test', 'like', 'success', '', 1,
    values[7], values[8], 'new', values[10],
    'cf-ip-sha256-trunc16-v1+visitor-hmac-v1', 'Chrome', 'Windows', 'desktop',
  ]);
  assert.match(values[10], /^[a-f0-9]{16}$/);
});

test('unlike and no-change mutations capture their actual count deltas', async () => {
  for (const [mutationChanges, expectedOutcome, expectedDelta] of [[1, 'success', -1], [0, 'no_change', 0]]) {
    const { env, state } = createLikeEnv({ current: true, mutationChanges });
    const ctx = { promises: [], waitUntil(promise) { this.promises.push(promise); } };
    const response = await worker.fetch(
      new Request('https://dhvault.top/api/public/like/dhm_test', {
        method: 'POST', headers: { 'cf-connecting-ip': '203.0.113.10' },
      }), env, ctx
    );
    await settleBackground(ctx);
    assert.equal(response.status, 200);
    assert.equal(state.audits[0].params[3], 'unlike');
    assert.equal(state.audits[0].params[4], expectedOutcome);
    assert.equal(state.audits[0].params[6], expectedDelta);
  }
});

test('a count read failure preserves the known mutation delta in its failed audit event', async () => {
  const { env, state } = createLikeEnv({ countFails: true });
  const ctx = { promises: [], waitUntil(promise) { this.promises.push(promise); } };
  const originalError = console.error;
  console.error = () => {};
  let response;
  try {
    response = await worker.fetch(
      new Request('https://dhvault.top/api/public/like/dhm_test', {
        method: 'POST', headers: { 'cf-connecting-ip': '203.0.113.10' },
      }), env, ctx
    );
  } finally {
    console.error = originalError;
  }
  await settleBackground(ctx);

  assert.equal(response.status, 500);
  assert.equal(state.audits.length, 1);
  assert.deepEqual(state.audits[0].params.slice(3, 7), [
    'like', 'failed', 'like_count_failed', 1,
  ]);
});

test('malformed like identifiers are audited, set a visitor credential, and never purge the directory cache', async () => {
  const { env, state } = createLikeEnv();
  const ctx = { promises: [], waitUntil(promise) { this.promises.push(promise); } };
  const originalCaches = globalThis.caches;
  const originalError = console.error;
  let purges = 0;
  globalThis.caches = { default: { async delete() { purges += 1; } } };
  console.error = () => {};
  try {
    const response = await worker.fetch(
      new Request('https://dhvault.top/api/public/like/%E0%A4%A', { method: 'POST' }), env, ctx
    );
    await settleBackground(ctx);
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: 'internal server error' });
    assert.match(response.headers.get('set-cookie'), /^dh_market_visitor=/);
  } finally {
    globalThis.caches = originalCaches;
    console.error = originalError;
  }
  assert.equal(purges, 0);
  assert.deepEqual(state.audits[0].params.slice(2, 7), [
    '%E0%A4%A', 'unknown', 'failed', 'invalid_entry_id_encoding', null,
  ]);
});

test('a missing visitor secret never blocks likes and records unavailable identity fields', async () => {
  const { env, state } = createLikeEnv({ visitorSecret: '' });
  const ctx = { promises: [], waitUntil(promise) { this.promises.push(promise); } };
  const response = await worker.fetch(
    new Request('https://dhvault.top/api/public/like/dhm_test', {
      method: 'POST', headers: { 'cf-connecting-ip': '203.0.113.10' },
    }), env, ctx
  );
  await settleBackground(ctx);

  assert.deepEqual(await response.json(), { liked: true, likeCount: 1 });
  assert.equal(response.headers.get('set-cookie'), null);
  assert.equal(state.audits[0].params[7], null);
  assert.equal(state.audits[0].params[9], 'unavailable');
});

test('visitor signing failures degrade to an unavailable identity without blocking likes', async () => {
  const { env, state } = createLikeEnv();
  const ctx = { promises: [], waitUntil(promise) { this.promises.push(promise); } };
  const originalSign = crypto.subtle.sign;
  crypto.subtle.sign = async () => { throw new Error('signing unavailable'); };
  try {
    const response = await worker.fetch(
      new Request('https://dhvault.top/api/public/like/dhm_test', {
        method: 'POST', headers: { 'cf-connecting-ip': '203.0.113.10' },
      }), env, ctx
    );
    await settleBackground(ctx);
    assert.deepEqual(await response.json(), { liked: true, likeCount: 1 });
    assert.equal(response.headers.get('set-cookie'), null);
  } finally {
    crypto.subtle.sign = originalSign;
  }
  assert.equal(state.audits[0].params[7], null);
  assert.equal(state.audits[0].params[9], 'unavailable');
});

test('audit insert failures without ctx are caught without changing the vote response', async () => {
  const { env } = createLikeEnv({ auditFails: true });
  const captured = [];
  const originalError = console.error;
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  console.error = (...args) => captured.push(args);
  process.on('unhandledRejection', onUnhandled);
  try {
    const response = await worker.fetch(
      new Request('https://dhvault.top/api/public/like/dhm_test', {
        method: 'POST', headers: { 'cf-connecting-ip': '203.0.113.10' },
      }), env
    );
    assert.deepEqual(await response.json(), { liked: true, likeCount: 1 });
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off('unhandledRejection', onUnhandled);
    console.error = originalError;
  }
  assert.equal(unhandled.length, 0);
  assert.equal(captured[0][0], 'like audit insert failed');
});

test('catalog endpoints stay unpersonalized when a visitor secret is configured', async () => {
  const row = {
    id: 'dhm_public', title: '资源', author: '作者', content_tags: '["模组"]', flavor_tags: '["西幻"]',
    recommend_value: 1, like_count: 2, summary: '', cover_path: '', target_url: 'https://example.com',
    created_at: '2026-01-01T00:00:00+00:00', updated_at: '2026-01-01T00:00:00+00:00',
  };
  const env = {
    VISITOR_ID_SECRET: 'visitor-test-secret',
    DB: { prepare() { return { async all() { return { results: [row] }; } }; } },
  };
  for (const [path, keys] of [
    ['/api/public/bootstrap', ['entries', 'tags']],
    ['/api/public/entries', ['entries']],
    ['/api/public/tags', ['contentTags', 'flavorTags']],
  ]) {
    const response = await worker.fetch(new Request(`https://dhvault.top${path}`), env, { waitUntil() {} });
    assert.equal(response.headers.get('set-cookie'), null);
    assert.deepEqual(Object.keys(await response.json()).sort(), keys.sort());
  }
});

test('valid visitor cookies are not refreshed while tampered cookies become new identities', async () => {
  const secret = 'visitor-test-secret';
  const issued = await __test.issueVisitorCredential(secret, {
    id: '5d665931-7b1c-4a02-9299-c537f97a00d8', nowMs: Date.now(),
  });
  for (const [cookie, expectedStatus, shouldSetCookie] of [
    [`dh_market_visitor=${issued.token}`, 'valid', false],
    [`dh_market_visitor=${issued.token}x`, 'new', true],
  ]) {
    const { env, state } = createLikeEnv({ visitorSecret: secret });
    const ctx = { promises: [], waitUntil(promise) { this.promises.push(promise); } };
    const response = await worker.fetch(
      new Request('https://dhvault.top/api/public/like/dhm_test', {
        method: 'POST', headers: { cookie, 'cf-connecting-ip': '203.0.113.10' },
      }), env, ctx
    );
    await settleBackground(ctx);
    assert.equal(response.headers.has('set-cookie'), shouldSetCookie);
    assert.equal(state.audits[0].params[9], expectedStatus);
  }
});

test('missing trusted IP creates a failed unknown audit event with a credential when configured', async () => {
  const { env, state } = createLikeEnv();
  const ctx = { promises: [], waitUntil(promise) { this.promises.push(promise); } };
  const response = await worker.fetch(
    new Request('https://dhvault.top/api/public/like/dhm_test', { method: 'POST' }), env, ctx
  );
  await settleBackground(ctx);
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'unable to identify client' });
  assert.match(response.headers.get('set-cookie'), /^dh_market_visitor=/);
  assert.deepEqual(state.audits[0].params.slice(3, 11), [
    'unknown', 'failed', 'client_identity_unavailable', null,
    state.audits[0].params[7], state.audits[0].params[8], 'new', null,
  ]);
});

test('failed likes audit unknown state with no IP hash and keep the public 500 response shape', async () => {
  const audits = [];
  const env = {
    VISITOR_ID_SECRET: 'visitor-test-secret',
    DB: {
      prepare(sql) {
        return {
          bind(...params) {
            return {
              async first() { throw new Error('entry lookup unavailable'); },
              async run() {
                if (sql.includes('like_audit_events')) {
                  audits.push(params);
                  return { meta: { changes: 1 } };
                }
                throw new Error('unexpected mutation');
              },
            };
          },
        };
      },
    },
  };
  const ctx = { promises: [], waitUntil(promise) { this.promises.push(promise); } };
  const originalError = console.error;
  console.error = () => {};
  let response;
  try {
    response = await worker.fetch(
      new Request('https://dhvault.top/api/public/like/dhm_test', { method: 'POST' }), env, ctx
    );
  } finally {
    console.error = originalError;
  }
  await settleBackground(ctx);

  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: 'internal server error' });
  assert.match(response.headers.get('set-cookie'), /^dh_market_visitor=/);
  assert.equal(audits[0][3], 'unknown');
  assert.equal(audits[0][4], 'failed');
  assert.equal(audits[0][6], null);
  assert.equal(audits[0][10], null);
});

test('an audit write failure is contained and does not change a successful vote response', async () => {
  const { env } = createLikeEnv({ auditFails: true });
  const ctx = { promises: [], waitUntil(promise) { this.promises.push(promise); } };
  const captured = [];
  const originalError = console.error;
  console.error = (...args) => captured.push(args);
  try {
    const response = await worker.fetch(
      new Request('https://dhvault.top/api/public/like/dhm_test', {
        method: 'POST', headers: { 'cf-connecting-ip': '203.0.113.10' },
      }), env, ctx
    );
    await settleBackground(ctx);
    assert.deepEqual(await response.json(), { liked: true, likeCount: 1 });
  } finally {
    console.error = originalError;
  }
  assert.equal(captured.length, 1);
  assert.equal(captured[0][0], 'like audit insert failed');
  assert.deepEqual(Object.keys(captured[0][1]).sort(), ['entryId', 'eventId', 'reason']);
});

test('like audit migration preserves deleted-entry history and supports audit queries', async () => {
  const sql = await readFile(new URL('../migrations/0006_like_audit_events.sql', import.meta.url), 'utf8');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS like_audit_events/);
  assert.doesNotMatch(sql, /FOREIGN KEY.*entries/i);
  assert.match(sql, /CHECK \(action IN \('like', 'unlike', 'unknown'\)\)/);
  assert.match(sql, /CHECK \(count_delta IS NULL OR count_delta IN \(-1, 0, 1\)\)/);
  for (const index of ['occurred_at', 'entry_id, occurred_at', 'visitor_id, occurred_at', 'ip_hash, occurred_at']) {
    assert.match(sql, new RegExp(`ON like_audit_events\\(${index.replace(/[()]/g, '\\$&')}\\)`));
  }
});

test('like identity ignores forwarded headers and preserves existing trusted-IP hashes', async () => {
  const hashes = [];
  const env = { DB: { prepare() { return { bind(hash) {
    hashes.push(hash);
    return { async all() { return { results: [] }; } };
  } }; } } };
  for (const forwarded of ['198.51.100.1', '198.51.100.2, 198.51.100.3']) {
    const response = await worker.fetch(new Request('https://dhvault.top/api/public/likes', {
      headers: { 'cf-connecting-ip': '203.0.113.10', 'x-forwarded-for': forwarded },
    }), env, {});
    assert.equal(response.status, 200);
  }
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('dh_like_203.0.113.10'));
  const expected = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('').slice(0, 16);
  assert.deepEqual(hashes, [expected, expected]);
});

test('like endpoints reject missing trusted IP without reading or writing likes', async () => {
  const env = { DB: { prepare(sql) {
    if (sql.includes('like_audit_events')) {
      return { bind() { return { async run() { return { meta: { changes: 1 } }; } }; } };
    }
    // 允许原有的条目存在性检查，但不允许访问点赞记录。
    assert.ok(!sql.includes('entry_likes'));
    return { bind() { return { async first() { return { id: 'dhm_test' }; } }; } };
  } } };
  for (const headers of [{}, { 'x-forwarded-for': '203.0.113.10' }, { 'cf-connecting-ip': ' ' }]) {
    for (const [method, endpoint] of [['GET', 'likes'], ['POST', 'like/dhm_test']]) {
      const response = await worker.fetch(new Request(`https://dhvault.top/api/public/${endpoint}`, {
        method, headers,
      }), env, {});
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { error: 'unable to identify client' });
    }
  }
});

test('legacy discarded content moves to flavor, while aliases merge without duplication', () => {
  const row = { content_tags: '["战役框架","新人友好","武侠","种族","转变卡","单人游玩"]', flavor_tags: '["武侠"]' };
  for (const convert of [__test.rowToEntry, __test.rowToSubmission]) {
    const entry = convert(row);
    assert.deepEqual(entry.contentTags, ['战役框架', '传承', '扩展规则']);
    assert.deepEqual(entry.flavorTags, ['武侠', '新人友好']);
    assert.deepEqual(globalThis.ContentTags.migrateFlavor(entry.contentTags, entry.flavorTags), entry.flavorTags);
  }
});

test('catalog order prioritizes tags without mutating the JSON arrays', () => {
  const tags = ['敌人', '战役框架', '模组', '设定', 'PbDH', '传承'];
  assert.deepEqual(globalThis.CatalogOrder.tags(tags), ['PbDH', '设定', '战役框架', '敌人', '模组', '传承']);
  assert.deepEqual(tags, ['敌人', '战役框架', '模组', '设定', 'PbDH', '传承']);
});

test('catalog latest uses timestamps and hot uses likes plus recommendation times ten', () => {
  const items = [
    { id: 'a', updatedAt: '2026-09-17T10:00:00+08:00', likeCount: 2, recommendValue: 2 },
    { id: 'b', updatedAt: '2026-09-17T03:00:00Z', likeCount: 21, recommendValue: 0 },
    { id: 'c', updatedAt: '2026-09-17T12:00:00+08:00', likeCount: 1, recommendValue: 0 },
  ];
  const before = JSON.stringify(items);
  assert.deepEqual(globalThis.CatalogOrder.entries(items, 'latest').map(e => e.id), ['c', 'b', 'a']);
  assert.deepEqual(globalThis.CatalogOrder.entries(items, 'hot').map(e => e.id), ['a', 'b', 'c']);
  assert.equal(JSON.stringify(items), before);
});

test('daily rotation uses Beijing midnight, stable candidates and independent section seeds', () => {
  const order = globalThis.CatalogOrder;
  assert.equal(order.dayKey('2026-09-17T15:59:59Z'), '2026-09-17');
  assert.equal(order.dayKey('2026-09-17T16:00:00Z'), '2026-09-18');
  const items = Array.from({ length: 40 }, (_, i) => ({ id: `dhm_${i}`, recommendValue: i < 20 ? 1 : 0, likeCount: 10 }));
  const config = { EDITOR_PICK_COUNT: 4, POPULAR_PICK_COUNT: 8, POPULAR_LIKE_THRESHOLD: 5 };
  const before = JSON.stringify(items);
  const today = order.highlights(items, '2026-09-17', config);
  assert.deepEqual(order.highlights(items.slice().reverse(), '2026-09-17', config), today);
  assert.notDeepEqual(order.highlights(items, '2026-09-18', config), today);
  assert.equal(today.editor.length, 4);
  assert.equal(today.popular.length, 8);
  assert.ok(today.editor.every(e => e.recommendValue > 0));
  assert.ok(today.popular.every(e => !(e.recommendValue > 0) && e.likeCount >= 5 && !today.editor.some(x => x.id === e.id)));
  const exposed = new Set();
  for (let day = 1; day <= 28; day++) {
    order.highlights(items, `2026-09-${String(day).padStart(2, '0')}`, config).editor.forEach(e => exposed.add(e.id));
  }
  assert.equal(exposed.size, 20);
  assert.equal(JSON.stringify(items), before);
});

test('public JSON retains pre-change entry and tag schemas without ordering metadata', async () => {
  const row = { id: 'dhm_schema', title: '资源', author: '作者', content_tags: '["地点设定"]', flavor_tags: '["西幻"]', recommend_value: 1, like_count: 2, summary: '', cover_path: '', target_url: 'https://example.com', created_at: '2026-09-17', updated_at: '2026-09-17' };
  const env = { DB: { prepare() { return { async all() { return { results: [row] }; } }; } } };
  const response = await worker.fetch(new Request('https://dhvault.top/api/public/bootstrap'), env, { waitUntil() {} });
  const data = await response.json();
  assert.deepEqual(Object.keys(data).sort(), ['entries', 'tags']);
  assert.deepEqual(Object.keys(data.tags).sort(), ['contentTags', 'flavorTags']);
  assert.deepEqual(Object.keys(data.entries[0]).sort(), ['id', 'title', 'author', 'contentTags', 'flavorTags', 'recommendValue', 'likeCount', 'summary', 'coverPath', 'targetUrl', 'createdAt', 'updatedAt'].sort());
  assert.deepEqual(data.entries[0].contentTags, ['设定']);
  assert.deepEqual(data.tags.contentTags, [{ tag: '设定', count: 1 }]);
  assert.equal(typeof data.entries[0].recommendValue, 'number');
  assert.equal(typeof data.entries[0].likeCount, 'number');
});

test("legacy content tags merge, deduplicate and drop non-content labels on reads", () => {
  const row = {
    content_tags: JSON.stringify(['种族', '转变卡', '传承', '碎心者工具集', '工具书', '单人游玩', '扩展规则', '武侠', 'TTTRI', '地点设定']),
    flavor_tags: JSON.stringify(['武侠', 'TTTRI']),
  };
  for (const convert of [__test.rowToEntry, __test.rowToSubmission]) {
    const entry = convert(row);
    assert.deepEqual(entry.contentTags, ['传承', '工具书', '扩展规则', '设定']);
    assert.deepEqual(entry.flavorTags, ['武侠', 'TTTRI']);
    assert.deepEqual(globalThis.ContentTags.canonicalize(entry.contentTags), entry.contentTags);
  }
});

test("entry and submission writes require standard content tags and preserve free flavor tags", () => {
  for (const normalize of [__test.normalizeEntry, __test.normalizeSubmission]) {
    const payload = { title: '资源', targetUrl: 'https://example.com', feedbackEmail: 'a@example.com', flavorTags: ['自定义风味'] };
    const options = { existingIds: new Set() };
    for (const invalid of ['种族', '转变卡', '碎心者工具集', '单人游玩', '武侠', '随意内容标签', '地点设定']) {
      assert.throws(() => normalize({ ...payload, contentTags: [invalid] }, options), /请选择标准内容标签/);
    }
    assert.throws(() => normalize({ ...payload, contentTags: '模组' }, options), /array/);
    const tags = globalThis.ContentTags.definitions.map(item => item.tag);
    const entry = normalize({ ...payload, contentTags: [...tags, ' 传承 '] }, options);
    assert.deepEqual(entry.contentTags, tags);
    assert.deepEqual(entry.flavorTags, ['自定义风味']);
    assert.deepEqual(normalize(payload, options).contentTags, []);
  }
});

test("PbDH membership includes overlapping modules and flavor-tagged entries", () => {
  const entries = [
    { id: 'module', contentTags: ['模组', 'PbDH'] },
    { id: 'flavor', contentTags: ['电子工具'], flavorTags: ['PbDH'] },
    { id: 'other', contentTags: ['电子工具'] },
    { id: 'empty' },
  ];
  assert.deepEqual(entries.filter(globalThis.ContentTags.isPbDH).map(entry => entry.id), ['module', 'flavor']);
});

test("bootstrap counts canonical tags for legacy data without rewriting the DB", async () => {
  const env = { DB: { prepare() { return { async all() { return { results: [
    { id: 'a', content_tags: '["转变卡","种族","传承","新人友好"]', flavor_tags: '["武侠"]' },
    { id: 'b', content_tags: '["碎心者工具集"]', flavor_tags: '[]' }
  ] }; } }; } } };
  const response = await worker.fetch(new Request('https://dhvault.top/api/public/bootstrap'), env, { waitUntil() {} });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.deepEqual(data.entries.map(entry => entry.contentTags), [['传承'], ['工具书']]);
  assert.deepEqual(new Map(data.tags.contentTags.map(item => [item.tag, item.count])), new Map([['传承', 1], ['工具书', 1]]));
});

test("admin review control declares distinct states, confirmation, and right-click undo", async () => {
  const html = await readFile(new URL("../frontend/admin/index.html", import.meta.url), "utf8");

  assert.match(html, /btn--review-0/);
  assert.match(html, /btn--review-1/);
  assert.match(html, /btn--review-2/);
  assert.match(html, /--review-red: #963b49/);
  assert.match(html, /--review-yellow: #b58b2d/);
  assert.match(html, /--review-green: #397a52/);
  assert.match(html, /reviewCount >= 2 \? '已审阅 ' \+ \(reviewCount - 1\) : '已审阅'/);
  assert.match(html, /var reviewState = Math\.min\(2, reviewCount\)/);
  assert.match(html, /openConfirm\(\{/);
  assert.match(html, /确认你已审阅「' \+ \(s\.title \|\| id\) \+ '」吗？；请勿替其他审阅者重复确认。/);
  assert.match(html, /addEventListener\('contextmenu'/);
  assert.match(html, /method: 'DELETE'/);
  assert.match(html, /\/api\/admin\/submissions\/.*\/reviewed/);
  assert.doesNotMatch(html, /submission-review-guide/);
});

test("homepage exposes one filter trigger and the notification subscription flow", async () => {
  const html = await readFile(new URL("../frontend/index.html", import.meta.url), "utf8");

  assert.match(html, /id="filterTrigger"[^>]*>[\s\S]*?筛选/);
  assert.doesNotMatch(html, /id="contentTagTrigger"/);
  assert.doesNotMatch(html, /id="flavorTagTrigger"/);
  assert.match(html, /id="submitEntryBtn"[^>]*>提交资源<\/button>\s*<button[^>]*id="subscribeBtn"[^>]*>订阅通知/);
  assert.match(html, /fetch\(API_BASE \+ '\/api\/public\/subscriptions'/);
  assert.match(html, /id="subscribeEmail"[^>]*type="email"/);
  assert.match(html, /这个邮箱已经填写过了，无需重复订阅/);
  assert.match(html, /id="unsubscribeBtn"[^>]*>取消订阅<\/button>/);
  assert.match(html, /id="subscribeExistingClose"[^>]*>关闭<\/button>/);
  assert.match(html, /#subscribeModal \[hidden\]\s*\{\s*display:\s*none\s*!important;/);
  assert.match(html, /method: 'DELETE'/);
});

test("normalizeEntry mirrors Flask entry cleanup", () => {
  const entry = __test.normalizeEntry({
    id: "dhm_manual",
    title: " 黑潮边境 ",
    author: " 某作者 ",
    contentTags: [" 模组 ", "敌人", "敌人", ""],
    flavorTags: [" 西幻 ", " "],
    recommendValue: "1",
    summary: " 适合短团的边境探索模组。 ",
    coverPath: "/the-great-vault/covers/demo.webp",
    targetUrl: "https://example.com/module",
  }, { existingIds: new Set() });

  assert.equal(entry.id, "dhm_manual");
  assert.equal(entry.title, "黑潮边境");
  assert.deepEqual(entry.contentTags, ["模组", "敌人"]);
  assert.deepEqual(entry.flavorTags, ["西幻"]);
  assert.equal(entry.recommendValue, 1);
  assert.equal(entry.summary, "适合短团的边境探索模组。");
  assert.equal(entry.likeCount, 0);
  assert.deepEqual(entry.likedBy, []);
});

test("normalizeEntry updates optional feedback email", () => {
  const entry = __test.normalizeEntry({
    title: "旧资源",
    author: "作者",
    contentTags: [],
    flavorTags: [],
    recommendValue: 0,
    summary: "",
    coverPath: "",
    targetUrl: "https://example.com/legacy",
    feedbackEmail: " New@Example.COM ",
  }, {
    existingIds: new Set(),
    currentEntry: {
      id: "dhm_legacy",
      createdAt: "2026-01-01T00:00:00+00:00",
      likeCount: 3,
      likedBy: ["abc"],
      feedbackEmail: "",
    },
  });

  assert.equal(entry.id, "dhm_legacy");
  assert.equal(entry.feedbackEmail, "new@example.com");
  assert.equal(entry.likeCount, 3);
  assert.deepEqual(entry.likedBy, ["abc"]);
});

test("normalizeSubmission keeps feedback email private-ready and accepts pending covers", () => {
  const submission = __test.normalizeSubmission({
    id: "sub_manual",
    title: " 社区投稿 ",
    targetUrl: "https://example.com/submission",
    feedbackEmail: " Creator@Example.COM ",
    coverPath: "/the-great-vault/covers/pending/cover.webp",
  }, { existingIds: new Set() });

  assert.equal(submission.id, "sub_manual");
  assert.equal(submission.title, "社区投稿");
  assert.equal(submission.feedbackEmail, "creator@example.com");
  assert.equal(submission.coverPath, "/the-great-vault/covers/pending/cover.webp");
  assert.equal(submission.recommendValue, 0);
  assert.equal(submission.reviewCount, 0);
});

test("normalizeSubmission preserves server-owned review count while editing", () => {
  const submission = __test.normalizeSubmission({
    title: "编辑后的投稿",
    targetUrl: "https://example.com/submission",
    feedbackEmail: "creator@example.com",
  }, {
    existingIds: new Set(),
    currentSubmission: {
      id: "sub_existing",
      reviewCount: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  });

  assert.equal(submission.reviewCount, 1);
});

test("rowToSubmission exposes an unbounded non-negative review count", () => {
  const baseRow = {
    id: "sub_reviewed",
    title: "已审阅投稿",
    target_url: "https://example.com/reviewed",
    content_tags: "[]",
    flavor_tags: "[]",
  };

  assert.equal(__test.rowToSubmission({ ...baseRow, review_count: 1 }).reviewCount, 1);
  assert.equal(__test.rowToSubmission({ ...baseRow, review_count: 9 }).reviewCount, 9);
  assert.equal(__test.rowToSubmission({ ...baseRow, review_count: null }).reviewCount, 0);
});

test("markSubmissionReviewed keeps incrementing after the green threshold", async () => {
  let reviewCount = 0;
  let updateCalls = 0;
  const env = {
    DB: {
      prepare(sql) {
        return {
          bind() { return this; },
          async run() {
            updateCalls += 1;
            reviewCount += 1;
          },
          async first() {
            return {
              id: "sub_review",
              title: "待审核投稿",
              target_url: "https://example.com/review",
              content_tags: "[]",
              flavor_tags: "[]",
              review_count: reviewCount,
              created_at: "2026-01-01T00:00:00.000Z",
              updated_at: "2026-01-01T00:00:00.000Z",
            };
          },
        };
      },
    },
  };

  assert.equal((await __test.markSubmissionReviewed(env, "sub_review")).reviewCount, 1);
  assert.equal((await __test.markSubmissionReviewed(env, "sub_review")).reviewCount, 2);
  assert.equal((await __test.markSubmissionReviewed(env, "sub_review")).reviewCount, 3);
  assert.equal(updateCalls, 3);
});

test("unmarkSubmissionReviewed decrements only above zero", async () => {
  let reviewCount = 2;
  const env = {
    DB: {
      prepare(sql) {
        return {
          bind() { return this; },
          async run() {
            if (reviewCount > 0) reviewCount -= 1;
          },
          async first() {
            return {
              id: "sub_review",
              title: "待审核投稿",
              target_url: "https://example.com/review",
              content_tags: "[]",
              flavor_tags: "[]",
              review_count: reviewCount,
              created_at: "2026-01-01T00:00:00.000Z",
              updated_at: "2026-01-01T00:00:00.000Z",
            };
          },
        };
      },
    },
  };

  assert.equal((await __test.unmarkSubmissionReviewed(env, "sub_review")).reviewCount, 1);
  assert.equal((await __test.unmarkSubmissionReviewed(env, "sub_review")).reviewCount, 0);
  assert.equal((await __test.unmarkSubmissionReviewed(env, "sub_review")).reviewCount, 0);
});

test("buildTagCounts sorts by count then tag", () => {
  const tags = __test.buildTagCounts([
    { contentTags: ["模组", "敌人"], flavorTags: ["西幻"] },
    { contentTags: ["模组"], flavorTags: ["武侠", "西幻"] },
  ]);

  assert.deepEqual(tags.contentTags, [
    { tag: "模组", count: 2 },
    { tag: "敌人", count: 1 },
  ]);
  assert.deepEqual(tags.flavorTags, [
    { tag: "西幻", count: 2 },
    { tag: "武侠", count: 1 },
  ]);
});

test("rowToEntry uses aggregated likeCount without exposing like identities by default", () => {
  const entry = __test.rowToEntry({
    id: "dhm_public",
    title: "公开资源",
    author: "作者",
    content_tags: JSON.stringify(["模组"]),
    flavor_tags: JSON.stringify(["西幻"]),
    recommend_value: 2,
    like_count: 7,
    summary: "简介",
    cover_path: "/the-great-vault/covers/demo.webp",
    target_url: "https://example.com/public",
    created_at: "2026-01-01T00:00:00+00:00",
    updated_at: "2026-01-02T00:00:00+00:00",
  });

  assert.equal(entry.likeCount, 7);
  assert.equal(Object.hasOwn(entry, "likedBy"), false);
});

test("publicEntryOnly strips private email and likedBy hashes", () => {
  const entry = __test.publicEntryOnly({
    id: "dhm_public",
    title: "公开资源",
    likeCount: 2,
    likedBy: ["hash_a", "hash_b"],
    feedbackEmail: "creator@example.com",
  });

  assert.equal(entry.likeCount, 2);
  assert.equal(Object.hasOwn(entry, "likedBy"), false);
  assert.equal(Object.hasOwn(entry, "feedbackEmail"), false);
});

test("public JSON responses can override no-store with cacheable catalog headers", () => {
  const response = __test.json({ ok: true }, 200, {
    "cache-control": "public, max-age=60, stale-while-revalidate=300",
  });

  assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8");
  assert.equal(response.headers.get("cache-control"), "public, max-age=60, stale-while-revalidate=300");
  assert.equal(response.headers.get("set-cookie"), null);
});

test("loadPublicEntries reads aggregated like counts and keeps zero-like entries", async () => {
  let preparedSql = "";
  const env = {
    DB: {
      prepare(sql) {
        preparedSql = sql;
        return {
          async all() {
            return {
              results: [
                {
                  id: "dhm_liked",
                  title: "有赞资源",
                  author: "",
                  content_tags: "[]",
                  flavor_tags: "[]",
                  recommend_value: 0,
                  like_count: 3,
                  summary: "",
                  cover_path: "",
                  target_url: "https://example.com/liked",
                  created_at: "2026-01-01T00:00:00+00:00",
                  updated_at: "2026-01-03T00:00:00+00:00",
                },
                {
                  id: "dhm_zero",
                  title: "零赞资源",
                  author: "",
                  content_tags: "[]",
                  flavor_tags: "[]",
                  recommend_value: 0,
                  like_count: 0,
                  summary: "",
                  cover_path: "",
                  target_url: "https://example.com/zero",
                  created_at: "2026-01-01T00:00:00+00:00",
                  updated_at: "2026-01-02T00:00:00+00:00",
                },
              ],
            };
          },
        };
      },
    },
  };

  const entries = await __test.loadPublicEntries(env);

  assert.match(preparedSql, /COUNT\(\*\) AS like_count/);
  assert.deepEqual(entries.map((entry) => [entry.id, entry.likeCount]), [
    ["dhm_liked", 3],
    ["dhm_zero", 0],
  ]);
  assert.equal(entries.some((entry) => Object.hasOwn(entry, "likedBy")), false);
});

test("loadPublicEntries can include admin-private fields without like hash details", async () => {
  const env = {
    DB: {
      prepare() {
        return {
          async all() {
            return {
              results: [
                {
                  id: "dhm_admin",
                  title: "后台资源",
                  author: "",
                  content_tags: "[]",
                  flavor_tags: "[]",
                  recommend_value: 0,
                  like_count: 5,
                  summary: "",
                  cover_path: "",
                  target_url: "https://example.com/admin",
                  feedback_email: "creator@example.com",
                  created_at: "2026-01-01T00:00:00+00:00",
                  updated_at: "2026-01-02T00:00:00+00:00",
                },
              ],
            };
          },
        };
      },
    },
  };

  const entries = await __test.loadPublicEntries(env, { includePrivate: true });

  assert.equal(entries[0].likeCount, 5);
  assert.equal(entries[0].feedbackEmail, "creator@example.com");
  assert.equal(Object.hasOwn(entries[0], "likedBy"), false);
});

test("public bootstrap route returns cacheable non-personalized entries", async () => {
  const env = {
    DB: {
      prepare() {
        return {
          async all() {
            return {
              results: [
                {
                  id: "dhm_public",
                  title: "公开资源",
                  author: "",
                  content_tags: JSON.stringify(["模组"]),
                  flavor_tags: JSON.stringify(["西幻"]),
                  recommend_value: 1,
                  like_count: 4,
                  summary: "",
                  cover_path: "",
                  target_url: "https://example.com/public",
                  feedback_email: "creator@example.com",
                  created_at: "2026-01-01T00:00:00+00:00",
                  updated_at: "2026-01-02T00:00:00+00:00",
                },
              ],
            };
          },
        };
      },
    },
  };
  const response = await worker.fetch(
    new Request("https://dhvault.top/api/public/bootstrap"),
    env,
    { waitUntil() {} }
  );
  const data = await response.json();

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "public, max-age=60, stale-while-revalidate=300");
  assert.equal(data.entries.length, 1);
  assert.equal(data.entries[0].likeCount, 4);
  assert.equal(Object.hasOwn(data.entries[0], "likedBy"), false);
  assert.equal(Object.hasOwn(data.entries[0], "feedbackEmail"), false);
  assert.deepEqual(data.tags.contentTags, [{ tag: "模组", count: 1 }]);
});

test("public entries route uses the published catalog schema and only allows GET", async () => {
  const env = {
    DB: {
      prepare() {
        return {
          async all() {
            return {
              results: [
                {
                  id: "dhm_public",
                  title: "公开资源",
                  author: "作者",
                  content_tags: "not-json",
                  flavor_tags: JSON.stringify(["西幻"]),
                  recommend_value: 2,
                  like_count: 4,
                  summary: "公开简介",
                  cover_path: "/the-great-vault/covers/public.webp",
                  target_url: "https://example.com/public",
                  feedback_email: "creator@example.com",
                  created_at: "2026-01-01T00:00:00+00:00",
                  updated_at: "2026-01-02T00:00:00+00:00",
                },
              ],
            };
          },
        };
      },
    },
  };

  const response = await worker.fetch(
    new Request("https://dhvault.top/api/public/entries"),
    env,
    { waitUntil() {} }
  );
  const data = await response.json();

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8");
  assert.equal(response.headers.get("cache-control"), "public, max-age=60, stale-while-revalidate=300");
  assert.ok(Array.isArray(data.entries));
  assert.deepEqual(Object.keys(data.entries[0]), [
    "id",
    "title",
    "author",
    "contentTags",
    "flavorTags",
    "recommendValue",
    "likeCount",
    "summary",
    "coverPath",
    "targetUrl",
    "createdAt",
    "updatedAt",
  ]);
  assert.deepEqual(data.entries[0].contentTags, []);
  assert.deepEqual(data.entries[0].flavorTags, ["西幻"]);
  assert.equal(Object.hasOwn(data.entries[0], "feedbackEmail"), false);
  assert.equal(Object.hasOwn(data.entries[0], "likedBy"), false);
  assert.equal(Object.hasOwn(data.entries[0], "reviewNote"), false);

  const methodNotAllowed = await worker.fetch(
    new Request("https://dhvault.top/api/public/entries", { method: "POST" }),
    env,
    { waitUntil() {} }
  );
  assert.equal(methodNotAllowed.status, 405);
  assert.equal(methodNotAllowed.headers.get("allow"), "GET");

  const unauthenticatedAdmin = await worker.fetch(
    new Request("https://dhvault.top/api/admin/entries"),
    env,
    { waitUntil() {} }
  );
  assert.equal(unauthenticatedAdmin.status, 401);
});

test("sendRejectionNotice posts a Resend email when configured", async () => {
  const calls = [];
  const notification = await __test.sendRejectionNotice(
    {
      RESEND_API_KEY: "test_key",
      RESEND_FROM: "宏伟宝库 <review@mail.dhvault.top>",
      RESEND_REPLY_TO: "contact@dhvault.top",
    },
    {
      title: "社区投稿",
      targetUrl: "https://example.com/submission",
      feedbackEmail: "creator@example.com",
    },
    "请补充授权说明。",
    async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ id: "email_123" }), { status: 200 });
    }
  );

  assert.deepEqual(notification, { status: "sent", provider: "resend", messageId: "email_123" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.resend.com/emails");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.Authorization, "Bearer test_key");

  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.from, "宏伟宝库 <review@mail.dhvault.top>");
  assert.equal(body.to, "creator@example.com");
  assert.equal(body.reply_to, "contact@dhvault.top");
  assert.equal(body.subject, "宏伟宝库投稿需要调整：社区投稿");
  assert.match(body.text, /你好，感谢你向匕首之心-宏伟宝库提交「社区投稿」。/);
  assert.match(body.text, /请补充授权说明。/);
  assert.match(body.html, /请补充授权说明。/);
});

test("normalizeSubmission requires feedback email", () => {
  assert.throws(
    () => __test.normalizeSubmission({
      title: "缺邮箱投稿",
      targetUrl: "https://example.com/no-email",
    }, { existingIds: new Set() }),
    /feedbackEmail is required/
  );
});

test("normalizeSubscriberEmail lowercases valid addresses and rejects invalid input", () => {
  assert.equal(__test.normalizeSubscriberEmail(" Reader@Example.COM "), "reader@example.com");
  assert.throws(() => __test.normalizeSubscriberEmail("not-an-email"), /valid email address/);
  assert.throws(() => __test.normalizeSubscriberEmail(""), /email is required/);
});

test("cancelNotificationSubscription removes the normalized address", async () => {
  const calls = [];
  const env = {
    DB: {
      prepare(sql) {
        calls.push({ sql });
        return {
          bind(email) {
            calls[0].email = email;
            return {
              async run() {
                return { meta: { changes: 1 } };
              },
            };
          },
        };
      },
    },
  };

  const result = await __test.cancelNotificationSubscription(env, { email: " Reader@Example.COM " });

  assert.deepEqual(result, { subscribed: false, unsubscribed: true });
  assert.match(calls[0].sql, /DELETE FROM notification_subscribers/);
  assert.equal(calls[0].email, "reader@example.com");
});

test("sendNewEntryNotifications reuses the review mail configuration and exact notice copy", async () => {
  const calls = [];
  const env = {
    RESEND_API_KEY: "test_key",
    RESEND_FROM: "宏伟宝库 <review@mail.dhvault.top>",
    RESEND_REPLY_TO: "contact@dhvault.top",
    DB: {
      prepare(sql) {
        assert.match(sql, /notification_subscribers/);
        return {
          async all() {
            return { results: [{ email: "one@example.com" }, { email: "two@example.com" }] };
          },
        };
      },
    },
  };

  const result = await __test.sendNewEntryNotifications(
    env,
    { title: "龙焰遗迹", author: "星火" },
    async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ id: "email_123" }), { status: 200 });
    }
  );

  assert.deepEqual(result, { status: "sent", total: 2, sent: 2, failed: 0 });
  assert.equal(calls.length, 2);
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.from, "宏伟宝库 <review@mail.dhvault.top>");
  assert.equal(body.to, "one@example.com");
  assert.equal(body.reply_to, "contact@dhvault.top");
  assert.equal(body.subject, "宏伟宝库新作品上线：龙焰遗迹");
  assert.equal(body.text, "您好：\n新作品 龙焰遗迹 ，作者：星火\n已上线宏伟宝库，敬请查阅。");
  assert.match(body.html, /<p>您好：<\/p><p>新作品 龙焰遗迹 ，作者：星火<\/p><p>已上线宏伟宝库，敬请查阅。<\/p>/);
});

test("sendRejectionNotice skips Resend when email or API key is missing", async () => {
  assert.deepEqual(
    await __test.sendRejectionNotice(
      { RESEND_API_KEY: "test_key" },
      { title: "无反馈邮箱", feedbackEmail: "" },
      "请修改。",
      async () => {
        throw new Error("fetch should not be called");
      }
    ),
    { status: "skipped", reason: "no_feedback_email" }
  );

  assert.deepEqual(
    await __test.sendRejectionNotice(
      {},
      { title: "未配置 Key", feedbackEmail: "creator@example.com" },
      "请修改。",
      async () => {
        throw new Error("fetch should not be called");
      }
    ),
    { status: "skipped", reason: "not_configured" }
  );
});

test("sendRejectionNotice reports Resend API errors without throwing", async () => {
  const notification = await __test.sendRejectionNotice(
    { RESEND_API_KEY: "test_key" },
    { title: "会失败的投稿", feedbackEmail: "creator@example.com" },
    "请修改。",
    async () => new Response(JSON.stringify({ message: "domain is not verified" }), { status: 403 })
  );

  assert.equal(notification.status, "failed");
  assert.equal(notification.reason, "send_failed");
  assert.equal(notification.message, "domain is not verified");
});

function createSelfServiceEnv() {
  const submissions = new Map();
  const reviews = [];
  const deletedCovers = [];

  let lastChanges = 0;
  function runStatement(sql, args) {
    if (/SELECT cover_path FROM submissions/i.test(sql)) {
      return { all: async () => ({ results: Array.from(submissions.values()).map(row => ({ cover_path: row.cover_path })) }) };
    }
    if (/SELECT id FROM submissions/i.test(sql)) {
      return { all: async () => ({ results: Array.from(submissions.keys()).map((id) => ({ id })) }) };
    }
    if (/SELECT id FROM submission_reviews/i.test(sql)) {
      return { all: async () => ({ results: reviews.map((item) => ({ id: item.id })) }) };
    }
    if (/INSERT INTO submissions/i.test(sql)) {
      return {
        run: async () => {
          submissions.set(args[0], {
            id: args[0],
            title: args[1],
            author: args[2],
            content_tags: args[3],
            flavor_tags: args[4],
            recommend_value: args[5],
            summary: args[6],
            cover_path: args[7],
            target_url: args[8],
            feedback_email: args[9],
            edit_token_hash: args[10],
            review_count: 0,
            created_at: args[11],
            updated_at: args[12],
          });
          return { meta: { changes: 1 } };
        },
      };
    }
    if (/SELECT [\s\S]* FROM submissions WHERE id = \?/i.test(sql)) {
      return { first: async () => submissions.get(args[0]) || null };
    }
    if (/UPDATE submissions/i.test(sql)) {
      return {
        run: async () => {
          const row = submissions.get(args[8]);
          if (!row) { lastChanges = 0; return { meta: { changes: 0 } }; }
          lastChanges = 1;
          row.title = args[0];
          row.author = args[1];
          row.content_tags = args[2];
          row.flavor_tags = args[3];
          row.summary = args[4];
          row.cover_path = args[5];
          row.target_url = args[6];
          row.updated_at = args[7];
          return { meta: { changes: 1 } };
        },
      };
    }
    if (/DELETE FROM submissions WHERE id = \?/i.test(sql)) {
      return {
        run: async () => {
          const existed = submissions.delete(args[0]);
          lastChanges = existed ? 1 : 0;
          return { meta: { changes: existed ? 1 : 0 } };
        },
      };
    }
    if (/INSERT INTO submission_reviews/i.test(sql)) {
      return {
        run: async () => {
          if (/WHERE changes\(\) > 0/.test(sql) && !lastChanges) return { meta: { changes: 0 } };
          reviews.push({
            id: args[0],
            submission_id: args[1],
            action: args[2],
            entry_id: args[3],
            title: args[4],
            review_note: args[12],
          });
          return { meta: { changes: 1 } };
        },
      };
    }
    throw new Error(`Unexpected SQL in self-service test: ${sql}`);
  }

  return {
    submissions,
    reviews,
    deletedCovers,
    env: {
      COVERS: {
        async delete(key) {
          deletedCovers.push(key);
        },
      },
      DB: {
        prepare(sql) {
          return {
            ...runStatement(sql, []),
            bind(...args) {
              return runStatement(sql, args);
            },
          };
        },
        async batch(statements) {
          const results = [];
          for (const statement of statements) {
            results.push(await statement.run());
          }
          return results;
        },
      },
    },
  };
}

test("submission self-service creates hashed edit token, preserves review_count on edit, blocks email change, and supports withdrawal", async () => {
  const { submissions, reviews, deletedCovers, env } = createSelfServiceEnv();

  const createRes = await worker.fetch(
    new Request("https://dhvault.top/api/public/submissions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "初版模组",
        author: "作者甲",
        contentTags: ["模组"],
        flavorTags: ["西幻"],
        summary: "初版简介",
        coverPath: "/the-great-vault/covers/pending/old.webp",
        targetUrl: "https://example.com/v1",
        feedbackEmail: "Author@Example.com",
      }),
    }),
    env,
    { waitUntil() {} }
  );
  assert.equal(createRes.status, 201);
  const created = await createRes.json();
  assert.ok(created.editToken && created.editToken.length >= 32);
  assert.equal(
    created.editUrl,
    `https://dhvault.top/?editSubmission=${encodeURIComponent(created.submission.id)}#token=${encodeURIComponent(created.editToken)}`
  );
  assert.equal(created.submission.feedbackEmail, "author@example.com");
  assert.equal("reviewCount" in created.submission, false);
  assert.equal("editTokenHash" in created.submission, false);

  const storedRow = submissions.get(created.submission.id);
  assert.ok(storedRow.edit_token_hash);
  assert.notEqual(storedRow.edit_token_hash, created.editToken);
  assert.equal(storedRow.edit_token_hash, await __test.hashSubmissionEditToken(created.editToken));

  // 模拟管理员已审阅 2 次，验证作者修改后不归零。
  storedRow.review_count = 2;

  const missingTokenRes = await worker.fetch(
    new Request(`https://dhvault.top/api/public/submissions/${created.submission.id}`),
    env,
    { waitUntil() {} }
  );
  assert.equal(missingTokenRes.status, 403);

  const wrongTokenRes = await worker.fetch(
    new Request(`https://dhvault.top/api/public/submissions/${created.submission.id}`, {
      headers: { "x-submission-edit-token": "wrong-token" },
    }),
    env,
    { waitUntil() {} }
  );
  assert.equal(wrongTokenRes.status, 403);

  const getRes = await worker.fetch(
    new Request(`https://dhvault.top/api/public/submissions/${created.submission.id}`, {
      headers: { "x-submission-edit-token": created.editToken },
    }),
    env,
    { waitUntil() {} }
  );
  assert.equal(getRes.status, 200);
  const fetched = await getRes.json();
  assert.equal(fetched.submission.title, "初版模组");

  const emailChangeRes = await worker.fetch(
    new Request(`https://dhvault.top/api/public/submissions/${created.submission.id}`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "x-submission-edit-token": created.editToken,
      },
      body: JSON.stringify({
        title: "改邮箱尝试",
        targetUrl: "https://example.com/v2",
        feedbackEmail: "other@example.com",
      }),
    }),
    env,
    { waitUntil() {} }
  );
  assert.equal(emailChangeRes.status, 400);
  assert.match((await emailChangeRes.json()).error, /feedbackEmail cannot be changed/);

  const updateRes = await worker.fetch(
    new Request(`https://dhvault.top/api/public/submissions/${created.submission.id}`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "x-submission-edit-token": created.editToken,
      },
      body: JSON.stringify({
        title: "修订版模组",
        author: "作者甲",
        contentTags: ["模组", "战役框架"],
        flavorTags: ["克苏鲁"],
        summary: "修订后简介",
        coverPath: "/the-great-vault/covers/pending/new.webp",
        targetUrl: "https://example.com/v2",
        feedbackEmail: "author@example.com",
      }),
    }),
    env,
    { waitUntil() {} }
  );
  assert.equal(updateRes.status, 200);
  const updated = await updateRes.json();
  assert.equal(updated.submission.title, "修订版模组");
  assert.equal(storedRow.review_count, 2);
  assert.equal(storedRow.feedback_email, "author@example.com");
  assert.deepEqual(deletedCovers, ["covers/pending/old.webp"]);
  assert.equal(reviews.at(-1).action, "submission_updated");
  assert.equal(reviews.at(-1).review_note, "作者自助修改");

  const withdrawRes = await worker.fetch(
    new Request(`https://dhvault.top/api/public/submissions/${created.submission.id}`, {
      method: "DELETE",
      headers: { "x-submission-edit-token": created.editToken },
    }),
    env,
    { waitUntil() {} }
  );
  assert.equal(withdrawRes.status, 200);
  assert.deepEqual(await withdrawRes.json(), { withdrawnId: created.submission.id });
  assert.equal(submissions.has(created.submission.id), false);
  assert.deepEqual(deletedCovers, ["covers/pending/old.webp", "covers/pending/new.webp"]);
  assert.equal(reviews.at(-1).action, "submission_withdrawn");
  assert.equal(reviews.at(-1).review_note, "作者自助撤回");

  const afterWithdrawRes = await worker.fetch(
    new Request(`https://dhvault.top/api/public/submissions/${created.submission.id}`, {
      headers: { "x-submission-edit-token": created.editToken },
    }),
    env,
    { waitUntil() {} }
  );
  assert.equal(afterWithdrawRes.status, 404);
});

test("sendSubmissionReceiptNotice sends edit link email via Resend when configured", async () => {
  const calls = [];
  const editUrl = "https://dhvault.top/?editSubmission=sub_12345678#token=secret_tok";
  const notification = await __test.sendSubmissionReceiptNotice(
    {
      RESEND_API_KEY: "test_key",
      RESEND_FROM: "宏伟宝库 <review@mail.dhvault.top>",
    },
    {
      title: "回执测试模组",
      feedbackEmail: "creator@example.com",
    },
    editUrl,
    async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ id: "email_receipt_1" }), { status: 200 });
    }
  );

  assert.deepEqual(notification, { status: "sent", provider: "resend", messageId: "email_receipt_1" });
  assert.equal(calls.length, 1);
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.subject, "宏伟宝库投稿已收到：回执测试模组");
  assert.ok(body.text.includes(editUrl));
  assert.ok(body.html.includes(`href="${editUrl}"`));
});

test("submission self-service migration and frontend hooks are present", async () => {
  const migrationSql = await readFile(new URL("../migrations/0007_submission_self_service.sql", import.meta.url), "utf8");
  const indexHtml = await readFile(new URL("../frontend/index.html", import.meta.url), "utf8");
  const adminHtml = await readFile(new URL("../frontend/admin/index.html", import.meta.url), "utf8");

  assert.match(migrationSql, /ALTER TABLE submissions ADD COLUMN edit_token_hash TEXT NOT NULL DEFAULT ''/);
  assert.match(migrationSql, /'submission_withdrawn'/);
  assert.match(indexHtml, /id="mySubmissionsBtn"/);
  assert.match(indexHtml, /id="submitModalWithdrawBtn"/);
  assert.match(indexHtml, /id="submitReceiptUrlInput"/);
  assert.match(adminHtml, /submission_withdrawn:\s*'投稿撤回'/);
});


test("author withdrawal preserves a cover referenced by another pending submission", async () => {
  const { env, deletedCovers, submissions } = createSelfServiceEnv();
  const payload = { title: "shared", targetUrl: "https://example.com", feedbackEmail: "author@example.com", coverPath: "/the-great-vault/covers/pending/shared.webp" };
  const victim = await __test.createSubmission(env, payload);
  const other = await __test.createSubmission(env, payload);
  submissions.get(victim.submission.id).cover_path = "/the-great-vault/covers/pending/nested/%73hared.webp";
  await __test.withdrawSubmissionByAuthor(env, other.submission.id, other.editToken);
  assert.ok(submissions.has(victim.submission.id));
  assert.deepEqual(deletedCovers, []);
});

for (const operation of ["update", "withdraw"]) {
  test(`author ${operation} returns 404 without history or cover deletion after concurrent removal`, async () => {
    const { env, submissions, reviews, deletedCovers } = createSelfServiceEnv();
    const created = await __test.createSubmission(env, { title: "before", targetUrl: "https://example.com", feedbackEmail: "author@example.com", coverPath: "/the-great-vault/covers/pending/shared.webp" });
    const originalBatch = env.DB.batch.bind(env.DB);
    env.DB.batch = async statements => {
      submissions.delete(created.submission.id);
      return originalBatch(statements);
    };
    const historyCount = reviews.length;
    await assert.rejects(() => operation === "update"
      ? __test.updateSubmissionByAuthor(env, created.submission.id, created.editToken, { title: "after", targetUrl: "https://example.com" })
      : __test.withdrawSubmissionByAuthor(env, created.submission.id, created.editToken), error => error.status === 404);
    assert.equal(reviews.length, historyCount);
    assert.deepEqual(deletedCovers, []);
  });
}
