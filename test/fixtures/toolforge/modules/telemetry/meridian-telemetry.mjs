import { existsSync } from 'node:fs';

export const DEFAULT_MERIDIAN_DB = '';

function openReadOnly(dbPath) {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  return new DatabaseSync(dbPath, { readOnly: true });
}

export function collectMeridianTelemetry(dbPath) {
  if (!dbPath || !existsSync(dbPath)) {
    return { available: false, reason: 'db-missing' };
  }
  const db = openReadOnly(dbPath);
  try {
    const active = db.prepare(
      'SELECT app_name, started_at, last_seen_at, category FROM active_session ORDER BY last_seen_at DESC LIMIT 1'
    ).get() || null;
    return { available: true, active };
  } finally {
    db.close();
  }
}

export function collectMeridianDay(dbPath, day) {
  if (!dbPath || !existsSync(dbPath)) {
    return { available: false, reason: 'db-missing', day, summary: null };
  }
  const db = openReadOnly(dbPath);
  try {
    const summary = db.prepare(
      'SELECT day_local, insights_json, headline, plan_json, adherence_json, standup_json, fallback, generated_at FROM day_summaries WHERE day_local = ?'
    ).get(day) || null;
    return { available: true, day, summary };
  } finally {
    db.close();
  }
}

export function collectMeridianWeek(dbPath, endDay) {
  return {
    available: Boolean(dbPath && existsSync(dbPath)),
    end: endDay,
    days: Array.from({ length: 7 }, () => ({ day: endDay }))
  };
}
