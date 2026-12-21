// Archive: keeps a permanent copy, inside this dashboard, of chosen cars' GPS history from the provider.
// Every day from ARCHIVE_FROM up to today is fetched once (oldest first, one day at a time, slowly),
// stored complete (route with every tracker reading, stops, drives, events, totals) and gzipped.
// Today is refreshed every hour; once a day is over it is fetched one last time and kept for good.
import { DatabaseSync } from 'node:sqlite';
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';

const norm = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

export function openArchive(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS archive_days (
      vehicle TEXT NOT NULL, date TEXT NOT NULL, fetched_at INTEGER NOT NULL,
      complete INTEGER NOT NULL, kind TEXT NOT NULL, points INTEGER, km REAL, top_speed REAL,
      driving_sec INTEGER, stopped_sec INTEGER, first_t INTEGER, last_t INTEGER, bytes INTEGER, data BLOB,
      PRIMARY KEY (vehicle, date)
    );
    CREATE TABLE IF NOT EXISTS archive_cars (
      vehicle TEXT PRIMARY KEY, name TEXT, plate TEXT, imei TEXT, source TEXT,
      snapshot TEXT, meta TEXT, updated_at INTEGER
    );
  `);
  const q = {
    putDay: db.prepare(`INSERT OR REPLACE INTO archive_days VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`),
    getDay: db.prepare('SELECT * FROM archive_days WHERE vehicle = ? AND date = ?'),
    days: db.prepare(`SELECT date, fetched_at, complete, points, km, top_speed, driving_sec, stopped_sec, first_t, last_t, bytes
      FROM archive_days WHERE vehicle = ? ORDER BY date`),
    dayRange: db.prepare('SELECT date, kind, data FROM archive_days WHERE vehicle = ? AND date BETWEEN ? AND ? ORDER BY date'),
    putCar: db.prepare(`INSERT INTO archive_cars VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(vehicle) DO UPDATE SET
      name=excluded.name, plate=excluded.plate, imei=excluded.imei, source=excluded.source,
      snapshot=excluded.snapshot, meta=COALESCE(excluded.meta, archive_cars.meta), updated_at=excluded.updated_at`),
    cars: db.prepare('SELECT * FROM archive_cars ORDER BY name'),
    car: db.prepare('SELECT * FROM archive_cars WHERE vehicle = ?'),
  };
  const unpack = (row) => (row ? JSON.parse(zlib.gunzipSync(row.data).toString()) : null);
  return {
    putDay(vehicle, date, { complete, kind, data, stats }) {
      const buf = zlib.gzipSync(JSON.stringify(data));
      q.putDay.run(vehicle, date, Date.now(), complete ? 1 : 0, kind, stats.points, stats.km, stats.topSpeed,
        stats.drivingSec, stats.stoppedSec, stats.firstT, stats.lastT, buf.length, buf);
    },
    getDay(vehicle, date) {
      const row = q.getDay.get(vehicle, date);
      return row ? { kind: row.kind, complete: !!row.complete, fetchedAt: row.fetched_at, data: unpack(row) } : null;
    },
    days(vehicle) { return q.days.all(vehicle); },
    *range(vehicle, from, to) { for (const row of q.dayRange.iterate(vehicle, from, to)) yield { date: row.date, kind: row.kind, data: unpack(row) }; },
    putCar(v, meta) {
      q.putCar.run(v.id, v.name, v.plate || '', v.imei || '', v.source || '', JSON.stringify(v), meta ? JSON.stringify(meta) : null, Date.now());
    },
    cars() { return q.cars.all().map((c) => ({ ...c, snapshot: JSON.parse(c.snapshot || 'null'), meta: JSON.parse(c.meta || 'null') })); },
    car(vehicle) { const c = q.car.get(vehicle); return c && { ...c, snapshot: JSON.parse(c.snapshot || 'null'), meta: JSON.parse(c.meta || 'null') }; },
  };
}

// Background copier. getVehicles() gives the live cars; sourceOf(id) the provider client for a car.
export class Archiver {
  constructor({ archive, plates, fromDate, tzOffset, todayStr, getVehicles, sourceOf, log, gapSeconds = 20 }) {
    Object.assign(this, { archive, fromDate, tzOffset, todayStr, getVehicles, sourceOf, log, gapSeconds });
    this.plates = plates.map(norm).filter(Boolean);
    this.status = { running: false, lastError: null, lastRun: null, current: null };
    this.failures = new Map(); // vehicle|date -> count
  }

  matches(v) {
    const keys = [v.plate, v.name, v.imei].map(norm);
    return this.plates.some((p) => keys.some((k) => k && (k === p || k.includes(p))));
  }

  targets() { return this.getVehicles().filter((v) => this.matches(v)); }

  start() {
    const tick = async () => {
      let worked = false;
      try { worked = await this.step(); } catch (e) { this.status.lastError = e.message; this.log.warn('[archive]', e.message); }
      setTimeout(tick, (worked ? this.gapSeconds : 60) * 1000);
    };
    setTimeout(tick, 15000);
  }

  // Dates still to fetch for one car: missing or unfinished past days (oldest first), then today if stale.
  todo(v) {
    const have = new Map(this.archive.days(v.id).map((d) => [d.date, d]));
    const today = this.todayStr();
    const out = [];
    for (let d = this.fromDate; d < today; d = addDays(d, 1)) {
      const h = have.get(d);
      if (h && !h.complete && Date.now() - h.fetched_at < 6 * 3600000) continue; // empty day re-checked every 6 h
      if ((!h || !h.complete) && (this.failures.get(`${v.id}|${d}`) || 0) < 5) out.push(d);
    }
    const t = have.get(today);
    if (!t || Date.now() - t.fetched_at > 3600000) out.push(today);
    return out;
  }

  // Fetches one day for one car. Returns true when it did any work.
  async step() {
    this.status.lastRun = Date.now();
    for (const v of this.targets()) {
      const src = this.sourceOf(v.id);
      if (!src) continue;
      this.archive.putCar(v, src.objects?.[v.imei] || null);
      const date = this.todo(v)[0];
      if (!date) continue;
      this.status.running = true;
      this.status.current = { vehicle: v.id, name: v.name, date };
      try {
        await this.fetchDay(src, v, date);
        this.failures.delete(`${v.id}|${date}`);
        this.status.lastError = null;
      } catch (e) {
        const k = `${v.id}|${date}`;
        this.failures.set(k, (this.failures.get(k) || 0) + 1);
        this.status.lastError = `${v.name} ${date}: ${e.message}`;
        this.log.warn(`[archive] ${v.name} ${date} failed: ${e.message}`);
      } finally {
        this.status.running = false;
        this.status.current = null;
      }
      return true;
    }
    return false;
  }

  async fetchDay(src, v, date) {
    const from = new Date(`${date}T00:00:00${this.tzOffset}`);
    const to = new Date(from.getTime() + 86400000 - 1000);
    const over = to.getTime() < Date.now() - 15 * 60000; // the day is over (with 15 min for late uploads)
    // An empty past day is checked again for two days, in case the tracker uploads stored points late.
    let data, kind, stats;
    if (src.rawDay) {
      data = await src.rawDay(v.imei, from, to);
      kind = 'raw';
      const route = data.route || [];
      const ts = route.map((p) => src.parseTime(p[0])).filter(Boolean);
      stats = {
        points: route.length, km: Number(data.route_length) || 0, topSpeed: Number(data.top_speed) || 0,
        drivingSec: Number(data.drives_duration_time) || 0, stoppedSec: Number(data.stops_duration_time) || 0,
        firstT: ts[0] ?? null, lastT: ts.at(-1) ?? null,
      };
    } else {
      data = await src.history(v.imei, from, to);
      kind = 'built';
      const s = data.summary || {};
      stats = { points: data.route.length, km: s.distanceKm || 0, topSpeed: s.topSpeed || 0, drivingSec: s.drivingSec || 0, stoppedSec: s.stoppedSec || 0, firstT: data.route[0]?.[0] ?? null, lastT: data.route.at(-1)?.[0] ?? null };
    }
    const complete = over && (stats.points > 0 || Date.now() > to.getTime() + 2 * 86400000);
    this.archive.putDay(v.id, date, { complete, kind, data, stats });
    this.log.info(`[archive] saved ${v.name} ${date}: ${stats.points} points, ${stats.km} km${complete ? '' : ' (today, will refresh)'}`);
  }

  summary() {
    const today = this.todayStr();
    const total = daysBetween(this.fromDate, today) + 1;
    const cars = this.archive.cars().map((c) => {
      const days = this.archive.days(c.vehicle);
      return {
        id: c.vehicle, name: c.name, plate: c.plate, source: c.source, updatedAt: c.updated_at, snapshot: c.snapshot,
        saved: days.filter((d) => d.date >= this.fromDate).length,
        withData: days.filter((d) => d.points > 0).length,
        bytes: days.reduce((a, d) => a + (d.bytes || 0), 0),
        firstDataDate: days.find((d) => d.points > 0)?.date || null,
        days: days.map((d) => ({ date: d.date, complete: !!d.complete, points: d.points, km: d.km, topSpeed: d.top_speed, drivingSec: d.driving_sec, stoppedSec: d.stopped_sec, firstT: d.first_t, lastT: d.last_t, fetchedAt: d.fetched_at })),
      };
    });
    const live = this.targets().map((v) => v.id);
    return { plates: this.plates, fromDate: this.fromDate, today, totalDays: total, cars, liveMatches: live, status: this.status };
  }
}

export function addDays(date, n) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
function daysBetween(a, b) {
  return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);
}
