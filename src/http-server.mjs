// HTTP 现场接口：手机侧查询/行程来件、网关与管理员来件均走同一 JSON 入口。
import { createServer } from 'node:http';
import { STREAMS } from './domain.mjs';

async function readJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = Buffer.concat(chunks).toString('utf8');
  if (!body) return {};
  return JSON.parse(body);
}

function sendJson(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

export function createFieldServer(service) {
  return createServer(async (request, response) => {
    const url = new URL(request.url, 'http://field');
    try {
      if (request.method === 'POST' && url.pathname === '/ingest') {
        const packet = await readJson(request);
        if (!packet || typeof packet !== 'object' || !STREAMS.includes(packet.stream)) {
          return sendJson(response, 400, { accepted: false, reason: 'unknown-stream' });
        }
        const result = service.ingest(packet.stream, packet.record);
        return sendJson(response, result.accepted ? 202 : 422, result);
      }
      if (request.method === 'POST' && url.pathname === '/guidance') {
        const query = await readJson(request);
        return sendJson(response, 200, service.guidance(query));
      }
      if (request.method === 'POST' && url.pathname === '/offline-guidance') {
        const query = await readJson(request);
        return sendJson(response, 200, service.offlineGuidance(query));
      }
      if (request.method === 'POST' && url.pathname === '/relay') {
        const query = await readJson(request);
        const result = service.relay(query);
        return sendJson(response, result.ok ? 200 : 409, result);
      }
      if (request.method === 'POST' && url.pathname === '/handoff/evaluate') {
        const query = await readJson(request);
        const result = service.evaluateHandoff(query);
        return sendJson(response, result.ok ? 200 : 404, result);
      }
      if (request.method === 'POST' && url.pathname === '/areas/open') {
        const query = await readJson(request);
        const result = service.openArea(query);
        return sendJson(response, result.ok ? 200 : 409, result);
      }
      if (request.method === 'GET' && url.pathname === '/publications') {
        return sendJson(response, 200, { publications: service.publications() });
      }
      if (request.method === 'GET' && url.pathname === '/gateways') {
        return sendJson(response, 200, { gateways: service.gateways() });
      }
      if (request.method === 'GET' && url.pathname.startsWith('/trip/')) {
        const id = decodeURIComponent(url.pathname.slice('/trip/'.length));
        const result = service.retrieveTrip(id);
        return sendJson(response, result.ok ? 200 : 404, result);
      }
      if (request.method === 'GET' && url.pathname === '/audit') {
        const filter = {};
        if (url.searchParams.get('type')) filter.type = url.searchParams.get('type');
        if (url.searchParams.get('trip')) filter.trip = url.searchParams.get('trip');
        if (url.searchParams.get('limit')) filter.limit = Number(url.searchParams.get('limit'));
        return sendJson(response, 200, { audit: service.audit(filter) });
      }
      sendJson(response, 404, { error: 'not-found' });
    } catch (error) {
      sendJson(response, 400, { error: 'bad-request', reason: error.message });
    }
  });
}
