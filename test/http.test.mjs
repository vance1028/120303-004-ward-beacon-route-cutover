import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import test from 'node:test';
import { FieldService } from '../src/service.mjs';
import { createFieldServer } from '../src/http-server.mjs';

const file = new URL('../inputs.json', import.meta.url);
const input = JSON.parse(await readFile(file, 'utf8'));

async function start() {
  const service = new FieldService();
  const server = createFieldServer(service);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (path, body) => {
    const res = await fetch(base + path, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  const get = async path => (await fetch(base + path)).json();
  const stop = () => new Promise((resolve, reject) => server.close(e => e ? reject(e) : resolve()));
  return { service, base, post, get, stop };
}

// 与 device-feed 的 send 相同的来件路径：逐条 {stream, record}。
async function feed(post, stream, records) {
  for (const record of records) {
    const res = await post('/ingest', { stream, record });
    assert.equal(res.status, 202, JSON.stringify(res.body));
  }
}

test('HTTP 端到端：资料全量来件后，关闭前后引导与离线承诺符合现场实际', async t => {
  const harness = start();
  const { post, get, stop } = await harness;
  t.after(stop);

  for (const stream of ['maps', 'radios', 'gatewayReports', 'closures', 'trips', 'checks', 'plans']) {
    await feed(post, stream, input[stream]);
  }
  await feed(post, 'clientWire', input.clientWire);
  await feed(post, 'fieldClosures', input.fieldClosures);
  await feed(post, 'approvals', input.approvals);
  await feed(post, 'sightings', [input.sightings[0]]);

  // t=60：r21+r22 在 m8 上候选 junction/lift 两点 → 只能要求重新定位，不按强信号猜。
  const ambiguous = await post('/guidance', { trip: 'walk-82', at: 60 });
  assert.equal(ambiguous.body.decision, 'relocalize');
  assert.deepEqual(ambiguous.body.candidates.sort(), ['junction', 'lift']);

  // 资料里 t=83 的真实扫描同时听到 r23 与越界的 r22，候选 help/lift 两点 → 证据不足先要求重新定位。
  await feed(post, 'sightings', [input.sightings[1]]);
  const ambiguous83 = await post('/guidance', { trip: 'walk-82', at: 83 });
  assert.equal(ambiguous83.body.decision, 'relocalize');
  assert.deepEqual(ambiguous83.body.candidates.sort(), ['help', 'lift']);

  // 人走到 help 公共点，只听到该点广播 r23 → 唯一确认；junction-lift 已关，走 m9 无障碍接续。
  await feed(post, 'sightings', [{ trip: 'walk-82', map: 'm8', at: 83.5, heard: [['r23', -41]] }]);
  const transfer = await post('/guidance', { trip: 'walk-82', at: 83.5 });
  assert.equal(transfer.body.decision, 'transfer');
  assert.deepEqual(transfer.body.path, ['help', 'west-lift', 'new-desk']);
  assert.equal(transfer.body.commitment.oldTarget, 'old-desk');

  // t=90：south 的电梯关闭（84）使 m9 无障碍路也断掉 → 保留承诺、转人工协助点。
  const assist = await post('/guidance', { trip: 'walk-82', at: 90 });
  assert.equal(assist.body.decision, 'assist');
  assert.equal(assist.body.reason, 'no-walkable-continuation');
  assert.equal(assist.body.handoff.site, 'help');

  // 离线：引用发布号与有效时段，junction-lift 为不确定边，只能承诺到 reach=help。
  const offline = await post('/offline-guidance', { trip: 'walk-82', at: 83.5 });
  assert.equal(offline.body.decision, 'offline-to-reach');
  assert.equal(offline.body.publication.bundle, 'north-m8');
  assert.deepEqual(offline.body.publication.valid, [0, 120]);
  assert.ok(offline.body.uncertainty.length >= 1);

  // 网关视图：r22 签收 m9 但实际仍播 m8 → 隔离，影响 lift/stairs 两个路口。
  const { gateways } = await get('/gateways');
  const r22 = gateways.find(g => g.radio === 'r22');
  assert.equal(r22.state, 'quarantined');
  assert.deepEqual(r22.affectedJunctions.sort(), ['lift', 'stairs']);

  // 发布视图：每个在用发布支撑的客户端、分区与有效范围可查。
  const { publications } = await get('/publications');
  assert.deepEqual(publications.map(p => p.map).sort(), ['m8', 'm9']);
  const m8 = publications.find(p => p.map === 'm8');
  assert.deepEqual(m8.clients, ['v1']);
  assert.deepEqual(m8.sectors, ['north']);

  // 审计可按行程追查，决策带依据快照。
  const audit = await get('/audit?trip=walk-82&type=guidance');
  assert.ok(audit.audit.length >= 2);
  assert.ok(audit.audit.every(row => row.data.basis?.trip === 'walk-82'));
});

test('HTTP 端到端：v1 前台接力有地点约束；撤回后可分辨等待人工与可继续', async t => {
  const { post, get, stop } = await start();
  t.after(stop);
  for (const stream of ['maps', 'radios', 'gatewayReports', 'trips', 'plans']) {
    await feed(post, stream, input[stream]);
  }
  await feed(post, 'clientWire', [input.clientWire[0]]);
  await feed(post, 'approvals', [input.approvals[0]]);
  // 人在 help 点只听到该点广播，定位唯一确认（原资料扫描含越界 r22，会判歧义）。
  await feed(post, 'sightings', [{ trip: 'walk-82', map: 'm8', at: 89, heard: [['r23', -41]] }]);
  await feed(post, 'fieldClosures', [input.fieldClosures[0], input.fieldClosures[1]]);

  // 不在实际确认地点不能接力。
  const wrong = await post('/relay', { trip: 'walk-82', at: 90, site: 'junction' });
  assert.equal(wrong.status, 409);
  // help 点已由 r23 唯一确认且审批接收 v1。
  const opened = await post('/relay', { trip: 'walk-82', at: 90, site: 'help' });
  assert.equal(opened.status, 200);
  assert.equal(opened.body.state, 'awaiting-staff');
  assert.ok(opened.body.blockedExplanation);

  // 两条关闭都在生效：仍需人工带领。
  let evaluation = await post('/handoff/evaluate', { trip: 'walk-82', at: 95 });
  assert.equal(evaluation.body.state, 'awaiting-staff');

  // 恢复单到达（只对 close-N1 有效）：m8 原路线恢复，具备继续条件，受阻说明保留。
  await feed(post, 'fieldClosures', [input.fieldClosures[2]]);
  evaluation = await post('/handoff/evaluate', { trip: 'walk-82', at: 100 });
  assert.equal(evaluation.body.state, 'route-available');
  assert.ok(evaluation.body.blockedExplanation);

  // 找回行程：保留上次受阻的实际说明与全部审计引用。
  const retrieved = await get('/trip/walk-82');
  assert.equal(retrieved.handoff.lastBlocked, opened.body.blockedExplanation);
  assert.ok(retrieved.auditRefs.length > 0);
});

test('HTTP 端到端：v2 分区修订与临时开放；现场恢复后路线重新可用', async t => {
  const { post, get, stop } = await start();
  t.after(stop);
  for (const stream of ['maps', 'radios', 'gatewayReports', 'trips', 'checks', 'plans']) {
    await feed(post, stream, input[stream]);
  }
  await feed(post, 'clientWire', [input.clientWire[2]]);
  await feed(post, 'sightings', [{ trip: 'walk-91', map: 'm9', at: 82, heard: [['r21', -70]] }]);

  // junction 的 r21 无网关证据 → 新平面 m9 路线覆盖未确认。
  const first = await post('/guidance', { trip: 'walk-91', at: 82 });
  assert.equal(first.body.decision, 'assist');
  assert.equal(first.body.reason, 'field-coverage-unconfirmed');

  // 巡检确认 junction；r22 仍隔离 → 楼梯路线仍不可用。
  await feed(post, 'gatewayReports', [{ radio: 'r21', site: 'junction', kind: 'field-scan', map: 'm9' }]);
  const still = await post('/guidance', { trip: 'walk-91', at: 82 });
  assert.equal(still.body.coverageFailures[0].state, 'quarantined');

  // 现场把 r22 改播 m9 → 覆盖齐全，foot 路线经 stairs 继续。
  await feed(post, 'gatewayReports', [{ radio: 'r22', site: 'stairs', kind: 'field-scan', map: 'm9' }]);
  const opened = await post('/guidance', { trip: 'walk-91', at: 82 });
  assert.equal(opened.body.decision, 'continue');
  assert.deepEqual(opened.body.path, ['junction', 'stairs', 'new-desk']);

  // 管理员凭人工巡查先开放可证实区域。
  const area = await post('/areas/open', { map: 'm9', sector: 'south', site: 'west-lift', at: 95 });
  assert.equal(area.body.ok, true);
  // clinic 在 m9 上无巡查记录、无信标证据 → 不可证实，拒绝开放。
  const denied = await post('/areas/open', { map: 'm9', sector: 'south', site: 'clinic', at: 95 });
  assert.equal(denied.status, 409);
  assert.equal(denied.body.reason, 'area-not-provable');

  const { audit } = await get('/audit?type=open-area');
  assert.ok(audit.some(r => r.data.site === 'west-lift'));
});

test('未知来件流与坏请求被拒，且不污染服务状态', async t => {
  const { post, stop } = await start();
  t.after(stop);
  const bad = await post('/ingest', { stream: 'toString', record: {} });
  assert.equal(bad.status, 400);
  const malformed = await post('/ingest', { stream: 'trips', record: { trip: 'x' } });
  assert.equal(malformed.status, 422);
  assert.equal((await post('/guidance', { trip: 'x', at: 1 })).body.reason, 'unknown-trip');
});
