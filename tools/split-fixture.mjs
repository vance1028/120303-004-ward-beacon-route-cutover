#!/usr/bin/env node
// 把一份综合资料按现场设备拆成独立 fixture 文件，便于替身分别模拟：
//   node tools/split-fixture.mjs inputs.json .tmp-fixtures
// 手机侧（扫描/行程/客户端协议）与网关侧（无线电/回执/关闭/审批）各自成文件。
import { mkdir, writeFile } from 'node:fs/promises';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const GROUPS = {
  'mobile.json': ['sightings', 'trips', 'clientWire'],
  'gateway.json': ['radios', 'gatewayReports', 'closures', 'fieldClosures', 'checks', 'approvals', 'maps', 'plans'],
};

async function main() {
  const [inputPath, outDir] = process.argv.slice(2);
  if (!inputPath || !outDir) throw new Error('用法: split-fixture.mjs <资料文件> <输出目录>');
  const data = JSON.parse(await readFile(inputPath, 'utf8'));
  await mkdir(outDir, { recursive: true });
  for (const [file, streams] of Object.entries(GROUPS)) {
    const part = {};
    for (const stream of streams) part[stream] = data[stream] ?? [];
    await writeFile(join(outDir, file), JSON.stringify(part, null, 2) + '\n');
    console.log(JSON.stringify({ file: join(outDir, file), streams }));
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
