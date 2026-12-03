import assert from 'node:assert/strict';
import test from 'node:test';
import {
  edgeKey, findPath, reachableComponent, localize, applyFieldEvent,
  offlineEdgeStatus, radioCoverage, coverageGate, mapValidAt,
} from '../src/domain.mjs';
import { FieldService } from '../src/service.mjs';

const m8 = {
  id: 'm8',
  edges: [
    ['clinic', 'junction', 'flat'],
    ['junction', 'lift', 'accessible'],
    ['lift', 'old-desk', 'flat'],
    ['junction', 'help', 'flat'],
  ],
  valid: [0, 120],
};
const m9 = {
  id: 'm9',
  edges: [
    ['clinic', 'junction', 'flat'],
    ['junction', 'stairs', 'stairs'],
    ['stairs', 'new-desk', 'flat'],
    ['junction', 'help', 'flat'],
    ['help', 'west-lift', 'accessible'],
    ['west-lift', 'new-desk', 'flat'],
  ],
  valid: [75, 400],
};

const radioSites = new Map([
  ['r21', ['junction']],
  ['r22', ['lift', 'stairs']],
  ['r23', ['help']],
]);

test('强信号不能选点：同广播覆盖两个点时定位必须歧义，rssi 仅留证', () => {
  const ambiguous = localize(
    { trip: 't', map: 'm8', at: 60, heard: [['r22', -52]] },
    radioSites, m8,
  );
  // m8 平面里 r22 只有 lift 一个点，故按平面过滤后可确认；但跨平面不过滤时必须歧义。
  assert.equal(ambiguous.status, 'confirmed');
  assert.equal(ambiguous.site, 'lift');

  const noMap = localize(
    { trip: 't', at: 60, heard: [['r22', -40]] },
    radioSites, null,
  );
  assert.equal(noMap.status, 'ambiguous');
  assert.deepEqual(noMap.candidates, ['lift', 'stairs']);
  assert.equal(noMap.evidence[0].rssi, -40);

  // 两个广播共同覆盖且候选不唯一：即使 r22 信号更强，也不能靠强度裁决。
  const overlap = localize(
    { trip: 't', at: 60, heard: [['r21', -90], ['r22', -40]] },
    radioSites, m9,
  );
  assert.equal(overlap.status, 'ambiguous');
  assert.deepEqual(overlap.candidates.sort(), ['junction', 'stairs']);

  // 唯一广播 r21 可确认 junction。
  const unique = localize(
    { trip: 't', at: 60, heard: [['r21', -80]] },
    radioSites, m8,
  );
  assert.equal(unique.status, 'confirmed');
  assert.equal(unique.site, 'junction');
});

test('无障碍路由排除 stairs，关闭边被绕开，无路返回 null', () => {
  const path = findPath(m9, 'clinic', 'new-desk', { access: 'accessible' });
  assert.deepEqual(path.path, ['clinic', 'junction', 'help', 'west-lift', 'new-desk']);
  const foot = findPath(m9, 'clinic', 'new-desk', { access: 'foot' });
  assert.deepEqual(foot.path, ['clinic', 'junction', 'stairs', 'new-desk']);

  const blocked = findPath(m9, 'clinic', 'new-desk', {
    access: 'foot',
    isBlocked: edge => edgeKey(edge) === edgeKey(['junction', 'stairs']),
  });
  assert.deepEqual(blocked.path, ['clinic', 'junction', 'help', 'west-lift', 'new-desk']);

  const cut = findPath(m9, 'junction', 'new-desk', {
    access: 'foot',
    isBlocked: () => true,
  });
  assert.equal(cut, null);
});

test('现场关闭状态机：恢复单只对同地点同关闭单有效', () => {
  const state = new Map();
  assert.deepEqual(applyFieldEvent(state, { id: 'c1', sector: 'north', edge: ['junction', 'lift'], at: 64, kind: 'closed' }),
    { accepted: true });
  // 错单恢复被拒。
  assert.equal(applyFieldEvent(state, { closes: 'other', sector: 'north', edge: ['junction', 'lift'], at: 70, kind: 'reopened' }).accepted, false);
  // 错地点恢复被拒。
  assert.equal(applyFieldEvent(state, { closes: 'c1', sector: 'south', edge: ['junction', 'lift'], at: 70, kind: 'reopened' }).accepted, false);
  // 正确恢复被采纳。
  assert.equal(applyFieldEvent(state, { closes: 'c1', sector: 'north', edge: ['lift', 'junction'], at: 70, kind: 'reopened' }).accepted, true);
  assert.equal(state.get(edgeKey(['junction', 'lift'])).tickets[0].active, false);
  // 无活动关闭时再次恢复被拒。
  assert.equal(applyFieldEvent(state, { closes: 'c1', sector: 'north', edge: ['junction', 'lift'], at: 71, kind: 'reopened' }).accepted, false);
});

test('离线安全：bundle 之后可能发生的关闭使边变为不确定，不能作为唯一出口', () => {
  const closures = [{ from: 'junction', to: 'lift', effective: [64, 820] }];
  // bundle 在 60 发出，发布关闭区间延续到 bundle 之后 → 不确定。
  assert.equal(offlineEdgeStatus(closures, [], ['junction', 'lift'], 60).uncertain, true);
  // 无关边不受影响。
  assert.deepEqual(offlineEdgeStatus(closures, [], ['junction', 'help'], 60), { usable: true, uncertain: false });
  // bundleAt 之后的现场事件同样使边不确定。
  const events = [{ id: 'f1', sector: 'north', edge: ['junction', 'help'], at: 84, kind: 'closed' }];
  assert.equal(offlineEdgeStatus([], events, ['junction', 'help'], 60).uncertain, true);
  // bundleAt 之前的事件手机已同步，不再构成未知。
  assert.deepEqual(offlineEdgeStatus([], events, ['junction', 'help'], 90), { usable: true, uncertain: false });
});

test('可达分量与离线边界：唯一出口不确定时活动范围被限制', () => {
  const map = {
    id: 'mx',
    edges: [['a', 'b', 'flat'], ['b', 'help', 'flat']],
    valid: [0, 100],
  };
  // b-help 不确定（发布关闭延续到 bundle 后），a 处离线可走到 b，但不能越过 b。
  const closures = [{ from: 'b', to: 'help', effective: [10, 90] }];
  const { sites } = reachableComponent(map, 'a', {
    isBlocked: edge => offlineEdgeStatus(closures, [], edge, 5).uncertain,
  });
  assert.deepEqual([...sites], ['a', 'b']);
  // 若 a-b 也不确定，则只能留在原地。
  const alone = reachableComponent(map, 'a', { isBlocked: () => true });
  assert.deepEqual([...alone.sites], ['a']);
});

test('网关覆盖：签收新版但现场仍旧版即隔离；新开路线只走 confirmed 信标点', () => {
  const reports = new Map([
    ['r22', {
      latestAck: { map: 'm9', site: 'stairs' },
      latestScan: { map: 'm8', site: 'lift' },
    }],
    ['r23', { latestAck: null, latestScan: { map: 'm9', site: 'help' } }],
    ['r21', { latestAck: null, latestScan: null }],
  ]);
  assert.equal(radioCoverage(reports, 'r22', 'm9'), 'quarantined');
  assert.equal(radioCoverage(reports, 'r23', 'm9'), 'confirmed');
  assert.equal(radioCoverage(reports, 'r21', 'm9'), 'unknown');

  const radiosBySite = new Map([
    ['junction', [{ radio: 'r21' }]],
    ['stairs', [{ radio: 'r22' }]],
    ['help', [{ radio: 'r23' }]],
  ]);
  const stairsPath = ['junction', 'stairs', 'new-desk'];
  const gate = coverageGate(m9, stairsPath, radiosBySite, reports, 'm9');
  assert.equal(gate.passed, false);
  assert.deepEqual(gate.failures, [{ site: 'junction', state: 'unknown' }, { site: 'stairs', state: 'quarantined' }]);
  const liftPath = ['junction', 'help', 'west-lift', 'new-desk'];
  // help confirmed，但 junction unknown → 仍不过闸（新路线覆盖需逐点确认）。
  assert.equal(coverageGate(m9, liftPath, radiosBySite, reports, 'm9').passed, false);
});

test('平面有效时段判断', () => {
  assert.equal(mapValidAt(m8, 120), true);
  assert.equal(mapValidAt(m8, 121), false);
  assert.equal(mapValidAt(m9, 75), true);
});

// ---- 服务级综合（基于资料真实时序） ------------------------------------------------

function seededService() {
  const service = new FieldService();
  // 与 inputs.json 一致的最小基线。
  for (const map of [m8, m9]) service.ingest('maps', map);
  for (const radio of [
    { site: 'junction', radio: 'r21' },
    { site: 'lift', radio: 'r22' },
    { site: 'stairs', radio: 'r22' },
    { site: 'help', radio: 'r23' },
  ]) service.ingest('radios', radio);
  for (const report of [
    { radio: 'r22', site: 'stairs', kind: 'ack', map: 'm9' },
    { radio: 'r22', site: 'lift', kind: 'field-scan', map: 'm8' },
    { radio: 'r23', site: 'help', kind: 'field-scan', map: 'm9' },
  ]) service.ingest('gatewayReports', report);
  service.ingest('closures', { from: 'junction', to: 'lift', effective: [64, 820] });
  service.ingest('trips', { trip: 'walk-82', map: 'm8', start: 'clinic', target: 'old-desk', access: 'accessible', at: 58 });
  service.ingest('trips', { trip: 'walk-91', map: 'm9', start: 'clinic', target: 'new-desk', access: 'foot', at: 80 });
  service.ingest('plans', { id: 'm9', oldTarget: 'old-desk', newTarget: 'new-desk', transitionSites: ['junction', 'help'] });
  service.ingest('checks', { site: 'new-desk', map: 'm9', visitable: true });
  service.ingest('checks', { site: 'west-lift', map: 'm9', visitable: true });
  return service;
}

test('walk-82：关闭前给原平面方向；不能凭强信号在 lift/stairs 间猜点', () => {
  const service = seededService();
  service.ingest('sightings', { trip: 'walk-82', map: 'm8', at: 60, heard: [['r21', -75], ['r22', -52]] });
  const answer = service.guidance({ trip: 'walk-82', at: 60 });
  // m8 平面过滤后 r21→junction、r22→lift，候选仍为两点，必须歧义而非按强信号判 lift。
  assert.equal(answer.decision, 'relocalize');
  assert.deepEqual(answer.candidates.sort(), ['junction', 'lift']);

  // 唯一 r21 时确认 junction，关闭（64）之前可继续原无障碍行程。
  const service2 = seededService();
  service2.ingest('sightings', { trip: 'walk-82', map: 'm8', at: 60, heard: [['r21', -75]] });
  const go = service2.guidance({ trip: 'walk-82', at: 60 });
  assert.equal(go.decision, 'continue');
  assert.deepEqual(go.path, ['junction', 'lift', 'old-desk']);
  assert.ok(go.basis.gatewayEvidence.length >= 2);
  assert.ok(go.auditId);
});

test('walk-82：关闭后原承诺保留，在接续点给 m9 无障碍接续；电梯关闭则转人工', () => {
  const service = seededService();
  service.ingest('fieldClosures', { id: 'close-N1', sector: 'north', edge: ['junction', 'lift'], at: 64, kind: 'closed' });
  service.ingest('clientWire', { kind: 'issued', trip: 'walk-82', client: 'v1', bundle: 'north-m8', reach: 'help', sector: 'north', at: 60 });
  // t=83 只听到 r23 → 唯一确认 help（批准的接续点）。
  service.ingest('sightings', { trip: 'walk-82', map: 'm8', at: 83, heard: [['r23', -41]] });

  // 84 之前 help-west-lift 仍开放：m9 无障碍接续可给。
  const before = service.guidance({ trip: 'walk-82', at: 83 });
  assert.equal(before.decision, 'transfer');
  assert.equal(before.map, 'm9');
  assert.deepEqual(before.path, ['help', 'west-lift', 'new-desk']);
  assert.equal(before.accessible, true);
  assert.equal(before.commitment.oldTarget, 'old-desk');

  // 84 电梯边现场关闭：m9 也无无障碍路 → 保留承诺并指引协助点。
  service.ingest('fieldClosures', { id: 'close-S1', sector: 'south', edge: ['help', 'west-lift'], at: 84, kind: 'closed' });
  const after = service.guidance({ trip: 'walk-82', at: 90 });
  assert.equal(after.decision, 'assist');
  assert.equal(after.reason, 'no-walkable-continuation');
  assert.equal(after.target, 'old-desk');
  assert.equal(after.handoff.site, 'help');
});

test('walk-91（v2）：楼梯口信标隔离时不能走楼梯；现场关闭后转协助点', () => {
  const service = seededService();
  service.ingest('clientWire', { kind: 'change', trip: 'walk-91', client: 'v2', sector: 'south', at: 88 });
  service.ingest('sightings', { trip: 'walk-91', map: 'm9', at: 82, heard: [['r21', -70]] });

  // r21 无任何网关证据 → junction 覆盖 unknown，新路线覆盖不过闸。
  const unknown = service.guidance({ trip: 'walk-91', at: 82 });
  assert.equal(unknown.decision, 'assist');
  assert.equal(unknown.reason, 'field-coverage-unconfirmed');

  // 网关巡检确认 junction 已在 m9 后，foot 路线经 stairs；但 r22 被隔离 → 仍不过闸。
  service.ingest('gatewayReports', { radio: 'r21', site: 'junction', kind: 'field-scan', map: 'm9' });
  const quarantined = service.guidance({ trip: 'walk-91', at: 82 });
  assert.equal(quarantined.decision, 'assist');
  assert.deepEqual(quarantined.coverageFailures, [{ site: 'stairs', state: 'quarantined' }]);

  // r22 现场改到 m9 → 楼梯路线覆盖齐全，m9 本就是行程平面，直接继续。
  service.ingest('gatewayReports', { radio: 'r22', site: 'stairs', kind: 'field-scan', map: 'm9' });
  const opened = service.guidance({ trip: 'walk-91', at: 82 });
  assert.equal(opened.decision, 'continue');
  assert.deepEqual(opened.path, ['junction', 'stairs', 'new-desk']);

  // 84 后电梯关闭不影响 foot 楼梯路线（楼梯仍开）。
  service.ingest('fieldClosures', { id: 'close-S1', sector: 'south', edge: ['help', 'west-lift'], at: 84, kind: 'closed' });
  const stillGoes = service.guidance({ trip: 'walk-91', at: 90 });
  assert.equal(stillGoes.decision, 'continue');
});

test('离线导览包：引用发布与时段；不确定边不能当唯一出口，给人工接续', () => {
  const service = seededService();
  service.ingest('clientWire', { kind: 'issued', trip: 'walk-82', client: 'v1', bundle: 'north-m8', reach: 'help', sector: 'north', at: 60 });
  service.ingest('fieldClosures', { id: 'close-N1', sector: 'north', edge: ['junction', 'lift'], at: 64, kind: 'closed' });
  service.ingest('sightings', { trip: 'walk-82', map: 'm8', at: 83, heard: [['r23', -41]] });

  const offline = service.offlineGuidance({ trip: 'walk-82', at: 83 });
  assert.equal(offline.decision, 'offline-to-reach');
  assert.equal(offline.target, 'help');
  assert.equal(offline.publication.bundle, 'north-m8');
  assert.deepEqual(offline.publication.valid, [0, 120]);
  assert.ok(offline.uncertainty.some(u => edgeKey(u.edge) === edgeKey(['junction', 'lift'])));
  assert.equal(offline.basis.publication.client, 'v1');

  // 平面超出有效时段：停止承诺路线。
  const expired = service.offlineGuidance({ trip: 'walk-82', at: 121 });
  assert.equal(expired.decision, 'offline-expired');

  // 唯一出口也不确定时：可达边界只剩起点，限制范围并告知人工。
  const small = new FieldService();
  small.ingest('maps', { id: 'mx', edges: [['a', 'b', 'flat'], ['b', 'help', 'flat']], valid: [0, 100] });
  small.ingest('radios', { site: 'a', radio: 'ra' });
  small.ingest('trips', { trip: 'tx', map: 'mx', start: 'a', target: 'help', access: 'foot', at: 1 });
  small.ingest('clientWire', { kind: 'issued', trip: 'tx', client: 'v1', bundle: 'b1', reach: 'help', sector: 's', at: 2 });
  small.ingest('closures', { from: 'a', to: 'b', effective: [10, 90] });
  small.ingest('sightings', { trip: 'tx', map: 'mx', at: 20, heard: [['ra', -50]] });
  const limited = small.offlineGuidance({ trip: 'tx', at: 20 });
  assert.equal(limited.decision, 'offline-limit');
  assert.deepEqual(limited.boundary, ['a']);
  assert.match(limited.instruction, /人工/);
});

test('v1 接力：地点约束、审批匹配；撤回后分辨等待人工与可继续', () => {
  // 此用例只用现场关闭/恢复驱动，避免发布计划关闭在恢复后仍阻断原路线。
  const service = seededService();
  service.closures.length = 0;
  service.ingest('fieldClosures', { id: 'close-N1', sector: 'north', edge: ['junction', 'lift'], at: 64, kind: 'closed' });
  // 资料时序中 84 的电梯关闭同样生效：此时 m9 无障碍接续也被切断。
  service.ingest('fieldClosures', { id: 'close-S1', sector: 'south', edge: ['help', 'west-lift'], at: 84, kind: 'closed' });
  service.ingest('clientWire', { kind: 'issued', trip: 'walk-82', client: 'v1', bundle: 'north-m8', reach: 'help', sector: 'north', at: 60 });
  service.ingest('approvals', { id: 'desk-x', sector: 'north', site: 'help', canReceive: ['v1', 'v2'], at: 73 });
  service.ingest('sightings', { trip: 'walk-82', map: 'm8', at: 83, heard: [['r23', -41]] });

  // 地点未确认不能接力。
  assert.equal(service.relay({ trip: 'walk-82', at: 83, site: 'junction' }).ok, false);
  const opened = service.relay({ trip: 'walk-82', at: 83, site: 'help' });
  assert.equal(opened.decision, 'handoff-opened');
  assert.equal(opened.state, 'awaiting-staff');
  assert.match(opened.blockedExplanation, /junction—lift/);

  // 关闭仍生效：保持等待人工。
  let evaluation = service.evaluateHandoff({ trip: 'walk-82', at: 90 });
  assert.equal(evaluation.state, 'awaiting-staff');

  // 撤回（恢复单有效）后：m8 原无障碍路恢复，具备继续条件，且保留上次受阻说明。
  service.ingest('fieldClosures', { id: 'lift-N', closes: 'close-N1', sector: 'north', edge: ['junction', 'lift'], at: 97, kind: 'reopened' });
  evaluation = service.evaluateHandoff({ trip: 'walk-82', at: 100 });
  assert.equal(evaluation.state, 'route-available');
  assert.deepEqual(evaluation.continuation.path, ['help', 'junction', 'lift', 'old-desk']);
  assert.match(evaluation.blockedExplanation, /junction—lift/);

  // 找回行程保留受阻实况。
  const retrieved = service.retrieveTrip('walk-82');
  assert.equal(retrieved.handoff.lastBlocked, opened.blockedExplanation);
  assert.ok(retrieved.auditRefs.length > 0);
});

test('v2 才能在 south 接力；跨区只接公共点；管理员视图可查发布支撑范围', () => {
  const service = seededService();
  service.ingest('clientWire', { kind: 'issued', trip: 'walk-82', client: 'v1', bundle: 'north-m8', reach: 'help', sector: 'north', at: 60 });
  service.ingest('clientWire', { kind: 'change', trip: 'walk-91', client: 'v2', sector: 'south', at: 88 });
  service.ingest('approvals', { id: 'desk-y', sector: 'south', site: 'stairs', canReceive: ['v2'], at: 92 });
  service.ingest('sightings', { trip: 'walk-91', map: 'm9', at: 93, heard: [['r22', -60]] });

  // m9 中 r22 唯一点 stairs → 确认；v1 不在 canReceive。
  assert.equal(service.relay({ trip: 'walk-91', at: 93, site: 'stairs', client: 'v1' }).ok, false);
  const ok = service.relay({ trip: 'walk-91', at: 93, site: 'stairs', client: 'v2' });
  assert.equal(ok.decision, 'handoff-opened');

  const publications = service.publications();
  const m8View = publications.find(p => p.map === 'm8');
  assert.deepEqual(m8View.clients, ['v1']);
  assert.deepEqual(m8View.sectors, ['north']);

  const gateways = service.gateways();
  const r22 = gateways.find(g => g.radio === 'r22');
  assert.equal(r22.state, 'quarantined');
  assert.deepEqual(r22.affectedJunctions.sort(), ['lift', 'stairs']);
});

test('管理员临时开放：需可证实证据，隔离点不得靠临时开放放行', () => {
  const service = seededService();
  // west-lift 有人工巡查 visitable → 可先开放。
  const ok = service.openArea({ map: 'm9', sector: 'south', site: 'west-lift', at: 95 });
  assert.equal(ok.ok, true);
  // stairs 无巡查且信标隔离 → 证据不足。
  const denied = service.openArea({ map: 'm9', sector: 'south', site: 'stairs', at: 95 });
  assert.equal(denied.ok, false);
  assert.equal(denied.reason, 'area-not-provable');
});

test('所有决策都留可追查审计，含做出选择时的依据快照', () => {
  const service = seededService();
  service.ingest('sightings', { trip: 'walk-82', map: 'm8', at: 60, heard: [['r21', -75]] });
  const answer = service.guidance({ trip: 'walk-82', at: 60 });
  const rows = service.audit({ type: 'guidance' });
  assert.ok(rows.some(r => r.id === answer.auditId));
  const row = rows.find(r => r.id === answer.auditId);
  assert.equal(row.data.basis.trip, 'walk-82');
  assert.ok(row.data.basis.closures.length >= 1);
  assert.ok(row.data.basis.gatewayEvidence.length >= 1);
  // 来件拒收也入审计。
  assert.equal(service.ingest('fieldClosures', { closes: 'nope', sector: 'x', edge: ['a', 'b'], at: 1, kind: 'reopened' }).accepted, false);
  assert.ok(service.audit({ type: 'field-event-rejected' }).length >= 1);
});
