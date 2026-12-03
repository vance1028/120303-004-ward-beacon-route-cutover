// 端到端联调：两个独立 TCP 替身分别扮演手机侧与现场网关，服务按 poll 偏移拉取来件，
// 并验证断线重连、command 只回 transport-ack、以及通道关闭后两类客户端在各自分区继续办理。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { fixturePeer } from '../tools/fixture-peer.mjs';
import { FieldService } from '../src/service.mjs';
import { collect, drainStream, sendCommand } from '../src/peer-collector.mjs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const rootUrl = new URL('..', import.meta.url);
const rootPath = fileURLToPath(rootUrl);
const peerPath = join(rootPath, 'tools', 'fixture-peer.mjs');
const fixtureDir = join(rootPath, '.tmp', 'fixtures');
const mobileFile = join(fixtureDir, 'mobile.json');
const gatewayFile = join(fixtureDir, 'gateway.json');

// 与 tools/split-fixture.mjs 相同的分组，测试启动时确保本机替身资料存在。
const GROUPS = {
  'mobile.json': ['sightings', 'trips', 'clientWire'],
  'gateway.json': ['radios', 'gatewayReports', 'closures', 'fieldClosures', 'checks', 'approvals', 'maps', 'plans'],
};
{
  const source = JSON.parse(await readFile(join(rootPath, 'inputs.json'), 'utf8'));
  await mkdir(fixtureDir, { recursive: true });
  for (const [file, streams] of Object.entries(GROUPS)) {
    const part = Object.fromEntries(streams.map(stream => [stream, source[stream] ?? []]));
    await writeFile(join(fixtureDir, file), JSON.stringify(part, null, 2) + '\n');
  }
}
const mobile = JSON.parse(await readFile(mobileFile, 'utf8'));
const gateway = JSON.parse(await readFile(gatewayFile, 'utf8'));

function listen(peer) {
  return new Promise(resolve => peer.listen(0, '127.0.0.1', () => resolve(peer.address().port)));
}

async function spawnPeer(file) {
  const child = spawn(process.execPath, [peerPath, file], { stdio: ['ignore', 'pipe', 'inherit'] });
  const stdout = createInterface({ input: child.stdout });
  const first = JSON.parse((await once(stdout, 'line'))[0]);
  return { process: child, port: first.port, stdout };
}

test('双替身联调：手机侧与网关侧来件分别采集，服务据此给出分区引导', { timeout: 10000 }, async t => {
  const mobilePeer = await spawnPeer(mobileFile);
  const gatewayPeer = await spawnPeer(gatewayFile);
  t.after(async () => {
    mobilePeer.process.kill();
    gatewayPeer.process.kill();
    await once(mobilePeer.process, 'exit');
    await once(gatewayPeer.process, 'exit');
  });

  const service = new FieldService();
  // 网关侧先到：地图、信标、回执、关闭/恢复、审批全部入库。
  const gatewaySummary = await collect(service, `tcp://127.0.0.1:${gatewayPeer.port}`,
    ['maps', 'radios', 'gatewayReports', 'closures', 'checks', 'plans', 'fieldClosures', 'approvals']);
  assert.ok(gatewaySummary.every(row => row.count >= 0));
  assert.equal(service.maps.size, 2);
  assert.equal(service.trips.size, 0);

  // 手机侧后到：行程、扫描、客户端协议入库。
  await collect(service, `tcp://127.0.0.1:${mobilePeer.port}`, ['trips', 'clientWire', 'sightings']);
  assert.equal(service.trips.size, 2);

  // 资料里 t=83 的真实扫描同时听到 r23 与越界 r22 → 证据不足，先要求重新定位。
  assert.equal(service.guidance({ trip: 'walk-82', at: 90 }).decision, 'relocalize');

  // 人走到 help 公共点，只听到该点广播 r23 → 唯一确认。
  service.ingest('sightings', { trip: 'walk-82', map: 'm8', at: 89, heard: [['r23', -41]] });

  // 通道关闭后：walk-82（north, v1）在 help 点；84 电梯关闭后无障碍接续亦断 → assist。
  const north = service.guidance({ trip: 'walk-82', at: 90 });
  assert.equal(north.decision, 'assist');
  assert.equal(north.handoff.site, 'help');

  // walk-91（south, v2）无扫描 → 要求重新定位，不能凭空给方向。
  const south = service.guidance({ trip: 'walk-91', at: 90 });
  assert.equal(south.decision, 'relocalize');

  // 离线 walk-82：引用发布 north-m8 与有效时段，安全边界到 help。
  const offline = service.offlineGuidance({ trip: 'walk-82', at: 89 });
  assert.equal(offline.publication.bundle, 'north-m8');
  assert.ok(['offline-to-reach', 'offline-limit'].includes(offline.decision));
});

test('替身分页与重连：偏移幂等，重复轮询得到相同记录', async t => {
  const input = { demo: [{ id: 1 }, { id: 2 }, { id: 3 }] };
  const peer = fixturePeer(input, () => {});
  const port = await listen(peer);
  t.after(() => new Promise(resolve => peer.close(resolve)));

  const seen = [];
  const first = await drainStream({
    port, stream: 'demo', offset: 0, limit: 1,
    onRecord: record => seen.push(record),
  });
  assert.equal(first.offset, 3);
  assert.deepEqual(seen, input.demo);

  // 同一偏移重新拉取，记录一致。
  const again = [];
  await drainStream({ port, stream: 'demo', offset: 1, limit: 2, onRecord: r => again.push(r) });
  assert.deepEqual(again, [{ id: 2 }, { id: 3 }]);
});

test('command 的 transport-ack 只确认字节；无效 poll 报错', async t => {
  const gatewayPeer = await spawnPeer(gatewayFile);
  t.after(async () => {
    gatewayPeer.process.kill();
    await once(gatewayPeer.process, 'exit');
  });
  // 先挂好子进程日志监听，再发命令，避免行事件在 once 注册前已到达。
  const loggedP = once(gatewayPeer.stdout, 'line').then(([line]) => JSON.parse(line));
  const ack = await sendCommand({
    port: gatewayPeer.port, id: 'cmd-1',
    data: { kind: 'dispatch', site: 'help', trip: 'walk-82' },
  });
  assert.deepEqual(ack, { kind: 'transport-ack', id: 'cmd-1' });
  const logged = await loggedP;
  assert.equal(logged.kind, 'received-command');
  assert.equal(logged.data.trip, 'walk-82');

  // 坏轮询由替身返回错误帧，采集器转为异常。
  await assert.rejects(
    drainStream({ port: gatewayPeer.port, stream: 'nope', onRecord: () => {} }),
    /invalid-poll|未知来件流/,
  );
});

test('增量来件：网关后续巡检经同一 TCP 通道到达后，隔离解除并开放路线', async t => {
  const gatewayPeer = await spawnPeer(gatewayFile);
  const mobilePeer = await spawnPeer(mobileFile);
  t.after(async () => {
    gatewayPeer.process.kill();
    mobilePeer.process.kill();
    await once(gatewayPeer.process, 'exit');
    await once(mobilePeer.process, 'exit');
  });

  const service = new FieldService();
  await collect(service, `tcp://127.0.0.1:${gatewayPeer.port}`,
    ['maps', 'radios', 'gatewayReports', 'closures', 'checks', 'plans', 'approvals']);
  await collect(service, `tcp://127.0.0.1:${mobilePeer.port}`, ['trips', 'clientWire']);
  // 手机在 junction 听到 r21。
  service.ingest('sightings', { trip: 'walk-91', map: 'm9', at: 82, heard: [['r21', -70]] });

  // 初始：r21 无证据、r22 隔离 → 新平面路线不可下发。
  assert.equal(service.guidance({ trip: 'walk-91', at: 82 }).reason, 'field-coverage-unconfirmed');

  // 模拟现场后续巡检（新替身文件里追加记录后重新拉取）。
  const extra = {
    gatewayReports: [
      ...gateway.gatewayReports,
      { radio: 'r21', site: 'junction', kind: 'field-scan', map: 'm9' },
      { radio: 'r22', site: 'stairs', kind: 'field-scan', map: 'm9' },
    ],
  };
  const extraPeer = fixturePeer(extra, () => {});
  const extraPort = await listen(extraPeer);
  t.after(() => new Promise(resolve => extraPeer.close(resolve)));
  await drainStream({
    port: extraPort, stream: 'gatewayReports',
    offset: gateway.gatewayReports.length, limit: 10,
    onRecord: record => service.ingest('gatewayReports', record),
  });

  const answer = service.guidance({ trip: 'walk-91', at: 82 });
  assert.equal(answer.decision, 'continue');
  assert.deepEqual(answer.path, ['junction', 'stairs', 'new-desk']);
});
