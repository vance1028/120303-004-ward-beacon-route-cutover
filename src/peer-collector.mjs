// 从现场设备替身（tools/fixture-peer.mjs）按 TCP 行 JSON 协议拉取来件。
// poll 按偏移分页，支持断线重连；command 的 transport-ack 只表示字节收讫。
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { STREAMS } from './domain.mjs';

const PEER_TIMEOUT_MS = 5000;

// 建立一条连接，等 connect 完成后再发请求，按行收集到 kind=end（或收够 frameCount 帧）。
function openSession({ port, host, payload, frameCount = null }) {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host, port });
    const lines = createInterface({ input: socket, crlfDelay: Infinity });
    const inputs = [];
    let settled = false;
    const timer = setTimeout(() => fail(new Error('peer-timeout')), PEER_TIMEOUT_MS);

    function fail(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    }
    function finish(value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // 半关闭写端，给对端留出处理 command 并落地业务日志的时间，再销毁连接。
      socket.end();
      setImmediate(() => socket.destroy());
      resolve(value);
    }

    socket.on('error', fail);
    socket.on('connect', () => socket.write(JSON.stringify(payload) + '\n'));
    lines.on('line', line => {
      let frame;
      try {
        frame = JSON.parse(line);
      } catch (error) {
        fail(error);
        return;
      }
      if (frame.error) {
        fail(new Error(frame.error));
        return;
      }
      if (frame.kind === 'input') inputs.push({ record: frame.record, offset: frame.offset });
      if (frame.kind === 'end') {
        finish({ inputs, next: frame.next, complete: frame.complete });
        return;
      }
      // command 请求只回 transport-ack，没有 end 帧，收到即完成。
      if (frame.kind === 'transport-ack') finish({ ack: frame });
    });
  });
}

// 持续轮询指定流：从 offset 起把每条 input 记录交给 onRecord，直到 end.complete。
// 偏移只是传输位置；重复连接从上次偏移继续，相同偏移在替身侧幂等。
// 不做业务流白名单校验：替身可携带任意演示流，业务校验在 collect 入库处完成。
export async function drainStream({ port, host = '127.0.0.1', stream, offset = 0, limit = 100, onRecord }) {
  if (typeof stream !== 'string' || !stream) throw new Error('需要有效的来件流名');
  let cursor = offset;
  let total = 0;
  for (;;) {
    const page = await openSession({ port, host, payload: { op: 'poll', stream, offset: cursor, limit } });
    for (const frame of page.inputs) onRecord(frame.record, frame.offset);
    total += page.inputs.length;
    cursor = page.next;
    if (page.complete) return { offset: cursor, count: total };
  }
}

// 向设备替身下发办理/控制命令；transport-ack 仅确认终端收到字节，不代表业务结果。
export async function sendCommand({ port, host = '127.0.0.1', id, data }) {
  const { ack } = await openSession({
    port, host, payload: { op: 'command', id, data }, frameCount: 1,
  });
  return ack;
}

// 一次性采集：把给定业务流列表全部拉完并逐条入库。
export async function collect(service, endpoint, streams) {
  const url = new URL(endpoint);
  const port = Number(url.port);
  const host = url.hostname;
  const summary = [];
  for (const stream of streams) {
    if (!STREAMS.includes(stream)) throw new Error(`未知来件流 ${stream}`);
    const result = await drainStream({
      port, host, stream,
      onRecord: (record, offset) => {
        const outcome = service.ingest(stream, record);
        if (!outcome.accepted) throw new Error(`${stream}#${offset} 拒收: ${outcome.reason}`);
      },
    });
    summary.push({ stream, ...result });
  }
  return summary;
}
