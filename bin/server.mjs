#!/usr/bin/env node
// 现场服务入口：
//   node bin/server.mjs --http 8080
//   node bin/server.mjs --http 0 --peer tcp://127.0.0.1:7001 --streams maps,radios,...
// 可选 --seed <file> 在启动时先通过 HTTP 来件入口灌入整份资料（与联调同一路径）。
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { FieldService } from '../src/service.mjs';
import { createFieldServer } from '../src/http-server.mjs';
import { collect } from '../src/peer-collector.mjs';
import { STREAMS } from '../src/domain.mjs';

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) args[argv[i]] = argv[i + 1];
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const service = new FieldService();

  if (args['--seed']) {
    const data = JSON.parse(await readFile(args['--seed'], 'utf8'));
    for (const stream of STREAMS) {
      for (const record of data[stream] ?? []) {
        const result = service.ingest(stream, record);
        if (!result.accepted) throw new Error(`${stream} 基线来件拒收: ${result.reason}`);
      }
    }
    console.log(JSON.stringify({ kind: 'seed-loaded', streams: STREAMS.length }));
  }

  const server = createFieldServer(service);
  const port = Number(args['--http'] ?? 8080);
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  console.log(JSON.stringify({ kind: 'http-listening', httpPort: server.address().port }));

  if (args['--peer']) {
    const streams = (args['--streams'] ?? STREAMS.join(',')).split(',').map(s => s.trim()).filter(Boolean);
    collect(service, args['--peer'], streams)
      .then(summary => console.log(JSON.stringify({ kind: 'peer-collected', summary })))
      .catch(error => console.error(JSON.stringify({ kind: 'peer-error', reason: error.message })));
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
