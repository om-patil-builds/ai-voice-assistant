import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { UsageLimiter, extractClientIp, buildQuotaKey } from '../src/modules/voice/usageLimiter.js';
import { TurnManager } from '../src/modules/voice/turnManager.js';
import { app } from '../server.js';

test.after(async () => {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
});

test('UsageLimiter - extractClientIp handles proxy headers and IPv4-mapped IPv6', () => {
  assert.equal(
    extractClientIp({ headers: { 'x-forwarded-for': '203.0.113.5, 10.0.0.1' } }),
    '203.0.113.5'
  );
  assert.equal(extractClientIp({ socket: { remoteAddress: '::ffff:127.0.0.1' } }), '127.0.0.1');
  assert.equal(extractClientIp({ socket: { remoteAddress: '::1' } }), '127.0.0.1');
  assert.equal(buildQuotaKey({ clientIp: '203.0.113.5', sessionId: 's1' }), 'ip:203.0.113.5');
  assert.equal(buildQuotaKey({ clientIp: null, sessionId: 's1' }), 'session:s1');
});

test('UsageLimiter - enforces 15/15 daily turn cap per user and blocks 16th turn', async () => {
  const key = 'ip:test_quota_15_' + Date.now();
  await UsageLimiter.resetQuota(key);

  try {
    const initial = await UsageLimiter.getQuotaStatus(key, 15);
    assert.equal(initial.used, 0);
    assert.equal(initial.limit, 15);
    assert.equal(initial.remaining, 15);

    for (let i = 1; i <= 15; i++) {
      const res = await UsageLimiter.consumeTurn(key, 15);
      assert.equal(res.allowed, true, `Turn ${i} of 15 must be allowed`);
      assert.equal(res.used, i);
      assert.equal(res.remaining, 15 - i);
    }

    // 16th turn must be rejected
    const blocked = await UsageLimiter.consumeTurn(key, 15);
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.used, 15);
    assert.equal(blocked.remaining, 0);

    // STT uploads must also be blocked once 15/15 turns are used
    const sttBlocked = await UsageLimiter.checkAndConsumeStt(key, 15);
    assert.equal(sttBlocked.allowed, false);
    assert.equal(sttBlocked.remaining, 0);
  } finally {
    await UsageLimiter.resetQuota(key);
  }
});

test('UsageLimiter - refreshes daily so 3/15 used yesterday starts fresh 1..15 today', async () => {
  const key = 'ip:test_daily_refresh_' + Date.now();
  await UsageLimiter.resetQuota(key);

  const day1 = new Date('2026-12-25T10:00:00.000Z');
  const day2 = new Date('2026-12-26T00:01:00.000Z');

  try {
    // Use 3/15 on Day 1
    for (let i = 1; i <= 3; i++) {
      const r = await UsageLimiter.consumeTurn(key, 15, day1);
      assert.equal(r.allowed, true);
      assert.equal(r.used, i);
      assert.equal(r.remaining, 15 - i);
    }

    const endOfDay1 = await UsageLimiter.getQuotaStatus(key, 15, day1);
    assert.equal(endOfDay1.used, 3);
    assert.equal(endOfDay1.remaining, 12);

    // After daily refresh (Day 2), limit resets to 0/15 and starts fresh 1..15
    const startOfDay2 = await UsageLimiter.getQuotaStatus(key, 15, day2);
    assert.equal(startOfDay2.used, 0);
    assert.equal(startOfDay2.remaining, 15);

    const firstTurnDay2 = await UsageLimiter.consumeTurn(key, 15, day2);
    assert.equal(firstTurnDay2.allowed, true);
    assert.equal(firstTurnDay2.used, 1);
    assert.equal(firstTurnDay2.remaining, 14);
  } finally {
    await UsageLimiter.resetQuota(key);
  }
});

test('TurnManager - rejects 16th turn with DAILY_LIMIT_REACHED while still allowing local commands', async () => {
  const turnManager = new TurnManager();
  const clientIp = '198.51.100.' + Math.floor(Math.random() * 200 + 1);
  const sessionId = 'quota_tm_session_' + Date.now();
  const quotaKey = buildQuotaKey({ clientIp, sessionId });
  await UsageLimiter.resetQuota(quotaKey);

  try {
    // Consume all 15 turns
    for (let i = 0; i < 15; i++) {
      const res = await UsageLimiter.consumeTurn(quotaKey, 15);
      assert.equal(res.allowed, true);
    }

    // 16th normal question must be blocked cleanly without calling LLM
    const events = [];
    await turnManager.startTurn({
      sessionId,
      clientIp,
      turnId: 'turn_16_blocked',
      text: 'What is MERN stack?',
      sendEvent: (e) => events.push(e),
    });

    const limitErr = events.find((e) => e.type === 'error' && e.code === 'DAILY_LIMIT_REACHED');
    assert.ok(limitErr, 'Expected DAILY_LIMIT_REACHED error on 16th turn');
    assert.ok(limitErr.message.includes('15/15'));
    assert.equal(events.some((e) => e.type === 'assistant_delta'), false);

    // Standalone command ('stop') must still work without error
    const cmdEvents = [];
    await turnManager.startTurn({
      sessionId,
      clientIp,
      turnId: 'turn_cmd_allowed',
      text: 'stop',
      sendEvent: (e) => cmdEvents.push(e),
    });
    assert.ok(cmdEvents.some((e) => e.type === 'status' && e.state === 'IDLE'));
    assert.equal(cmdEvents.some((e) => e.type === 'error'), false);
  } finally {
    await UsageLimiter.resetQuota(quotaKey);
  }
});

test('REST API - /api/sessions/:id includes quota and /api/transcriptions returns 429 when 15/15 reached', async (t) => {
  const server = app.listen(0);
  t.after(() => server.close());
  const { port } = server.address();

  const fakeIp = '203.0.113.99';
  const quotaKey = buildQuotaKey({ clientIp: fakeIp });
  await UsageLimiter.resetQuota(quotaKey);

  try {
    // Verify GET /api/sessions/:id returns quota 0/15
    const sRes = await fetch(`http://localhost:${port}/api/sessions/quota_api_test`, {
      headers: { 'x-forwarded-for': fakeIp },
    });
    assert.equal(sRes.status, 200);
    const sJson = await sRes.json();
    assert.equal(sJson.quota.used, 0);
    assert.equal(sJson.quota.limit, 15);
    assert.equal(sJson.quota.remaining, 15);

    // Exhaust 15 turns for fakeIp
    for (let i = 0; i < 15; i++) {
      await UsageLimiter.consumeTurn(quotaKey, 15);
    }

    // POST /api/transcriptions must fail fast with 429 DAILY_LIMIT_REACHED
    const fd = new FormData();
    fd.append('audio', new Blob([Buffer.from('RIFF0000WAVE')], { type: 'audio/wav' }), 'test.wav');
    const sttRes = await fetch(`http://localhost:${port}/api/transcriptions`, {
      method: 'POST',
      headers: { 'x-forwarded-for': fakeIp },
      body: fd,
    });
    assert.equal(sttRes.status, 429);
    const sttErr = await sttRes.json();
    assert.equal(sttErr.code, 'DAILY_LIMIT_REACHED');
    assert.ok(sttErr.message.includes('15/15'));
  } finally {
    await UsageLimiter.resetQuota(quotaKey);
  }
});
