import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { statfsSync, statSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24);
const family = type => /^R160[AB]?$/.test(type || '') ? 'R160' : type;
const source = 'https://data.ny.gov/d/kir5-i9xt';
const carNumberOrder = new Intl.Collator(undefined, { numeric: true });
const eventRetentionSeconds = 7 * 86400;
const cleanupBatchLimit = 1000;
const cleanupBatchTargetMs = 250;
const busyTimeoutMs = 3000;
const journalSizeLimit = 64 * 1024 ** 2;
// Carry forward the reserve used by the retired fleet exporter.
const stateDiskReserve = 2 * 1024 ** 3;
const ingestHeadroom = 256 * 1024 ** 2;
const checkpointBacklogLimit = 16 * 1024 ** 2;
class FleetQueries {
  constructor(db) {
    this.current = new Map();
    this.db = db;
  }
  all(now) { return readFleetCars(this.db, now, this.current); }
  list(query, now) {
    const cars = this.all(now), groups = new Map();
    for (const car of cars) {
      // Never resurrect a historical formation as a current linked set.
      const group = query.view === 'cars' ? car.id : car.reporting ? car.last.consistId : car.fixedSet || car.id;
      const a = groups.get(group) || []; a.push(car); groups.set(group, a);
    }
    const terms = String(query.q || '').toLowerCase().trim().split(/\s+/).filter(Boolean);
    const rows = [...groups].map(([id, members]) => {
      const order = members.find(c => c.reporting)?.last.cars;
      members.sort((a, b) => order ? order.indexOf(a.id) - order.indexOf(b.id) : carNumberOrder.compare(a.number, b.number));
      return { id, cars: members, kind: id.startsWith('observed:') || id.startsWith('set:') ? 'consist' : 'car', reporting: members.some(c => c.reporting) };
    }).filter(row => row.cars.some(car => matchesCar(car, query, terms)))
      .sort((a, b) => Number(b.reporting) - Number(a.reporting) || carNumberOrder.compare(a.cars[0].number, b.cars[0].number) || a.id.localeCompare(b.id));
    const pages = Math.max(1, Math.ceil(rows.length / 100));
    const page = Math.min(pages, Math.max(1, Number(query.page) || 1));
    const facets = { equipment: new Set(), route: new Set(), yard: new Set() }, coverage = new Map();
    for (const car of cars) recordFacets(facets, coverage, car);
    return fleetPage(this.db, rows.slice((page - 1) * 100, page * 100), page, pages, rows.length, now, facets, coverage);
  }
  detail(id, now) {
    const members = JSON.parse(this.db.prepare('SELECT data FROM consists WHERE id=?').get(id)?.data || '[]');
    const cars = this.all(now).filter(c => c.id === id || c.fixedSet === id || members.includes(c.id));
    return fleetDetail(this.db, id, members, cars, now);
  }
  close() { this.db.close(); }
}

function matchesCar(c, query, terms) {
  return (!query.category || c.category === query.category) &&
    (!query.equipment || (query.equipment === 'unknown' ? !c.equipment : c.equipment.toLowerCase().includes(query.equipment.toLowerCase()))) &&
    (!query.route || (query.route === 'unknown' ? !c.last?.route : c.last?.route === query.route)) &&
    (!query.yard || (query.yard === 'unknown' ? !c.estimatedYard : c.estimatedYard?.name.toLowerCase().includes(query.yard.toLowerCase()))) &&
    (query.retired === 'true' || c.reporting || !/retired|scrapped|^\d{2}\/\d{2}\/\d{4}$/.test(c.lifecycle.toLowerCase())) &&
    (query.status !== 'reporting' || c.reporting) && (query.status !== 'unreported' || !c.reporting) &&
    terms.every(t => `${c.number} ${c.aliases.join(' ')} ${c.equipment} ${c.last?.location || ''} ${c.estimatedYard?.name || ''}`.toLowerCase().includes(t));
}

function recordFacets(facets, coverage, car) {
  if (car.equipment) facets.equipment.add(car.equipment);
  if (car.last?.route) facets.route.add(car.last.route);
  if (car.estimatedYard?.name) facets.yard.add(car.estimatedYard.name);
  coverage.set(car.category, (coverage.get(car.category) || 0) + 1);
}
function fleetPage(db, rows, page, pages, total, now, facets, coverage) {
  return { rows, page, pages, total, generatedAt: now,
    facets: { equipment: [...facets.equipment].sort(), route: [...facets.route].sort(), yard: [...facets.yard].sort() },
    coverage: ['passenger', 'sir', 'work', 'museum'].map(category => ({ category, count: coverage.get(category) || 0,
      note: category === 'passenger' ? 'Published NYCT roster plus observed cars; roster status may conflict.' : 'Partial documented inventory; live reporting is not guaranteed.' })),
    sources: [JSON.parse(db.prepare("SELECT data FROM meta WHERE key='roster'").get()?.data || 'null'), ...JSON.parse(db.prepare("SELECT data FROM meta WHERE key='supplement'").get()?.data || '[]')].filter(Boolean) };
}
function fleetDetail(db, id, members, cars, now, omitSingleCarDistinct = false) {
  if (members.length) {
    const order = cars.find(c => c.reporting && c.last?.consistId === id)?.last.cars || members;
    cars.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  }
  if (!cars.length) return undefined;
  const ids = cars.map(c => c.id), params = ids.map(() => '?').join(',');
  // A single car can link to each event at most once by the event_cars primary key.
  const distinct = omitSingleCarDistinct && ids.length === 1 ? '' : 'DISTINCT ';
  const history = db.prepare(`SELECT ${distinct}e.id,e.data,e.timestamp FROM events e JOIN event_cars ec ON ec.event_id=e.id WHERE ec.car_id IN (${params}) AND e.timestamp>=? ${members.length ? "AND json_extract(e.data, '$.consistId')=?" : ''} ORDER BY e.timestamp DESC LIMIT 200`).all(...ids, now - eventRetentionSeconds, ...(members.length ? [id] : [])).map(r => JSON.parse(r.data));
  return { cars, history, generatedAt: now };
}

export class FleetReader extends FleetQueries {
  constructor(file) {
    super(new DatabaseSync(file, { readOnly: true }));
    // Limit the second connection’s page cache and fail promptly on lock contention.
    this.db.exec('PRAGMA cache_size=-768; PRAGMA busy_timeout=0; PRAGMA temp_store=FILE; PRAGMA hard_heap_limit=8388608');
  }

  list(query, now) {
    const rules = readYardRules(this.db);
    const terms = String(query.q || '').toLowerCase().trim().split(/\s+/).filter(Boolean);
    const facets = { equipment: new Set(), route: new Set(), yard: new Set() };
    const coverage = new Map(), groups = new Map(), numbers = new Map();
    const formation = this.db.prepare("SELECT json_extract(last, '$.cars') AS cars FROM cars WHERE id=?");
    // Scan only the scalar fields needed for filters and grouping.
    // Full car and last-observation objects are decoded for the selected page.
    const states = this.db.prepare(`SELECT id,
      json_extract(data, '$.number') AS number, json_extract(data, '$.fixedSet') AS fixedSet,
      json_extract(data, '$.equipment') AS equipment, json_extract(data, '$.category') AS category,
      json_extract(data, '$.lifecycle') AS lifecycle, json_extract(data, '$.yard.name') AS yard,
      CASE WHEN ? THEN json_extract(data, '$.aliases') END AS aliases,
      json_extract(last, '$.timestamp') AS timestamp, json_extract(last, '$.consistId') AS consist,
      json_extract(last, '$.route') AS route, CASE WHEN ? THEN json_extract(last, '$.location') END AS location
      FROM cars ORDER BY rowid`).iterate(terms.length, terms.length);
    for (const state of states) {
      const reporting = isReporting(this.current, state.id, state.consist, state.timestamp, now);
      const groupId = query.view === 'cars' ? state.id : reporting ? state.consist : state.fixedSet || state.id;
      let group = groups.get(groupId);
      if (!group) {
        group = { id: groupId, reporting: false, matches: false, members: [] };
        groups.set(groupId, group);
      }
      if (reporting && !group.reporting && query.view !== 'cars') group.order = JSON.parse(formation.get(state.id).cars || 'null');
      group.reporting ||= reporting;
      group.members.push([state.id, state.number]);
      const estimated = state.yard || yardRule(rules, state.equipment, state.route, state.timestamp, now)?.name;
      const info = { number: state.number, equipment: state.equipment, category: state.category, lifecycle: state.lifecycle,
        reporting, last: { route: state.route, location: state.location }, estimatedYard: estimated ? { name: estimated } : undefined,
        aliases: terms.length ? JSON.parse(state.aliases) : [] };
      group.matches ||= matchesCar(info, query, terms);
      recordFacets(facets, coverage, info);
      const key = numberKey(state.id, state.number);
      numbers.set(key, (numbers.get(key) || 0) + 1);
    }

    const ordered = [...groups.values()].filter(group => group.matches);
    for (const group of ordered) {
      group.members.sort((a, b) => group.order
        ? group.order.indexOf(a[0]) - group.order.indexOf(b[0])
        : carNumberOrder.compare(a[1], b[1]));
    }
    ordered.sort((a, b) => Number(b.reporting) - Number(a.reporting) ||
      carNumberOrder.compare(a.members[0][1], b.members[0][1]) || a.id.localeCompare(b.id));
    const pages = Math.max(1, Math.ceil(ordered.length / 100));
    const page = Math.min(pages, Math.max(1, Number(query.page) || 1));
    const total = ordered.length;
    const selected = ordered.slice((page - 1) * 100, page * 100);
    ordered.length = 0;
    groups.clear();
    const loadCar = this.db.prepare('SELECT data,last FROM cars WHERE id=?');
    const rows = selected.map(group => ({
      id: group.id,
      cars: group.members.map(([id]) => addConflict(readFleetCar(loadCar.get(id), now, this.current, rules), numbers)),
      kind: group.id.startsWith('observed:') || group.id.startsWith('set:') ? 'consist' : 'car',
      reporting: group.reporting,
    }));
    return fleetPage(this.db, rows, page, pages, total, now, facets, coverage);
  }

  detail(id, now) {
    const members = JSON.parse(this.db.prepare('SELECT data FROM consists WHERE id=?').get(id)?.data || '[]');
    const rules = readYardRules(this.db);
    const matches = this.db.prepare(`SELECT data,last FROM cars
      WHERE id IN (SELECT value FROM json_each(?)) OR json_extract(data, '$.fixedSet')=? ORDER BY rowid`);
    const cars = Array.from(matches.iterate(JSON.stringify([id, ...members]), id), row => readFleetCar(row, now, this.current, rules));
    if (!cars.length) return undefined;
    const keys = cars.map(car => numberKey(car.id, car.number));
    const numbers = new Map(this.db.prepare(`SELECT (CASE WHEN instr(id,':') > 0 THEN substr(id,1,instr(id,':')-1) ELSE id END)
      || ':' || json_extract(data, '$.number') AS key, count(*) AS count
      FROM cars WHERE key IN (SELECT value FROM json_each(?)) GROUP BY key`).all(JSON.stringify(keys)).map(row => [row.key, row.count]));
    return fleetDetail(this.db, id, members, cars.map(car => addConflict(car, numbers)), now, true);
  }

  pin() {
    this.db.exec('BEGIN');
    try {
      // BEGIN is deferred until this SELECT establishes the WAL snapshot.
      this.db.prepare("SELECT data FROM meta WHERE key='observedAt'").get();
      return Math.floor(Date.now() / 1000);
    } catch (error) {
      this.release();
      throw error;
    }
  }

  release() { this.db.exec('ROLLBACK'); }

  read(action, input, now, current) {
    this.current = current;
    try { return this[action](input, now); }
    finally {
      this.current = new Map();
      this.release();
    }
  }
}

export class FleetStore extends FleetQueries {
  constructor(file) {
    super(new DatabaseSync(file));
    if (this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='migrations'").get()) {
      const version = this.db.prepare('SELECT MAX(version) AS v FROM migrations').get().v;
      if (version !== 1) { this.db.close(); throw new Error('Unsupported fleet schema; restore a compatible backup'); }
    }
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=${busyTimeoutMs};
      PRAGMA journal_size_limit=${journalSizeLimit};
      CREATE TABLE IF NOT EXISTS migrations(version INTEGER PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS cars(id TEXT PRIMARY KEY, data TEXT NOT NULL, last TEXT, signature TEXT);
      CREATE TABLE IF NOT EXISTS assertions(id TEXT PRIMARY KEY, car_id TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS consists(id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events(id TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS event_cars(event_id TEXT REFERENCES events(id) ON DELETE CASCADE, car_id TEXT, PRIMARY KEY(event_id, car_id));
      CREATE INDEX IF NOT EXISTS event_car_lookup ON event_cars(car_id);
      CREATE INDEX IF NOT EXISTS event_time ON events(timestamp);
      CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, data TEXT NOT NULL);
      INSERT OR IGNORE INTO migrations VALUES(1);`);
    if (this.db.prepare('SELECT MAX(version) AS v FROM migrations').get().v !== 1) throw new Error('Unsupported fleet schema; restore a compatible backup');
    const { file: dbFile } = this.db.prepare("SELECT file FROM pragma_database_list WHERE name='main'").get();
    this.dbFile = dbFile || null;
    const { version } = this.db.prepare('SELECT sqlite_version() AS version').get();
    const [major, minor] = version.split('.').map(Number);
    this.supportsCheckpointNoop = major > 3 || (major === 3 && minor >= 51);
    this.pageSize = this.db.prepare('PRAGMA page_size').get().page_size;
    this.walFrameBytes = this.pageSize + 24;
    this.lastCheckpoint = null;
    this.cleanupStatus = null;
  }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) {
      try { this.db.exec('ROLLBACK'); }
      catch { /* SQLite may already have rolled back the transaction. Preserve the original failure. */ }
      throw error;
    }
  }
  meta(key, data) { this.db.prepare('INSERT OR REPLACE INTO meta VALUES(?,?)').run(key, JSON.stringify(data)); }
  importRoster(rows, date, minimum = 4000) {
    if (!Array.isArray(rows) || rows.length < minimum || rows.some(r => !r.car_number || !r.car_class)) throw new Error('Incomplete fleet roster; retaining previous inventory');
    return this.transaction(() => {
      const groups = new Map();
      for (const raw of rows) {
        const number = String(raw.car_number), equipment = family(raw.car_class);
        const id = `nyct:${equipment}:${number}`;
        const variants = groups.get(id) || []; variants.push(raw); groups.set(id, variants);
        this.db.prepare('INSERT OR IGNORE INTO assertions VALUES(?,?,?)').run(hash(raw), id, JSON.stringify({ ...raw, source, date }));
      }
      for (const [id, variants] of groups) {
        const row = variants.reduce((a, b) => Object.keys(a).length > Object.keys(b).length ? a : b);
        const existing = this.db.prepare('SELECT data FROM cars WHERE id=?').get(id);
        const old = existing ? JSON.parse(existing.data) : {};
        const statuses = [...new Set(variants.map(r => r.retirement_date || 'Unknown'))];
        const facts = {}, conflicts = statuses.length > 1 ? [`Conflicting roster status: ${statuses.join(' / ')}`] : [];
        for (const key of new Set(variants.flatMap(r => Object.keys(r)))) {
          if (['car_number', 'car_class', 'retirement_date'].includes(key)) continue;
          const values = [...new Set(variants.map(r => r[key]).filter(v => v != null && v !== ''))];
          if (values.length > 1) { conflicts.push(`Conflicting ${key}: ${values.join(' / ')}`); facts[key] = 'Conflicting source records'; }
          else if (values.length) facts[key] = String(values[0]);
        }
        const described = String(row.object_description || '').match(/^R\d+[A-Z]?/)?.[0];
        if (described && family(described) !== family(row.car_class)) conflicts.push('Published description and equipment class disagree. Identity is not inferred from the description.');
        const data = { ...old, id, number: String(row.car_number), equipment: family(row.car_class),
          category: old.category || 'passenger', aliases: old.aliases || [],
          lifecycle: statuses.length > 1 ? 'Conflicting roster status' : statuses[0],
          facts,
          evidence: [{ url: source, date, note: 'Published inventory status is not a live service assignment.' }, ...(old.evidence || []).filter(e => e.url !== source)],
          conflicts };
        this.db.prepare('INSERT INTO cars(id,data) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(id, JSON.stringify(data));
      }
      this.meta('roster', { url: source, date, note: 'NYCT inventory; duplicates retained as source assertions, not extra physical cars.' });
      return groups.size;
    });
  }
  importSupplement(supplement) {
    this.transaction(() => {
      for (const car of supplement.cars) {
        if (!car.id || !car.number || !car.evidence?.length) throw new Error('Supplement needs identity and provenance');
        const old = this.db.prepare('SELECT data FROM cars WHERE id=?').get(car.id);
        const previous = old ? JSON.parse(old.data) : {};
        const data = { ...previous, ...car, lifecycle: previous.lifecycle || car.lifecycle,
          evidence: [...new Map([...(previous.evidence || []), ...car.evidence].map(e => [JSON.stringify(e), e])).values()] };
        this.db.prepare('INSERT INTO cars(id,data) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(car.id, JSON.stringify(data));
      }
      this.meta('supplement', supplement.sources);
      this.meta('yardRules', supplement.yardRules || []);
    });
  }
  observe(snapshots, now) {
    const current = new Map();
    this.transaction(() => {
      const claims = new Map();
      for (const s of snapshots) for (const c of s.cars) {
        const key = s.namespace + ':' + c.number;
        claims.set(key, (claims.get(key) || 0) + 1);
      }
      for (const s of snapshots) {
        if (s.observation.timestamp > now + 60 || now - s.observation.timestamp > 300 ||
          s.cars.some(c => claims.get(s.namespace + ':' + c.number) !== 1 || !c.type)) continue;
        const ids = s.cars.map(c => `${s.namespace}:${family(c.type)}:${c.number}`);
        const consistId = 'observed:' + hash([...ids].sort());
        this.db.prepare('INSERT OR IGNORE INTO consists VALUES(?,?)').run(consistId, JSON.stringify(ids));
        for (const id of ids) current.set(id, consistId);
        const observation = { ...s.observation, cars: ids, consistId };
        const signature = hash([consistId, ids, observation.route, observation.location, observation.tripKey]);
        const eventId = hash([signature, observation.timestamp]);
        let changed = false;
        for (let i = 0; i < ids.length; i++) {
          const id = ids[i], car = s.cars[i];
          const row = this.db.prepare('SELECT * FROM cars WHERE id=?').get(id);
          if (row?.last && JSON.parse(row.last).timestamp > observation.timestamp) continue;
          if (!row) {
            const data = { id, number: car.number, equipment: family(car.type), category: s.namespace === 'sir' ? 'sir' : 'passenger',
              aliases: [], lifecycle: 'Observed; roster unverified', evidence: [{ url: 'https://helium-prod.mylirr.org/v1/subway/trips', date: new Date(observation.timestamp * 1000).toISOString(), note: 'Unambiguous live equipment report' }] };
            this.db.prepare('INSERT INTO cars(id,data) VALUES(?,?)').run(id, JSON.stringify(data));
          }
          this.db.prepare('UPDATE cars SET last=?,signature=? WHERE id=?').run(JSON.stringify(observation), signature, id);
          if (row?.signature !== signature) changed = true;
        }
        if (changed) {
          this.db.prepare('INSERT OR IGNORE INTO events VALUES(?,?,?)').run(eventId, observation.timestamp, JSON.stringify(observation));
          for (const id of ids) this.db.prepare('INSERT OR IGNORE INTO event_cars VALUES(?,?)').run(eventId, id);
        }
      }
      this.meta('observedAt', now);
    });
    this.current = current;
  }
  clearCurrent() { this.current.clear(); }
  async cleanup(now, { defer = false, stopping = () => false, publish = () => {} } = {}) {
    const cutoff = now - eventRetentionSeconds;
    let batchSize = cleanupBatchLimit;
    let batchHeadroom = journalSizeLimit;
    let deletedEvents = 0;
    let oldestExpiredAt = null;
    let trimFinished = null;
    let walTruncated = null;
    let previousWal;
    const update = (state, reason = null, error = null) => {
      this.cleanupStatus = { state, reason, error, deletedEvents, oldestExpiredAt, trimFinished, walTruncated };
      publish();
    };
    try {
      const remove = this.db.prepare(`DELETE FROM events WHERE rowid IN (
        SELECT rowid FROM events WHERE timestamp<? ORDER BY timestamp LIMIT ?
      )`);
      const oldest = this.db.prepare('SELECT timestamp FROM events WHERE timestamp<? ORDER BY timestamp LIMIT 1');
      for (;;) {
        oldestExpiredAt = oldest.get(cutoff)?.timestamp ?? null;
        trimFinished = oldestExpiredAt === null;
        if (stopping()) return update('deferred', 'shutdown');
        if (defer) return update('deferred', 'operator-disabled');

        const freeBytes = this.freeDiskBytes();
        const minimumFreeBytes = stateDiskReserve + ingestHeadroom + batchHeadroom;
        if (freeBytes <= minimumFreeBytes) {
          return update('deferred', oldestExpiredAt === null ? 'checkpoint-low-space' : 'low-space');
        }
        if (freeBytes <= minimumFreeBytes + this.checkpointGrowthBytes()) {
          return update('deferred', 'checkpoint-low-space');
        }
        const wal = this.checkpointProgress();
        if (!wal) return update('deferred', 'checkpoint-backlog');
        if (previousWal && wal.log > previousWal.log) {
          if (oldestExpiredAt !== null && wal.log > wal.checkpointed && wal.checkpointed <= previousWal.checkpointed) {
            return update('deferred', 'wal-pinned');
          }
          batchHeadroom = Math.max(batchHeadroom, 2 * (wal.log - previousWal.log) * this.walFrameBytes);
          if (oldestExpiredAt !== null && freeBytes <= stateDiskReserve + ingestHeadroom + batchHeadroom) {
            return update('deferred', 'low-space');
          }
        }
        if (stopping()) return update('deferred', 'shutdown');
        if (oldestExpiredAt === null) {
          // The passive probe may have backfilled pages since the last space sample.
          if (this.freeDiskBytes() <= stateDiskReserve + ingestHeadroom + batchHeadroom + this.checkpointGrowthBytes()) {
            return update('deferred', 'checkpoint-low-space');
          }
          walTruncated = this.checkpointTruncate();
          return update('completed');
        }

        previousWal = wal;
        update('running');
        const started = performance.now();
        deletedEvents += this.withoutBusyWait(() => remove.run(cutoff, batchSize).changes);
        if (performance.now() - started > cleanupBatchTargetMs) batchSize = Math.max(1, Math.floor(batchSize / 2));
        // The delete and its cascades have committed. Give the worker a poll turn for pending messages.
        await setTimeout(1);
      }
    } catch (error) {
      update('failed', null, String(error));
      throw error;
    }
  }
  readWalStatus(limit, bytes = this.walSizeBytes()) {
    if (bytes === null) return 'wal-size-unavailable';
    if (bytes < limit) return 'below-limit';
    if (this.supportsCheckpointNoop) {
      const { busy, log, checkpointed } = this.withoutBusyWait(() => this.db.prepare('PRAGMA wal_checkpoint(NOOP)').get());
      if (!busy && log >= 0 && checkpointed >= 0 && (log === checkpointed || log * this.walFrameBytes + 32 < limit)) return 'reusable';
    }
    return 'wal-pressure';
  }
  checkpointForReads(limit) {
    const status = this.readWalStatus(limit);
    if (status === 'below-limit' || status === 'reusable') return status;
    const reserve = stateDiskReserve + ingestHeadroom + journalSizeLimit;
    if (this.freeDiskBytes() <= reserve + this.checkpointGrowthBytes()) return 'checkpoint-low-space';
    return this.checkpointTruncate() ? 'below-limit' : 'checkpoint-busy';
  }
  checkpointTruncate() {
    const { busy, log, checkpointed } = this.withoutBusyWait(() => this.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get());
    this.lastCheckpoint = { busy, logFrames: log, checkpointedFrames: checkpointed, ranAt: new Date().toISOString() };
    return busy === 0 && log === 0 && checkpointed === 0;
  }
  withoutBusyWait(fn) {
    this.db.exec('PRAGMA busy_timeout=0');
    try { return fn(); }
    finally { this.db.exec(`PRAGMA busy_timeout=${busyTimeoutMs}`); }
  }
  freeDiskBytes() {
    if (!this.dbFile) return Infinity;
    try {
      const { bavail, bsize } = statfsSync(this.dbFile);
      return bavail * bsize;
    } catch { throw new Error('Could not measure free space for fleet cleanup'); }
  }
  checkpointProgress() {
    // Older SQLite builds report actual frame counts through the guarded passive checkpoint.
    if (this.supportsCheckpointNoop) {
      const result = this.db.prepare('PRAGMA wal_checkpoint(NOOP)').get();
      if (result.busy) return null;
      if (result.log === result.checkpointed) return result;
    }
    const result = this.db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get();
    const backlog = (result.log - result.checkpointed) * this.walFrameBytes;
    return result.busy || backlog > checkpointBacklogLimit ? null : result;
  }
  checkpointGrowthBytes() {
    if (!this.dbFile) return 0;
    const { page_count: pages } = this.db.prepare('PRAGMA page_count').get();
    const file = statSync(this.dbFile, { throwIfNoEntry: false });
    if (!file) throw new Error('Could not measure fleet database allocation');
    const { size, blocks } = file;
    const allocated = Number.isFinite(blocks) ? Math.min(size, blocks * 512) : size;
    return Math.max(0, pages * this.pageSize - allocated);
  }
  walSizeBytes() {
    if (!this.dbFile) return 0;
    try { return statSync(this.dbFile + '-wal', { throwIfNoEntry: false })?.size ?? 0; }
    catch { return null; }
  }
  health() {
    return { walSizeBytes: this.walSizeBytes(), lastCheckpoint: this.lastCheckpoint,
      cleanup: this.cleanupStatus, sampledAt: new Date().toISOString() };
  }
  backup(destination) { this.db.prepare('VACUUM INTO ?').run(destination); }
}

function readYardRules(db) {
  return JSON.parse(db.prepare("SELECT data FROM meta WHERE key='yardRules'").get()?.data || '[]');
}
function isReporting(current, id, consist, timestamp, now) {
  return !!consist && current.get(id) === consist && now >= timestamp - 60 && now - timestamp <= 90;
}
function yardRule(rules, equipment, route, timestamp, now) {
  let match;
  for (const rule of rules) {
    const applies = rule.rosterAssignment ? rule.equipment?.includes(equipment)
      : route !== undefined && now - timestamp <= 30 * 86400 && rule.routes.includes(route) && (!rule.equipment || rule.equipment.includes(equipment));
    if (!applies) continue;
    if (match && match.name !== rule.name) return;
    match ||= rule;
  }
  return match;
}
function readFleetCar(row, now, current, rules) {
  const car = JSON.parse(row.data), last = row.last ? JSON.parse(row.last) : undefined;
  const reporting = isReporting(current, car.id, last?.consistId, last?.timestamp, now);
  const inferred = car.yard ? undefined : yardRule(rules, car.equipment, last?.route, last?.timestamp, now);
  return { ...car, last, reporting, estimatedYard: car.yard || (inferred ? { name: inferred.name, url: inferred.url, date: inferred.date, note: `Estimated from ${inferred.rosterAssignment ? `documented ${car.equipment} fleet assignment` : `last observed ${last.route} route`}; not a yard location report. ${inferred.note}` } : undefined) };
}
const numberKey = (id, number) => id.split(':')[0] + ':' + number;
function addConflict(car, numbers) {
  if (numbers.get(numberKey(car.id, car.number)) > 1) car.conflicts = [...(car.conflicts || []), 'Number reused or conflicting roster identity; equipment identities kept separate.'];
  return car;
}

// Shared materialization keeps public snapshots aligned with the live fleet model.
export function readFleetCars(db, now, current = new Map()) {
  const rules = readYardRules(db);
  const cars = db.prepare('SELECT data,last FROM cars').all().map(row => readFleetCar(row, now, current, rules));
  const numbers = new Map();
  for (const car of cars) { const key = numberKey(car.id, car.number); numbers.set(key, (numbers.get(key) || 0) + 1); }
  for (const car of cars) addConflict(car, numbers);
  return cars;
}
