import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import test from 'node:test';
import { packets, send } from '../tools/device-feed.mjs';

const file = new URL('../inputs.json', import.meta.url);
const input = JSON.parse(await readFile(file, 'utf8'));

const stream = "gatewayReports";

test('现场来件包含用于联调的字段关系', () => {
  assert.ok(input.radios.some(a => input.radios.some(b => a.site !== b.site && a.radio === b.radio)));
  assert.ok(input.maps[0].edges.some(edge => edge.includes('help')) && input.maps[1].edges.some(edge => edge.includes('help')));
  assert.ok(input.gatewayReports.some(a => input.gatewayReports.some(b => a.radio === b.radio && a.map !== b.map)));
  assert.ok(input.sightings[0].at < input.closures[0].effective[0] && input.sightings[1].at > input.closures[0].effective[0]);
  assert.equal(new Set(input.clientWire.map(row=>row.client)).size,2);
  assert.ok(input.fieldClosures.some(row=>row.kind==='reopened' && input.fieldClosures.some(close=>close.id===row.closes && close.sector===row.sector)));
});

test('消息保持资料顺序并原样送达本机接收端', async t => {
  const received = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    response.writeHead(204).end();
  });
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await send(file, stream, 'http://127.0.0.1:' + server.address().port + '/packets');
  assert.deepEqual(received, input[stream].map(record => ({ stream, record })));
});

test('未公布的数据流会给出错误', async () => {
  await assert.rejects(packets(file, 'toString'), /对象数组/);
});
