// 现场导诊服务：接收手机侧与网关侧来件，维护分区换线状态，给出可追查的引导决策。
import {
  STREAMS, HELP_SITE, edgeKey, sameEdge, buildGraph, mapSites, findPath,
  reachableComponent, localize, applyFieldEvent, onlineEdgeState,
  offlineEdgeStatus, coverageGate, mapValidAt,
} from './domain.mjs';

const PROTOCOL = { v1: 'full-bundle-only', v2: 'sector-revision' };

export class FieldService {
  constructor() {
    this.maps = new Map();
    this.radioSites = new Map();       // radio -> [site]
    this.radiosBySite = new Map();     // site -> [{ radio }]
    this.sightings = [];               // 手机扫描，按到达顺序保留原时序
    this.reportIndex = new Map();      // radio -> { latestAck, latestScan, reports: [] }
    this.closures = [];
    this.trips = new Map();
    this.checks = new Map();           // map|site -> { visitable, record }
    this.plans = new Map();            // 新平面 id -> plan
    this.bundles = new Map();          // trip -> 最近一次完整包签发记录
    this.wireEvents = [];              // clientWire 全部来件
    this.tripSector = new Map();       // trip -> 最近资料所示 sector
    this.fieldState = new Map();       // edgeKey -> 现场关闭单据（含分区来源）
    this.fieldEvents = [];             // 已采纳的现场事件
    this.approvals = [];
    this.provisional = new Map();      // map|sector|site -> 临时开放决定
    this.handoffs = new Map();         // trip -> 前台接力记录
    this.auditLog = [];
    this.seq = new Map();              // stream -> 已收条数
  }

  // -- 来件入库 ----------------------------------------------------------------

  ingest(stream, record) {
    if (!STREAMS.includes(stream)) {
      return { accepted: false, reason: 'unknown-stream' };
    }
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      return { accepted: false, reason: 'invalid-record' };
    }
    const order = this.seq.get(stream) ?? 0;
    this.seq.set(stream, order + 1);
    const ref = { stream, offset: order };
    const handler = {
      maps: r => this.#ingestMap(r),
      radios: r => this.#ingestRadio(r),
      sightings: r => this.#ingestSighting(r),
      gatewayReports: r => this.#ingestGateway(r),
      closures: r => this.#ingestClosure(r),
      trips: r => this.#ingestTrip(r),
      checks: r => this.#ingestCheck(r),
      plans: r => this.#ingestPlan(r),
      clientWire: r => this.#ingestWire(r),
      fieldClosures: r => this.#ingestFieldClosure(r),
      approvals: r => this.#ingestApproval(r),
    }[stream];
    const result = handler(record);
    this.#audit('ingest', { stream, ref, record, result });
    return result;
  }

  #ingestMap(r) {
    if (!r.id || !Array.isArray(r.edges) || !Array.isArray(r.valid) || r.valid.length !== 2) {
      return { accepted: false, reason: 'malformed-map' };
    }
    this.maps.set(r.id, { ...r, edges: r.edges.map(e => [...e]) });
    return { accepted: true, id: r.id };
  }

  #ingestRadio(r) {
    if (!r.radio || !r.site) return { accepted: false, reason: 'malformed-radio' };
    if (!this.radioSites.has(r.radio)) this.radioSites.set(r.radio, []);
    if (!this.radioSites.get(r.radio).includes(r.site)) this.radioSites.get(r.radio).push(r.site);
    if (!this.radiosBySite.has(r.site)) this.radiosBySite.set(r.site, []);
    if (!this.radiosBySite.get(r.site).some(x => x.radio === r.radio)) {
      this.radiosBySite.get(r.site).push({ radio: r.radio });
    }
    return { accepted: true };
  }

  #ingestSighting(r) {
    if (!r.trip || !Array.isArray(r.heard)) return { accepted: false, reason: 'malformed-sighting' };
    this.sightings.push({ ...r, heard: r.heard.map(h => [...h]) });
    return { accepted: true };
  }

  #ingestGateway(r) {
    if (!r.radio || !r.site || !['ack', 'field-scan'].includes(r.kind) || !r.map) {
      return { accepted: false, reason: 'malformed-gateway-report' };
    }
    if (!this.reportIndex.has(r.radio)) this.reportIndex.set(r.radio, { reports: [] });
    const entry = this.reportIndex.get(r.radio);
    entry.reports.push(r);
    if (r.kind === 'ack') entry.latestAck = { map: r.map, site: r.site };
    if (r.kind === 'field-scan') entry.latestScan = { map: r.map, site: r.site };
    return { accepted: true, quarantined: this.#radioQuarantine(r.radio, r.map) };
  }

  #radioQuarantine(radio, mapId) {
    const entry = this.reportIndex.get(radio);
    return Boolean(entry?.latestAck && entry.latestAck.map === mapId &&
      entry.latestScan && entry.latestScan.map !== mapId);
  }

  #ingestClosure(r) {
    if (!Array.isArray(r.effective) || r.effective.length !== 2) {
      return { accepted: false, reason: 'malformed-closure' };
    }
    const edge = r.edge ?? [r.from, r.to];
    if (!edge[0] || !edge[1]) return { accepted: false, reason: 'malformed-closure-edge' };
    this.closures.push({ ...r, edge: [...edge] });
    return { accepted: true };
  }

  #ingestTrip(r) {
    if (!r.trip || !r.map || !r.start || !r.target) return { accepted: false, reason: 'malformed-trip' };
    this.trips.set(r.trip, { ...r });
    return { accepted: true };
  }

  #ingestCheck(r) {
    if (!r.site || !r.map) return { accepted: false, reason: 'malformed-check' };
    this.checks.set(`${r.map}|${r.site}`, { visitable: Boolean(r.visitable), record: r });
    return { accepted: true };
  }

  #ingestPlan(r) {
    if (!r.id || !r.oldTarget || !r.newTarget || !Array.isArray(r.transitionSites)) {
      return { accepted: false, reason: 'malformed-plan' };
    }
    this.plans.set(r.id, { ...r, transitionSites: [...r.transitionSites] });
    return { accepted: true };
  }

  #ingestWire(r) {
    if (!r.kind || !r.trip || !r.client || !PROTOCOL[r.client]) {
      return { accepted: false, reason: 'malformed-client-wire' };
    }
    this.wireEvents.push({ ...r });
    if (r.sector) this.tripSector.set(r.trip, r.sector);
    if (r.kind === 'issued') {
      if (!r.bundle || !r.reach || !r.sector) return { accepted: false, reason: 'malformed-bundle' };
      this.bundles.set(r.trip, { ...r });
    }
    if (r.kind === 'change' && r.client === 'v1') {
      // 旧版只收完整包，不能接收半包增补：记录为待接力修订，不改动离线包。
      this.#audit('v1-change-deferred', { trip: r.trip, sector: r.sector, at: r.at });
    }
    return { accepted: true };
  }

  #ingestFieldClosure(r) {
    const outcome = applyFieldEvent(this.fieldState, r);
    if (!outcome.accepted) {
      this.#audit('field-event-rejected', { record: r, reason: outcome.reason });
      return outcome;
    }
    this.fieldEvents.push({ ...r });
    return outcome;
  }

  #ingestApproval(r) {
    if (!r.id || !r.sector || !r.site || !Array.isArray(r.canReceive)) {
      return { accepted: false, reason: 'malformed-approval' };
    }
    this.approvals.push({ ...r, canReceive: [...r.canReceive] });
    return { accepted: true };
  }

  // -- 读取侧基础视图 -----------------------------------------------------------

  #onAirByRadio() {
    const map = new Map();
    for (const [radio, entry] of this.reportIndex) {
      if (entry.latestScan) map.set(radio, entry.latestScan.map);
    }
    return map;
  }

  #latestSighting(tripId, at) {
    let latest = null;
    for (const sighting of this.sightings) {
      if (sighting.trip === tripId && sighting.at <= at && (!latest || sighting.at > latest.at)) {
        latest = sighting;
      }
    }
    return latest;
  }

  #sectorOf(trip) {
    return this.tripSector.get(trip.trip) ?? null;
  }

  #edgeBlocked(edge, at) {
    return onlineEdgeState(this.closures, this.fieldState, edge, at);
  }

  #activeTickets() {
    const rows = [];
    for (const entry of this.fieldState.values()) {
      for (const ticket of entry.tickets) {
        if (ticket.active) {
          rows.push({ sector: ticket.sector, edge: ticket.edge, id: ticket.id, since: ticket.since });
        }
      }
    }
    return rows;
  }

  #blockedEdgesOnMap(map, at) {
    const blocked = [];
    for (const edge of map.edges) {
      const state = this.#edgeBlocked(edge, at);
      if (state.closed) blocked.push({ edge: [edge[0], edge[1]], ...state });
    }
    return blocked;
  }

  #planFor(trip) {
    for (const plan of this.plans.values()) {
      if (plan.oldTarget === trip.target) return plan;
    }
    return null;
  }

  // 被换线计划引用的平面属于新换平面，其路线在现场覆盖确认前不可作为“新开路线”下发。
  #isNewMap(mapId) {
    for (const plan of this.plans.values()) if (plan.id === mapId) return true;
    return false;
  }

  // -- 联机引导 -----------------------------------------------------------------

  guidance(query) {
    const { trip: tripId, at } = query;
    const trip = this.trips.get(tripId);
    if (!trip) return { ok: false, reason: 'unknown-trip' };
    const map = this.maps.get(trip.map);
    if (!map) return { ok: false, reason: 'unknown-map' };

    const sighting = this.#latestSighting(tripId, at);
    const localization = localize(sighting, this.radioSites, map, this.#onAirByRadio());
    const basis = this.#basis(trip, at, sighting, localization);

    if (localization.status !== 'confirmed') {
      const answer = {
        ok: true, decision: 'relocalize', trip: tripId, at,
        reason: localization.reason, candidates: localization.candidates ?? [],
        localization, basis,
      };
      return this.#recordDecision('guidance', answer);
    }
    const site = localization.site;
    const sector = this.#sectorOf(trip);

    const isBlocked = edge => this.#edgeBlocked(edge, at).closed;
    const ownPath = findPath(map, site, trip.target, { access: trip.access, isBlocked });
    if (ownPath) {
      // 新换平面（被换线计划引用）上的路线必须现场覆盖确认；旧平面沿用既有服务。
      if (this.#isNewMap(map.id)) {
        const gate = coverageGate(map, ownPath.path, this.radiosBySite, this.reportIndex, map.id);
        const failures = gate.failures.filter(failure => {
          if (failure.state !== 'unknown') return true;
          return !this.provisional.has(`${map.id}|${sector ?? '__unknown__'}|${failure.site}`);
        });
        if (failures.length) {
          return this.#recordDecision('guidance', this.#assist(
            trip, at, map, site, this.#blockedEdgesOnMap(map, at), basis, localization,
            'field-coverage-unconfirmed', null, { coverageFailures: failures }));
        }
      }
      const answer = {
        ok: true, decision: 'continue', trip: tripId, at, site,
        map: map.id, target: trip.target, path: ownPath.path,
        segment: this.#segment(ownPath), modes: [...new Set(ownPath.edges.map(e => e[2]))],
        localization, basis,
      };
      return this.#recordDecision('guidance', answer);
    }

    // 原平面无路：旧行程承诺保留，只在批准的公共接续点换线。
    const plan = this.#planFor(trip);
    const blocked = this.#blockedEdgesOnMap(map, at);
    if (!plan) {
      return this.#recordDecision('guidance', this.#assist(trip, at, map, site, blocked, basis, localization, 'no-cutover-plan'));
    }
    if (!plan.transitionSites.includes(site)) {
      return this.#recordDecision('guidance', this.#assist(
        trip, at, map, site, blocked, basis, localization, 'not-at-transition-site', plan));
    }
    const newMap = this.maps.get(plan.id);
    if (!newMap || !mapValidAt(newMap, at)) {
      return this.#recordDecision('guidance', this.#assist(
        trip, at, map, site, blocked, basis, localization, 'new-map-not-valid', plan));
    }
    const newBlocked = edge => this.#edgeBlocked(edge, at).closed;
    const newPath = findPath(newMap, site, plan.newTarget, { access: trip.access, isBlocked: newBlocked });
    if (!newPath) {
      return this.#recordDecision('guidance', this.#assist(
        trip, at, map, site, blocked, basis, localization, 'no-walkable-continuation', plan));
    }
    // 新开路线只在自己的现场覆盖得到确认后可供使用（临时开放可放宽 unknown，不能放宽 quarantine）。
    const gate = coverageGate(newMap, newPath.path, this.radiosBySite, this.reportIndex, newMap.id);
    const relaxedFailures = gate.failures.filter(failure => {
      if (failure.state !== 'unknown') return true;
      return !this.provisional.has(`${newMap.id}|${sector ?? '__unknown__'}|${failure.site}`);
    });
    if (relaxedFailures.length) {
      return this.#recordDecision('guidance', this.#assist(
        trip, at, map, site, blocked, basis, localization, 'field-coverage-unconfirmed', plan,
        { coverageFailures: relaxedFailures }));
    }
    const answer = {
      ok: true, decision: 'transfer', trip: tripId, at, site,
      fromMap: map.id, map: newMap.id, target: plan.newTarget,
      commitment: { oldTarget: trip.target, newTarget: plan.newTarget, plan: plan.id },
      path: newPath.path, segment: this.#segment(newPath),
      modes: [...new Set(newPath.edges.map(e => e[2]))],
      accessible: newPath.edges.every(e => e[2] !== 'stairs'),
      coverage: gate, localization, basis,
    };
    return this.#recordDecision('guidance', answer);
  }

  #assist(trip, at, map, site, blocked, basis, localization, reason, plan = null, extra = {}) {
    // 指引到实际可达的人工协助点；保留原行程承诺与受阻实况。
    const helpPath = findPath(map, site, HELP_SITE, {
      access: trip.access,
      isBlocked: edge => this.#edgeBlocked(edge, at).closed,
    });
    return {
      ok: true, decision: 'assist', trip: trip.trip, at, site, reason,
      target: trip.target, plan: plan?.id ?? null, blocked,
      handoff: helpPath
        ? { site: HELP_SITE, path: helpPath.path, segment: this.#segment(helpPath) }
        : { site: HELP_SITE, reachable: false, instruction: '请原地等候人工带领' },
      localization, basis, ...extra,
    };
  }

  #segment(route) {
    const edge = route.edges[0];
    if (!edge) return null;
    return { from: edge[0], to: edge[1], mode: edge[2] };
  }

  // -- 离线引导：只能依据已签发导览包与平面有效时段 -------------------------------

  offlineGuidance(query) {
    const { trip: tripId, at } = query;
    const trip = this.trips.get(tripId);
    if (!trip) return { ok: false, reason: 'unknown-trip' };
    const bundle = this.bundles.get(tripId);
    if (!bundle) return { ok: false, reason: 'no-offline-bundle' };
    const map = this.maps.get(trip.map);
    if (!map) return { ok: false, reason: 'unknown-map' };

    const sighting = this.#latestSighting(tripId, at);
    const localization = localize(sighting, this.radioSites, map, this.#onAirByRadio());
    const publication = {
      map: map.id, bundle: bundle.bundle, sector: bundle.sector,
      issuedAt: bundle.at, valid: [...map.valid], reach: bundle.reach,
      client: bundle.client, protocol: PROTOCOL[bundle.client],
    };
    const basis = this.#basis(trip, at, sighting, localization, publication);

    if (localization.status !== 'confirmed') {
      return this.#recordDecision('offline-guidance', {
        ok: true, decision: 'relocalize', trip: tripId, at,
        reason: localization.reason, candidates: localization.candidates ?? [],
        publication, localization, basis,
      });
    }
    if (!mapValidAt(map, at)) {
      return this.#recordDecision('offline-guidance', {
        ok: true, decision: 'offline-expired', trip: tripId, at, site: localization.site,
        publication, instruction: '本地平面已超出可离线依赖时段，请到公共点重新联机或找人工协助',
        localization, basis,
      });
    }

    const statusOf = edge => offlineEdgeStatus(this.closures, this.fieldEvents, edge, bundle.at);
    const uncertain = map.edges
      .map(edge => ({ edge: [edge[0], edge[1]], status: statusOf(edge) }))
      .filter(x => x.status.uncertain);
    const isUnsafe = edge => !statusOf(edge).usable;
    const { sites, parents } = reachableComponent(map, localization.site, {
      access: trip.access, isBlocked: isUnsafe,
    });

    // 离线包的前台承诺以 reach 为界；不确定边不能成为唯一出口。
    const safeGoal = sites.has(trip.target) ? trip.target
      : sites.has(bundle.reach) ? bundle.reach : null;
    if (safeGoal) {
      const route = this.#pathFromParents(map, parents, localization.site, safeGoal, trip.access);
      return this.#recordDecision('offline-guidance', {
        ok: true, decision: safeGoal === trip.target ? 'offline-continue' : 'offline-to-reach',
        trip: tripId, at, site: localization.site, target: safeGoal,
        path: route.path, segment: route.edges.length ? this.#segment(route) : null,
        publication, uncertainty: uncertain, localization, basis,
      });
    }

    // 没有可验证替代：限制离线引导范围，给出人工接续方式。
    const boundary = this.#safeBoundary(map, parents, sites, localization.site, trip.access);
    return this.#recordDecision('offline-guidance', {
      ok: true, decision: 'offline-limit', trip: tripId, at, site: localization.site,
      boundary, publication, uncertainty: uncertain,
      instruction: `离线资料无法确认后续路段，请在 ${boundary} 内活动并联系人工协助或恢复网络`,
      localization, basis,
    });
  }

  #pathFromParents(map, parents, from, to, access) {
    const path = [];
    const edges = [];
    let cursor = to;
    while (cursor !== from) {
      const step = parents.get(cursor);
      if (!step) return { path: [from], edges: [] };
      path.unshift(cursor);
      edges.unshift(step.edge);
      cursor = step.via;
    }
    path.unshift(from);
    return { path, edges };
  }

  #safeBoundary(map, parents, sites, from, access) {
    // 安全子图中优先走向协助点；协助点不可达时给出当前可达站点边界。
    if (sites.has(HELP_SITE)) {
      return this.#pathFromParents(map, parents, from, HELP_SITE, access).path;
    }
    return [...sites].sort();
  }

  // -- 前台接力 -----------------------------------------------------------------

  relay(query) {
    const { trip: tripId, at, site, client } = query;
    const trip = this.trips.get(tripId);
    if (!trip) return { ok: false, reason: 'unknown-trip' };
    const map = this.maps.get(trip.map);
    if (!map) return { ok: false, reason: 'unknown-map' };

    const sighting = this.#latestSighting(tripId, at);
    const localization = localize(sighting, this.radioSites, map, this.#onAirByRadio());
    const basis = this.#basis(trip, at, sighting, localization);
    if (localization.status !== 'confirmed' || localization.site !== site) {
      return this.#recordDecision('relay', {
        ok: false, reason: 'location-not-confirmed', requestedSite: site,
        localization, trip: tripId, at, basis,
      });
    }
    const sector = this.#sectorOf(trip);
    const version = client ?? this.bundles.get(tripId)?.client;
    const approval = this.approvals.find(a =>
      a.site === site && a.sector === sector && a.canReceive.includes(version) && a.at <= at);
    if (!approval) {
      return this.#recordDecision('relay', {
        ok: false, reason: 'no-matching-approval', site, sector, client: version,
        trip: tripId, at, localization, basis,
      });
    }
    const plan = this.#planFor(trip);
    const crossRegion = Boolean(plan) && plan.transitionSites.includes(site);
    if (crossRegion === false && plan) {
      return this.#recordDecision('relay', {
        ok: false, reason: 'cross-region-requires-public-point', site,
        transitionSites: plan.transitionSites, trip: tripId, at, localization, basis,
      });
    }
    const blocked = this.#blockedEdgesOnMap(map, at);
    const handoff = {
      trip: tripId, approval: approval.id, site, sector, client: version,
      openedAt: at, state: 'awaiting-staff',
      blockedExplanation: this.#explain(blocked),
      blocked,
    };
    this.handoffs.set(tripId, handoff);
    return this.#recordDecision('relay', {
      ok: true, decision: 'handoff-opened', ...handoff, localization, basis,
    });
  }

  // 临时调整撤回后，分辨接力中的旧版行程是等待人工，还是已具备继续走的条件。
  evaluateHandoff(query) {
    const { trip: tripId, at } = query;
    const handoff = this.handoffs.get(tripId);
    if (!handoff) return { ok: false, reason: 'no-handoff' };
    const trip = this.trips.get(tripId);
    const map = this.maps.get(trip.map);
    const isBlocked = edge => this.#edgeBlocked(edge, at).closed;
    const ownPath = findPath(map, handoff.site, trip.target, { access: trip.access, isBlocked });
    let continuation = null;
    if (ownPath) {
      continuation = { map: map.id, target: trip.target, path: ownPath.path, segment: this.#segment(ownPath) };
    } else {
      const plan = this.#planFor(trip);
      const newMap = plan && this.maps.get(plan.id);
      if (plan && newMap && plan.transitionSites.includes(handoff.site) && mapValidAt(newMap, at)) {
        const newPath = findPath(newMap, handoff.site, plan.newTarget, { access: trip.access, isBlocked });
        const gate = newPath && coverageGate(newMap, newPath.path, this.radiosBySite, this.reportIndex, newMap.id);
        if (newPath && gate.passed) {
          continuation = { map: newMap.id, target: plan.newTarget, path: newPath.path, segment: this.#segment(newPath) };
        }
      }
    }
    handoff.state = continuation ? 'route-available' : 'awaiting-staff';
    handoff.evaluatedAt = at;
    handoff.lastBlocked = handoff.blockedExplanation;
    const answer = {
      ok: true, trip: tripId, at, state: handoff.state,
      continuation, awaitingStaff: !continuation,
      blockedExplanation: handoff.blockedExplanation, handoff: { ...handoff },
    };
    return this.#recordDecision('handoff-evaluate', answer);
  }

  retrieveTrip(tripId) {
    const trip = this.trips.get(tripId);
    if (!trip) return { ok: false, reason: 'unknown-trip' };
    return {
      ok: true, trip, sector: this.#sectorOf(trip),
      bundle: this.bundles.get(tripId) ?? null,
      handoff: this.handoffs.get(tripId) ?? null,
      wireEvents: this.wireEvents.filter(e => e.trip === tripId),
      auditRefs: this.auditLog
        .filter(e => e.data?.trip === tripId || e.data?.record?.trip === tripId)
        .map(e => e.id),
    };
  }

  #explain(blocked) {
    if (!blocked.length) return null;
    return blocked.map(b =>
      `路段 ${b.edge.join('—')} 因${b.source === 'field' ? '现场关闭' : '发布关闭'}自 ${b.since} 起不可通行`).join('；');
  }

  // -- 管理员视图 ----------------------------------------------------------------

  publications() {
    const bundleViews = [...this.bundles.values()].map(b => ({
      bundle: b.bundle, trip: b.trip, client: b.client, sector: b.sector,
      reach: b.reach, issuedAt: b.at,
    }));
    return [...this.maps.values()].map(map => {
      const relatedTrips = [...this.trips.values()].filter(t => t.map === map.id);
      const clients = new Set();
      const sectors = new Set();
      for (const b of bundleViews) if (relatedTrips.some(t => t.trip === b.trip)) {
        clients.add(b.client);
        sectors.add(b.sector);
      }
      for (const e of this.wireEvents) if (relatedTrips.some(t => t.trip === e.trip)) {
        clients.add(e.client);
        if (e.sector) sectors.add(e.sector);
      }
      return {
        map: map.id, valid: [...map.valid],
        clients: [...clients].sort(), sectors: [...sectors].sort(),
        bundles: bundleViews.filter(b => relatedTrips.some(t => t.trip === b.trip)),
        activeFieldClosures: this.#activeTickets(),
      };
    });
  }

  gateways() {
    return [...this.reportIndex.entries()].map(([radio, entry]) => {
      const sites = this.radioSites.get(radio) ?? [];
      const ackMap = entry.latestAck?.map ?? null;
      const onAir = entry.latestScan?.map ?? null;
      const quarantined = Boolean(ackMap && onAir && ackMap !== onAir);
      return {
        radio, sites,
        ack: entry.latestAck ?? null, onAir: entry.latestScan ?? null,
        state: quarantined ? 'quarantined' : onAir ? 'confirmed-on-air' : 'ack-only',
        affectedJunctions: quarantined ? sites : [],
        reports: entry.reports.map(r => ({ ...r })),
      };
    });
  }

  // 新门牌已挂、广播仍旧版时，管理员可凭可证实证据先开放一块区域。
  openArea(query) {
    const { map: mapId, sector, site, at } = query;
    const map = this.maps.get(mapId);
    if (!map) return { ok: false, reason: 'unknown-map' };
    if (!mapSites(map).has(site)) return { ok: false, reason: 'site-not-in-map' };
    const check = this.checks.get(`${mapId}|${site}`);
    const radios = this.radiosBySite.get(site) ?? [];
    const coverage = radios.length
      ? radios.map(({ radio }) => ({ radio, state: this.#coverageOf(radio, mapId) }))
      : [];
    const provenByCheck = Boolean(check?.visitable);
    const provenByRadio = coverage.some(c => c.state === 'confirmed');
    if (!provenByCheck && !provenByRadio) {
      return { ok: false, reason: 'area-not-provable', coverage, check: check ?? null };
    }
    const key = `${mapId}|${sector ?? '__unknown__'}|${site}`;
    const decision = {
      map: mapId, sector, site, at,
      evidence: { check: provenByCheck ? check.record : null, radioCoverage: coverage },
    };
    this.provisional.set(key, decision);
    return this.#recordDecision('open-area', { ok: true, ...decision });
  }

  #coverageOf(radio, mapId) {
    const entry = this.reportIndex.get(radio);
    if (!entry) return 'unknown';
    // 已签收该版本但现场仍播别的版本 → 用错广播配置，必须隔离，不能作为可证实证据。
    if (entry.latestAck?.map === mapId && entry.latestScan?.map !== mapId) return 'quarantined';
    if (entry.latestScan?.map === mapId) return 'confirmed';
    return 'unknown';
  }
  // -- 审计 ---------------------------------------------------------------------

  #basis(trip, at, sighting, localization, publication = null) {
    const sector = this.#sectorOf(trip);
    return {
      trip: trip.trip, at, map: trip.map, access: trip.access, target: trip.target,
      sector,
      sighting: sighting ? { at: sighting.at, heard: sighting.heard.map(h => [...h]) } : null,
      localization: { status: localization.status, site: localization.site, candidates: localization.candidates },
      publication,
      closures: this.closures.map(c => ({ edge: c.edge, effective: [...c.effective] })),
      fieldEvents: this.fieldEvents.map(e => ({ id: e.id, kind: e.kind, sector: e.sector, edge: e.edge, at: e.at })),
      gatewayEvidence: [...this.reportIndex.entries()].map(([radio, e]) => ({
        radio, ack: e.latestAck ?? null, scan: e.latestScan ?? null,
      })),
      sourceOffsets: {
        sightings: this.seq.get('sightings') ?? 0,
        gatewayReports: this.seq.get('gatewayReports') ?? 0,
        closures: this.seq.get('closures') ?? 0,
        fieldClosures: this.seq.get('fieldClosures') ?? 0,
      },
    };
  }

  #audit(type, data) {
    const id = `audit-${this.auditLog.length + 1}`;
    const entry = { id, type, at: data.record?.at ?? data.at ?? null, data };
    this.auditLog.push(entry);
    return id;
  }

  #recordDecision(type, answer) {
    answer.auditId = this.#audit(type, answer);
    return answer;
  }

  audit(filter = {}) {
    let rows = this.auditLog;
    if (filter.type) rows = rows.filter(e => e.type === filter.type);
    if (filter.trip) rows = rows.filter(e => e.data?.trip === filter.trip || e.data?.record?.trip === filter.trip);
    if (filter.limit) rows = rows.slice(-filter.limit);
    return rows.map(e => ({ ...e }));
  }
}
