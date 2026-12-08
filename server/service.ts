import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { bundledCatalog, regionalCatalog, fromSocrata, makeCatalog } from './catalog';
import { decode } from './decode';
import { FEED_ROUTES, normalizeFeed, normalizeAlerts, buildBoard, nowSeconds } from './transit';
import type { Board, ServiceAlert, SourceState, StationContext, Train } from '../shared/types';
import { enrichSchedule, type Schedules } from './schedules';
import { HELIUM_URL, normalizeConsists, enrichConsist, type ConsistTrip } from './consists';
import { FleetService, fleetSnapshot } from './fleet';
import { FleetOfflineService } from './fleet-offline';
import { FleetPackService } from './fleet-pack';
import { ChangeDetector } from './changes';
import { SlowZoneService, SLOW_ZONES_URL, decodeSlowZones } from './slow-zones';

import { PATH_URL, normalizePath } from './path';
import { NjtLiveService } from './njt-live';
import type { TrackMapSnapshot, TrackMapTopology } from '../shared/track-map';
import { TrackMapPlacement } from './track-map';
import { loadTrackMapTopology, validateTrackMapTopology } from './track-map-data';

const upstream = 'https://api-endpoint.mta.info/Dataservice/mtagtfsfeeds/';
export interface FeedSlot { state: SourceState; raw?: any; trains: Map<string, Train>; digest?: string }
export class TransitService {
  catalog = bundledCatalog;
  slots = new Map<string, FeedSlot>();
  alerts: ServiceAlert[] = [];
  boards = new Map<string, Board>();
  details = new Map<string, { train: Train; raw: unknown; source: { state: SourceState; header: unknown } }>();
  entrances: Record<string, string>[] = [];
  equipment: Record<string, string>[] = [];
  outages: Record<string, string>[] = [];
  contextStates = new Map<string, SourceState>();
  timers = new Set<ReturnType<typeof setTimeout>>();
  stopped = false;
  revision = 0;
  schedules?: Schedules;
  consists = new Map<string, ConsistTrip>();
  fleet?: FleetService;
  offline?: FleetOfflineService;
  packs?: FleetPackService;
  consistState: SourceState = { id: 'helium', timestamp: null, fetchedAt: null, error: null };
  scheduleWorker?: Worker;
  changeDetector = new ChangeDetector();
  slowZones = new SlowZoneService();
  readonly cacheDir: string;
  readonly njt: NjtLiveService;
	readonly trackMap?: TrackMapPlacement;
	readonly trackMapVersion?: string;
	private trackMapFailed = false;
	private trackMapCache?: { revision: number; slowZoneRevision: number; now: number; value: TrackMapSnapshot };
  constructor(readonly options: { fixtureDir?: string; cacheDir?: string; fetcher?: typeof fetch; njtCredentials?: { username: string; password: string }; trackMapTopology?: TrackMapTopology | null } = {}) {
    this.cacheDir = options.cacheDir || process.env.STATE_DIR || 'state';
    const credentials = options.njtCredentials ?? (process.env.NJT_ENABLED === '0' ? undefined : {
      username: process.env.NJT_USERNAME || '', password: process.env.NJT_PASSWORD || '',
    });
    this.njt = new NjtLiveService({ cacheDir: this.cacheDir, credentials, fetcher: options.fetcher, onUpdate: () => this.refreshBoards() });
    if (this.njt.enabled) this.catalog = this.catalog.map(station => {
      if (!station.id.startsWith('njt-lr-')) return station;
      const { departureMode: _directory, ...connected } = station;
      return connected;
    });
    for (const id of [...Object.keys(FEED_ROUTES), 'subway-alerts', 'path']) this.slots.set(id, { state: { id, timestamp: null, fetchedAt: null, error: null }, trains: new Map() });
		try {
			const topology = options.trackMapTopology === undefined ? loadTrackMapTopology() : options.trackMapTopology;
			if (topology) { this.trackMap = new TrackMapPlacement(validateTrackMapTopology(topology)); this.trackMapVersion = topology.mapVersion; }
		} catch { /* Departure boards remain usable when a map asset is invalid. */ }
  }
	get trackMapAvailable() { return !!this.trackMap && !this.trackMapFailed; }
	mapSnapshot(now = nowSeconds()): TrackMapSnapshot | undefined {
		if (!this.trackMap) return;
		if (this.trackMapCache?.revision === this.revision && this.trackMapCache.slowZoneRevision === this.slowZones.revision && this.trackMapCache.now === now) return this.trackMapCache.value;
		try {
			const slots = [...this.slots.values()].filter(slot => slot.state.id in FEED_ROUTES && slot.state.id !== 'gtfs-si');
			const value = this.trackMap.snapshot(slots.flatMap(slot => [...slot.trains.values()]), slots.map(slot => ({ ...slot.state })), now, this.schedules, this.slowZones);
			this.trackMapCache = { revision: this.revision, slowZoneRevision: this.slowZones.revision, now, value };
			this.trackMapFailed = false;
			return value;
		} catch {
			// A bad placement must not stop refreshBoards or leak an older live snapshot.
			this.trackMapCache = undefined;
			this.trackMapFailed = true;
			return undefined;
		}
	}
  async request(url: string) {
    const result = await (this.options.fetcher || fetch)(url, { signal: AbortSignal.timeout(12000), headers: { 'User-Agent': 'SubwaysForNerds/0.1' } });
    if (!result.ok) throw new Error(`Upstream HTTP ${result.status}`);
    return result;
  }
  async persist(name: string, value: unknown) {
    await mkdir(this.cacheDir, { recursive: true });
    const file = path.join(this.cacheDir, `${name}.json`);
    await writeFile(file + '.tmp', JSON.stringify(value));
    await rename(file + '.tmp', file);
  }
  async restore(name: string): Promise<any | undefined> {
    try { return JSON.parse(await readFile(path.join(this.cacheDir, `${name}.json`), 'utf8')); } catch { return undefined; }
  }
  refreshBoards(now = nowSeconds()) {
    const states = [...this.slots.values()].map(s => ({ ...s.state }));
    states.push({ ...this.consistState });
    const all = [...this.slots.values()].flatMap(s => [...s.trains.values()]);
    const names = new Map(this.catalog.flatMap(s => s.parts.map(p => [p.id, p.name] as const)));
    for (const train of all) this.changeDetector.enrich(train, this.alerts, this.slots.get('subway-alerts')?.state, this.schedules, now, names, !!this.contextStates.get('schedules')?.error, !!this.slots.get(train.feed)?.state.error);
    this.changeDetector.prune(now);
    for (const train of all) enrichConsist(train, this.consists, now);
    for (const train of all) this.slowZones.enrich(train, now);
    this.slowZones.prune(now);
    this.fleet?.observe(all.filter(t => !this.slots.get(t.feed)?.state.error && !this.consistState.error).flatMap(t => { const s = fleetSnapshot(t, now); return s ? [s] : []; }), now);
    const partToStation = new Map(this.catalog.flatMap(s => s.parts.map(p => [p.id, s.id] as const)));
    const byStation = new Map<string, Train[]>();
    for (const t of all) {
      for (const id of new Set(t.stops.map(s => partToStation.get(s.id.replace(/[NS]$/, ''))).filter(Boolean))) {
        const group = byStation.get(id!) || []; group.push(t); byStation.set(id!, group);
      }
    }
    const boards = new Map<string, Board>();
    for (const s of this.catalog) boards.set(s.id, this.njt.enabled && s.id.startsWith('njt-lr-') ? this.njt.board(s, now) : buildBoard(s, byStation.get(s.id) || [], states, this.alerts, this.catalog, now, this.schedules));
    this.boards = boards;
    this.details.clear();
    for (const slot of this.slots.values()) for (const train of slot.trains.values()) {
      const raw = slot.raw?.entity?.filter((e: any) => (e.trip_update?.trip?.trip_id || e.vehicle?.trip?.trip_id) === train.tripId);
      this.details.set(train.key, { train, raw, source: { state: { ...slot.state }, header: slot.raw?.header } });
    }
    if (this.njt.enabled) for (const [key, detail] of this.njt.details()) this.details.set(key, detail);
    this.revision++;
		// Observe feed transitions even while no client has the map open.
		this.mapSnapshot(now);
  }
  acceptConsists(raw: unknown, fetchedAt: number) {
    this.consists = normalizeConsists(raw, fetchedAt);
    this.consistState = { id: 'helium', timestamp: Math.max(0, ...[...this.consists.values()].map(t => t.consist.updatedAt)) || null, fetchedAt, error: null };
    this.refreshBoards();
  }
  async refreshConsists() {
    try {
      const response = await this.request(HELIUM_URL);
      this.acceptConsists(await response.json(), nowSeconds());
    } catch (error) {
      this.consistState.error = String(error);
      // Keep a recent successful result only until its independent expiry.
      this.refreshBoards();
      throw error;
    }
  }
  accept(id: string, raw: any, fetchedAt: number) {
    const slot = this.slots.get(id)!;
    const pathTrains = id === 'path' ? normalizePath(raw) : undefined;
    const timestamp = pathTrains ? Math.max(0, ...[...pathTrains.values()].map(t => t.timestamp)) || fetchedAt : Number(raw.header?.timestamp);
    if (!Number.isFinite(timestamp) || timestamp <= 0) throw new Error('Feed missing a valid timestamp');
    if (slot.state.timestamp != null && timestamp < slot.state.timestamp) throw new Error('Feed timestamp regressed');
    const changed = timestamp !== slot.state.timestamp;
    const recovered = !!slot.state.error;
    slot.state = { id, timestamp, fetchedAt, error: null };
    if (!changed && !recovered && id !== 'path') return;
    slot.raw = raw;
    if (id === 'subway-alerts') this.alerts = normalizeAlerts(raw);
    else {
      slot.trains = pathTrains || normalizeFeed(id, raw, this.catalog);
      for (const train of slot.trains.values()) enrichSchedule(train, this.schedules);
    }
    this.refreshBoards();
  }
  schedule(task: () => Promise<void>, interval: number) {
    let failures = 0;
    const run = async () => {
      if (this.stopped) return;
      try { await task(); failures = 0; } catch (error) { failures++; console.warn(String(error)); }
      if (this.stopped) return;
      const delay = failures ? Math.min(interval * 2 ** Math.min(failures, 4), 300000) : interval;
      const timer = setTimeout(() => { this.timers.delete(timer); void run(); }, delay);
      this.timers.add(timer);
    };
    void run();
  }
  async start() {
    if (this.options.fixtureDir) {
      for (const id of this.slots.keys()) {
        try {
          const raw = JSON.parse(await readFile(path.join(this.options.fixtureDir, id, '01.json'), 'utf8'));
          this.accept(id, raw, nowSeconds());
        } catch (error) { this.slots.get(id)!.state.error = String(error); }
      }
      this.refreshBoards();
      return;
    }
    this.startFleet();
    const restoredSchedules = this.refreshSchedules(true).catch(() => { /* Missing/old cache is rebuilt by the independent poller. */ });
    await Promise.all([...this.slots.keys()].map(async id => {
      const cached = await this.restore(id);
      if (cached) try { this.accept(id, cached.raw, cached.fetchedAt); } catch { /* Ignore corrupt cache. */ }
    }));
    this.refreshBoards();
    // Large cached feeds are decoded synchronously during restoration. Open the
    // first NJT connection afterward so startup work cannot consume its timeout.
    this.startNjt();
    for (const id of this.slots.keys()) this.schedule(async () => {
      const slot = this.slots.get(id)!;
      try {
        const url = id === 'path' ? PATH_URL + '?timeStamp=' + Date.now() : upstream + (id === 'subway-alerts' ? 'camsys%2Fsubway-alerts' : `nyct%2F${id}`);
        const response = await this.request(url), bytes = new Uint8Array(await response.arrayBuffer());
        const digest = createHash('sha256').update(bytes).digest('hex');
        if (digest === slot.digest) {
          const recovering = !!slot.state.error;
          slot.state.fetchedAt = nowSeconds(); slot.state.error = null;
          if (recovering) this.refreshBoards();
          return;
        }
        const raw = id === 'path' ? JSON.parse(new TextDecoder().decode(bytes)) : decode(bytes, id === 'subway-alerts');
        this.accept(id, raw, nowSeconds()); slot.digest = digest;
        await this.persist(id, { raw, fetchedAt: slot.state.fetchedAt });
      } catch (error) { slot.state.error = String(error); this.refreshBoards(); throw error; }
    }, id === 'subway-alerts' ? 60000 : 15000);
    this.startContext();
    this.schedule(() => this.refreshConsists(), 10000);
    this.schedule(async () => { await restoredSchedules; await this.refreshSchedules(); }, 3600000);
    this.schedule(() => this.refreshSlowZones(), 21600000);
  }
  async refreshSlowZones() {
    const zones = this.slowZones;
    if (!zones.dataThrough) {
      const cached = await this.restore('slow-zones');
      if (cached) try { zones.restore(cached); this.refreshBoards(); } catch { /* An incompatible cache is replaced by the next fetch. */ }
    }
    try {
      const response = await (this.options.fetcher || fetch)(SLOW_ZONES_URL, { signal: AbortSignal.timeout(30000),
        headers: { 'User-Agent': 'SubwaysForNerds/0.1', ...(zones.etag && zones.dataThrough ? { 'If-None-Match': zones.etag } : {}) } });
      const fetchedAt = nowSeconds();
      if (response.status === 304 && zones.dataThrough) { zones.state = { ...zones.state, fetchedAt, error: null }; return; }
      if (!response.ok) throw new Error(`Upstream HTTP ${response.status}`);
      const rows = await decodeSlowZones(new Uint8Array(await response.arrayBuffer()));
      const modified = response.headers.get('last-modified');
      zones.accept(rows, { fetchedAt, timestamp: modified && Number.isFinite(Date.parse(modified)) ? Date.parse(modified) / 1000 : fetchedAt,
        etag: response.headers.get('etag') || undefined, minimumRows: 1000 });
      await this.persist('slow-zones', zones.snapshot());
      this.refreshBoards();
    } catch (error) { zones.state.error = String(error); throw error; }
  }
  startNjt() {
    if (!this.njt.enabled) return;
    // Restore independently of MTA. Product GTFS supplies identities only.
    const initialized = this.njt.restore().then(() => this.njt.refreshStatic());
    initialized.catch(() => { /* Independent pollers expose their own failures. */ });
    let initialStaticPoll = true;
    this.schedule(async () => {
      if (initialStaticPoll) { initialStaticPoll = false; await initialized; return; }
      await this.njt.refreshStatic();
    }, 86400000);
    this.schedule(async () => { await initialized.catch(() => {}); await this.njt.refreshPredictions(); }, 30000);
    this.schedule(async () => { await initialized.catch(() => {}); await this.njt.refreshPositions(); }, 30000);
  }
  startFleet() {
    if (this.fleet) return;
    const fleetFile = path.join(this.cacheDir, 'fleet.sqlite');
    this.fleet = new FleetService(fleetFile);
    this.offline = new FleetOfflineService(fleetFile, path.join(this.cacheDir, 'fleet-offline'));
    this.packs = new FleetPackService(fleetFile, path.join(this.cacheDir, 'fleet-offline-v2'));
    void this.fleet.ready.then(() => this.stopped ? undefined : this.offline!.start()).catch(error => { if (this.offline) this.offline.error = String(error); });
    void this.fleet.ready.then(() => this.stopped ? undefined : this.packs!.start()).catch(error => { if (this.packs) this.packs.error = String(error); });
    this.schedule(async () => {
      await this.fleet!.ready;
      const response = await this.request('https://data.ny.gov/resource/kir5-i9xt.json?$limit=50000');
      const rows = await response.json();
      if (!Array.isArray(rows) || rows.length >= 50000) throw new Error('Fleet inventory exceeds import limit');
      await this.fleet!.call('importRoster', rows, new Date().toISOString().slice(0, 10));
    }, 86400000);
    let lastWalStatus = 'unknown';
    this.schedule(async () => {
      const health = this.fleet!.walHealth();
      if (health.status !== lastWalStatus && health.status !== 'ok') console.warn('Fleet WAL health:', JSON.stringify(health));
      lastWalStatus = health.status;
    }, 60000);
    let nextCleanupAt = 0;
    this.schedule(async () => {
      const now = nowSeconds();
      if (now < nextCleanupAt) return;
      while (!this.stopped) {
        const result = await this.fleet!.call<'more' | 'done' | 'deferred'>('cleanupBatch', now);
        if (result === 'deferred') return; // Retry in one minute without pinning a reader.
        if (result === 'done') { nextCleanupAt = now + 86400; return; }
        // Each batch is a separate worker message/transaction: observation writes can interleave.
      }
    }, 60000);
  }
  startContext() {
    const jobs: { id: string; url: string; interval: number; apply: (r: any) => void }[] = [
      { id: 'stations', url: 'https://data.ny.gov/resource/39hk-dx4f.json?$limit=1000', interval: 86400000, apply: r => {
        const next = makeCatalog(r.map(fromSocrata)); if (next.length < 400) throw new Error('Incomplete station catalog');
        next.push(...regionalCatalog.map(station => {
          if (!this.njt.enabled || !station.id.startsWith('njt-lr-')) return station;
          const { departureMode: _directory, ...connected } = station;
          return connected;
        }));
        this.catalog = next;
        for (const [id, slot] of this.slots) if (slot.raw && id !== 'subway-alerts') {
          slot.trains = id === 'path' ? normalizePath(slot.raw) : normalizeFeed(id, slot.raw, next);
          for (const train of slot.trains.values()) enrichSchedule(train, this.schedules);
        }
        this.refreshBoards();
      } },
      { id: 'entrances', url: 'https://data.ny.gov/resource/i9wp-a4ja.json?$limit=10000', interval: 86400000, apply: r => { this.entrances = r; } },
      { id: 'equipment', url: upstream + 'nyct%2Fnyct_ene_equipments.json', interval: 60000, apply: r => { this.equipment = r; } },
      { id: 'outages', url: upstream + 'nyct%2Fnyct_ene.json', interval: 60000, apply: r => { this.outages = r; } },
    ];
    for (const job of jobs) {
      this.contextStates.set(job.id, { id: job.id, timestamp: null, fetchedAt: null, error: null });
      this.schedule(async () => {
        const state = this.contextStates.get(job.id)!;
        if (!state.timestamp) {
          const cached = await this.restore(job.id);
          if (cached) { job.apply(cached.rows); Object.assign(state, cached.state); }
        }
        try {
          const response = await this.request(job.url), rows = await response.json();
          if (!Array.isArray(rows)) throw new Error('Unexpected station context response');
          job.apply(rows);
          const modified = response.headers.get('last-modified');
          Object.assign(state, { timestamp: modified && Number.isFinite(Date.parse(modified)) ? Date.parse(modified) / 1000 : nowSeconds(), fetchedAt: nowSeconds(), error: null });
          await this.persist(job.id, { rows, state });
        } catch (error) { state.error = String(error); throw error; }
      }, job.interval);
    }
  }
  async refreshSchedules(restore = false) {
    const cacheFile = path.join(this.cacheDir, 'schedules.json');
    const worker = new Worker(new URL('./schedule-worker.mjs', import.meta.url), { workerData: restore ? { restore: cacheFile } : { cacheFile } });
    this.scheduleWorker = worker;
    await new Promise<void>((resolve, reject) => {
      worker.once('message', async (result) => {
        try {
          if (result.error) throw new Error(result.error);
          this.schedules = result;
          for (const slot of this.slots.values()) for (const train of slot.trains.values()) {
            delete train.scheduledPattern;
            enrichSchedule(train, result);
          }
          this.contextStates.set('schedules', { id: 'schedules', timestamp: result.timestamp, fetchedAt: nowSeconds(), error: null });
          this.refreshBoards();
          resolve();
        } catch (error) { reject(error); }
      });
      worker.once('error', reject);
      worker.once('exit', code => { if (code !== 0) reject(new Error(`Schedule worker exited ${code}`)); });
    }).catch(error => {
      const previous = this.contextStates.get('schedules');
      this.contextStates.set('schedules', { id: 'schedules', timestamp: previous?.timestamp ?? null, fetchedAt: previous?.fetchedAt ?? null, error: String(error) });
      this.refreshBoards();
      throw error;
    });
  }
  context(id: string): StationContext | undefined {
    const station = this.catalog.find(s => s.id === id); if (!station) return;
    if (id.startsWith('path-') || id.startsWith('njt-lr-') || station.departureMode === 'external') return { entrances: [], equipment: [], outages: [], sources: [] };
    const equipment = this.equipment.filter(e => String(e.stationcomplexid) === id || station.parts.some(p => e.elevatorsgtfsstopid?.split(/[ ,/]+/).includes(p.id)));
    const ids = new Set(equipment.map(e => e.equipmentno));
    return { entrances: this.entrances.filter(e => String(e.complex_id) === id), equipment,
      outages: this.outages.filter(e => ids.has(e.equipment || e.equipmentno)), sources: [...this.contextStates.values()] };
  }
  async stop() { this.stopped = true; for (const timer of this.timers) clearTimeout(timer); this.timers.clear(); await this.scheduleWorker?.terminate(); await this.offline?.stop(); await this.packs?.stop(); await this.fleet?.close().catch(() => {}); }
}
