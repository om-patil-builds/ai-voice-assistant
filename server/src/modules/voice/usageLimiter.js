import mongoose from 'mongoose';
import { UsageQuota } from '../../models/UsageQuota.js';
import { config } from '../../lib/config.js';
import { logger } from '../../lib/logger.js';

// In-memory fallback store keyed by `${key}:${dayKey}`
const memoryQuotas = new Map();

function isMongoConnected() {
  return mongoose.connection.readyState === 1;
}

function getCurrentDayKey(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function getNextUtcMidnightIso(date = new Date()) {
  const next = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1, 0, 0, 0));
  return next.toISOString();
}

function getExpiryDate(date = new Date()) {
  return new Date(date.getTime() + 48 * 60 * 60 * 1000);
}

/**
 * Normalize an IP address from Express or Node HTTP upgrade request.
 * @param {import('http').IncomingMessage | import('express').Request} req
 * @returns {string|null}
 */
export function extractClientIp(req) {
  if (!req) return null;
  const forwarded = req.headers?.['x-forwarded-for'];
  let ip = null;

  if (typeof forwarded === 'string' && forwarded.trim()) {
    ip = forwarded.split(',')[0].trim();
  } else if (Array.isArray(forwarded) && forwarded.length > 0) {
    ip = forwarded[0].trim();
  } else if (req.ip) {
    ip = req.ip;
  } else if (req.socket?.remoteAddress) {
    ip = req.socket.remoteAddress;
  }

  if (!ip) return null;
  if (ip === '::1') return '127.0.0.1';
  if (ip.startsWith('::ffff:')) return ip.slice(7);
  return ip;
}

/**
 * Build consistent quota identifier key for a visitor.
 * Uses client IP when available to prevent trivial session/Incognito resets.
 * @param {{ clientIp?: string|null, sessionId?: string|null }} params
 * @returns {string}
 */
export function buildQuotaKey({ clientIp = null, sessionId = null } = {}) {
  if (clientIp) return `ip:${clientIp}`;
  if (sessionId) return `session:${sessionId}`;
  return 'session:default_session';
}

function formatQuotaPayload(used, limit, resetsAt) {
  const unlimited = !Number.isFinite(limit) || limit <= 0;
  return {
    used,
    limit: unlimited ? 0 : limit,
    remaining: unlimited ? Infinity : Math.max(0, limit - used),
    unlimited,
    resetsAt,
  };
}

async function ensureMongoDoc(key, dayKey, now = new Date()) {
  await UsageQuota.updateOne(
    { key, dayKey },
    {
      $setOnInsert: {
        key,
        dayKey,
        turnsUsed: 0,
        sttRequests: 0,
        expiresAt: getExpiryDate(now),
      },
    },
    { upsert: true }
  );
}

export class UsageLimiter {
  /**
   * Read current daily quota status without consuming a turn.
   * @param {string} key
   * @param {number} [limitOverride]
   * @param {Date} [now]
   */
  static async getQuotaStatus(key, limitOverride = config.maxDailyTurnsPerUser, now = new Date()) {
    const limit = typeof limitOverride === 'number' ? limitOverride : config.maxDailyTurnsPerUser;
    const dayKey = getCurrentDayKey(now);
    const resetsAt = getNextUtcMidnightIso(now);

    if (!limit || limit <= 0) {
      return formatQuotaPayload(0, 0, resetsAt);
    }

    if (isMongoConnected()) {
      try {
        const doc = await UsageQuota.findOne({ key, dayKey }).lean();
        const used = doc?.turnsUsed || 0;
        return formatQuotaPayload(used, limit, resetsAt);
      } catch (err) {
        logger.error('Error reading UsageQuota from Mongo', err);
      }
    }

    const mem = memoryQuotas.get(`${key}:${dayKey}`);
    return formatQuotaPayload(mem?.turnsUsed || 0, limit, resetsAt);
  }

  /**
   * Atomically check and consume 1 chat turn for the day.
   * @param {string} key
   * @param {number} [limitOverride]
   * @param {Date} [now]
   */
  static async consumeTurn(key, limitOverride = config.maxDailyTurnsPerUser, now = new Date()) {
    const limit = typeof limitOverride === 'number' ? limitOverride : config.maxDailyTurnsPerUser;
    const dayKey = getCurrentDayKey(now);
    const resetsAt = getNextUtcMidnightIso(now);

    if (!limit || limit <= 0) {
      return { allowed: true, ...formatQuotaPayload(0, 0, resetsAt) };
    }

    if (isMongoConnected()) {
      try {
        await ensureMongoDoc(key, dayKey, now);
        const updated = await UsageQuota.findOneAndUpdate(
          { key, dayKey, turnsUsed: { $lt: limit } },
          { $inc: { turnsUsed: 1 } },
          { returnDocument: 'after' }
        ).lean();

        if (updated) {
          return { allowed: true, ...formatQuotaPayload(updated.turnsUsed, limit, resetsAt) };
        }

        const current = await UsageQuota.findOne({ key, dayKey }).lean();
        const used = current?.turnsUsed ?? limit;
        return { allowed: false, ...formatQuotaPayload(used, limit, resetsAt) };
      } catch (err) {
        logger.error('Error updating UsageQuota in Mongo', err);
      }
    }

    const memKey = `${key}:${dayKey}`;
    const mem = memoryQuotas.get(memKey) || { turnsUsed: 0, sttRequests: 0 };
    if (mem.turnsUsed >= limit) {
      return { allowed: false, ...formatQuotaPayload(mem.turnsUsed, limit, resetsAt) };
    }
    mem.turnsUsed += 1;
    memoryQuotas.set(memKey, mem);
    return { allowed: true, ...formatQuotaPayload(mem.turnsUsed, limit, resetsAt) };
  }

  /**
   * Guard STT uploads before calling Groq Whisper.
   * Allows STT only if daily chat turn quota still has remaining turns
   * (and keeps an upper STT request ceiling of 3x daily turns to prevent silent/spam abuse).
   * @param {string} key
   * @param {number} [limitOverride]
   */
  static async checkAndConsumeStt(key, limitOverride = config.maxDailyTurnsPerUser) {
    const limit = typeof limitOverride === 'number' ? limitOverride : config.maxDailyTurnsPerUser;
    const now = new Date();
    const dayKey = getCurrentDayKey(now);
    const resetsAt = getNextUtcMidnightIso(now);

    if (!limit || limit <= 0) {
      return { allowed: true, ...formatQuotaPayload(0, 0, resetsAt) };
    }

    const maxSttPerDay = limit * 3;

    if (isMongoConnected()) {
      try {
        await ensureMongoDoc(key, dayKey, now);
        const updated = await UsageQuota.findOneAndUpdate(
          { key, dayKey, turnsUsed: { $lt: limit }, sttRequests: { $lt: maxSttPerDay } },
          { $inc: { sttRequests: 1 } },
          { returnDocument: 'after' }
        ).lean();

        if (updated) {
          return { allowed: true, ...formatQuotaPayload(updated.turnsUsed, limit, resetsAt) };
        }

        const current = await UsageQuota.findOne({ key, dayKey }).lean();
        const used = current?.turnsUsed ?? limit;
        return { allowed: false, ...formatQuotaPayload(used, limit, resetsAt) };
      } catch (err) {
        logger.error('Error checking STT UsageQuota in Mongo', err);
      }
    }

    const memKey = `${key}:${dayKey}`;
    const mem = memoryQuotas.get(memKey) || { turnsUsed: 0, sttRequests: 0 };
    if (mem.turnsUsed >= limit || mem.sttRequests >= maxSttPerDay) {
      return { allowed: false, ...formatQuotaPayload(mem.turnsUsed, limit, resetsAt) };
    }
    mem.sttRequests += 1;
    memoryQuotas.set(memKey, mem);
    return { allowed: true, ...formatQuotaPayload(mem.turnsUsed, limit, resetsAt) };
  }

  /**
   * Reset quota for a specific key (primarily for automated tests).
   * @param {string} key
   */
  static async resetQuota(key) {
    const dayKey = getCurrentDayKey();
    memoryQuotas.delete(`${key}:${dayKey}`);
    if (isMongoConnected()) {
      try {
        await UsageQuota.deleteMany({ key });
      } catch (err) {
        logger.error('Error resetting UsageQuota in Mongo', err);
      }
    }
  }
}
