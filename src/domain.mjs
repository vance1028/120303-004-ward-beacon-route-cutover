// 门诊楼蓝牙导诊现场服务的纯领域逻辑。
// 所有判断都以“演练相对秒数 at”为时基，函数不读时钟、不做 IO，便于按资料时序联调。

export const HELP_SITE = 'help';

// 资料中可经 {stream, record} 来件接入的数据流。
export const STREAMS = [
  'maps', 'radios', 'sightings', 'gatewayReports', 'closures', 'trips',
  'checks', 'plans', 'clientWire', 'fieldClosures', 'approvals',
];

export function edgeKey(edge) {
  const [a, b] = edge;
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

export function sameEdge(a, b) {
  return edgeKey(a) === edgeKey(b);
}

// 边是双向的；无障碍行程排除 stairs。
export function edgeUsableFor(edge, access) {
  return access !== 'accessible' || edge[2] !== 'stairs';
}

export function buildGraph(map) {
  const nodes = new Set();
  const adjacency = new Map();
  for (const edge of map.edges) {
    const [a, b, mode] = edge;
    nodes.add(a);
    nodes.add(b);
    if (!adjacency.has(a)) adjacency.set(a, new Map());
    if (!adjacency.has(b)) adjacency.set(b, new Map());
    adjacency.get(a).set(b, mode);
    adjacency.get(b).set(a, mode);
  }
  return { nodes, adjacency };
}

export function mapSites(map) {
  return buildGraph(map).nodes;
}

// BFS 最短路。isBlocked(edge) 判定边是否不可走；access 过滤通行方式。
// 返回 { path: 站点序列, edges: 边序列 }，无路返回 null。
export function findPath(map, from, to, { access = 'foot', isBlocked = () => false } = {}) {
  const { nodes, adjacency } = buildGraph(map);
  if (!nodes.has(from) || !nodes.has(to)) return null;
  const queue = [from];
  const parents = new Map([[from, null]]);
  while (queue.length) {
    const current = queue.shift();
    if (current === to) break;
    for (const [next, mode] of adjacency.get(current)) {
      if (parents.has(next)) continue;
      const edge = [current, next, mode];
      if (!edgeUsableFor(edge, access) || isBlocked(edge)) continue;
      parents.set(next, { via: current, edge });
      queue.push(next);
    }
  }
  if (!parents.has(to)) return null;
  const path = [];
  const edges = [];
  let cursor = to;
  while (cursor !== from) {
    const step = parents.get(cursor);
    path.unshift(cursor);
    edges.unshift(step.edge);
    cursor = step.via;
  }
  path.unshift(from);
  return { path, edges };
}

// 从 from 出发，在可用边子图内可达的全部站点（含 BFS 父边，供离线边界判断）。
export function reachableComponent(map, from, { access = 'foot', isBlocked = () => false } = {}) {
  const { nodes, adjacency } = buildGraph(map);
  if (!nodes.has(from)) return { sites: new Set(), parents: new Map() };
  const sites = new Set([from]);
  const parents = new Map([[from, null]]);
  const queue = [from];
  while (queue.length) {
    const current = queue.shift();
    for (const [next, mode] of adjacency.get(current)) {
      if (sites.has(next)) continue;
      const edge = [current, next, mode];
      if (!edgeUsableFor(edge, access) || isBlocked(edge)) continue;
      sites.add(next);
      parents.set(next, { via: current, edge });
      queue.push(next);
    }
  }
  return { sites, parents };
}

// 信标定位：同一广播可被两个邻近点收到，强信号只证明处于覆盖范围，不能据此选点。
// 因此只做集合推断：候选唯一才确认，多个候选必须返回歧义，rssi 仅作证据留存。
// map 是手机当前所持平面，候选先与该平面站点取交集。
// onAirByRadio（网关现场巡检的实测在播平面）只用于一种情形：
// 某广播在当前平面没有任何点位，且实测它正播别的平面 → 确属越界覆盖，剔除留证。
// 其余情况一律不做额外推断，证据不足以区分就返回歧义，由上层指引重新定位或人工。
export function localize(sighting, radioSites, map, onAirByRadio = new Map()) {
  if (!sighting) return { status: 'unknown', reason: 'no-sighting', evidence: [] };
  const known = map ? mapSites(map) : null;
  const evidence = sighting.heard.map(([radio, rssi]) => ({
    radio, rssi,
    onAirMap: onAirByRadio.get(radio) ?? null,
    sites: radioSites.get(radio) ?? [],
  }));
  let candidates = new Set();
  const excluded = [];
  for (const item of evidence) {
    const onMap = known ? item.sites.filter(site => known.has(site)) : item.sites;
    // 仅当该广播在当前平面一个落点都没有，且实测它正播别的平面，才确认是越界覆盖。
    // 跨平面公共点（如 help 同存两版）保留本平面落点，不因实测版本被剔除。
    if (known && onMap.length === 0 && item.onAirMap && item.onAirMap !== map.id) {
      excluded.push(item);
      continue;
    }
    for (const site of onMap) candidates.add(site);
  }
  if (!candidates.size) {
    return { status: 'unknown', reason: excluded.length ? 'all-radios-off-map' : 'radio-unknown', evidence, excluded };
  }
  const list = [...candidates].sort();
  if (list.length === 1) return { status: 'confirmed', site: list[0], evidence, excluded };
  return { status: 'ambiguous', candidates: list, reason: 'overlapping-coverage', evidence, excluded };
}

// 现场关闭事件状态机。关闭是物理事实：状态按边存储，但保留每条来件的分区来源
// （同一服务台搬迁时，相邻楼层可能收到不同的封路/恢复信息）。
// reopened 只对明确地点与原关闭单有效：closes 必须匹配一张仍生效的同边关闭单，
// 且来件分区与原关闭单一致，否则拒收（由调用方记审计）。
export function applyFieldEvent(state, event) {
  const key = edgeKey(event.edge);
  const current = state.get(key);
  if (event.kind === 'closed') {
    const entry = current ?? { edge: event.edge, tickets: [] };
    entry.tickets.push({
      id: event.id, sector: event.sector, since: event.at, active: true, edge: [...event.edge],
    });
    state.set(key, entry);
    return { accepted: true };
  }
  if (event.kind === 'reopened') {
    const ticket = current?.tickets.find(t => t.active && t.id === event.closes);
    if (!current || !ticket) {
      return { accepted: false, reason: 'reopen-without-active-closure' };
    }
    if (!sameEdge(ticket.edge, event.edge) || ticket.sector !== event.sector) {
      return { accepted: false, reason: 'reopen-target-mismatch' };
    }
    ticket.active = false;
    ticket.reopenedAt = event.at;
    ticket.reopenId = event.id;
    return { accepted: true };
  }
  return { accepted: false, reason: 'unknown-event-kind' };
}

// 任一边只要存在仍生效的现场关闭单即不可通行，返回最早的活动单据。
export function fieldStateAt(fieldState, edge, at) {
  const entry = fieldState.get(edgeKey(edge));
  const active = entry?.tickets
    .filter(t => t.active && t.since <= at)
    .sort((a, b) => a.since - b.since);
  if (active?.length) {
    return { closed: true, source: 'field', id: active[0].id, since: active[0].since, sectors: [...new Set(active.map(t => t.sector))] };
  }
  return { closed: false };
}export function publishedStateAt(closures, edge, at) {
  for (const closure of closures) {
    if (!sameEdge(closure.edge ?? [closure.from, closure.to], edge)) continue;
    const [start, end] = closure.effective;
    if (start <= at && at <= end) return { closed: true, source: 'published', since: start, until: end };
  }
  return { closed: false };
}

// 联机时的真实通行判断：现场关闭即时生效，发布计划同样约束通行。
export function onlineEdgeState(closures, fieldState, edge, at) {
  const field = fieldStateAt(fieldState, edge, at);
  if (field.closed) return field;
  return publishedStateAt(closures, edge, at);
}

// 离线安全判断：手机收不到 bundle 发出之后才到达的现场关闭，也不会收到计划外事件。
// 凡在 bundleAt 之后仍可能影响该边的关闭（发布区间未结束，或 bundleAt 之后的现场事件），
// 一律视为状态不确定；不确定边不得作为离线唯一出口。
export function offlineEdgeStatus(closures, fieldEvents, edge, bundleAt) {
  for (const closure of closures) {
    const ref = closure.edge ?? [closure.from, closure.to];
    if (!sameEdge(ref, edge)) continue;
    if (closure.effective[1] > bundleAt) {
      return { usable: false, uncertain: true, reason: 'published-closure-after-bundle', closure: closure.from ? `${closure.from}-${closure.to}` : edgeKey(ref) };
    }
  }
  for (const event of fieldEvents) {
    if (!sameEdge(event.edge, edge) || event.at < bundleAt) continue;
    return { usable: false, uncertain: true, reason: 'field-event-after-bundle', event: event.id };
  }
  return { usable: true, uncertain: false };
}

// 网关覆盖判定（按平面版本）：
// - confirmed：最近一次现场巡检(field-scan)读到该版本；
// - quarantined：已签收(ack)该版本，但实际广播仍是别的版本（用错广播配置）；
// - unknown：尚无足够证据。新开路线只允许走 confirmed 的信标点。
export function radioCoverage(reportIndex, radio, mapId) {
  const entry = reportIndex.get(radio);
  if (!entry) return 'unknown';
  const ackedNew = entry.latestAck?.map === mapId;
  const onAir = entry.latestScan?.map;
  if (ackedNew && onAir !== mapId) return 'quarantined';
  if (onAir === mapId) return 'confirmed';
  return 'unknown';
}

export function siteCoverage(reportIndex, radiosAtSite, mapId) {
  let anyQuarantine = false;
  let anyConfirmed = false;
  for (const { radio } of radiosAtSite) {
    const state = radioCoverage(reportIndex, radio, mapId);
    if (state === 'quarantined') anyQuarantine = true;
    if (state === 'confirmed') anyConfirmed = true;
  }
  if (anyQuarantine) return 'quarantined';
  if (anyConfirmed) return 'confirmed';
  return 'unknown';
}

// 新平面路线的现场覆盖闸门：途经的每个信标点都必须在该平面上 confirmed。
// 无信标的站点（如纯门牌房间）不构成广播覆盖证据问题，放行。
export function coverageGate(map, path, radiosBySite, reportIndex, mapId) {
  const failures = [];
  for (const site of path) {
    const atSite = radiosBySite.get(site) ?? [];
    if (!atSite.length) continue;
    const state = siteCoverage(reportIndex, atSite, mapId);
    if (state !== 'confirmed') failures.push({ site, state });
  }
  return { passed: failures.length === 0, failures };
}

export function mapValidAt(map, at) {
  return map.valid[0] <= at && at <= map.valid[1];
}
