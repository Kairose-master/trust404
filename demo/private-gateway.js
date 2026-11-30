import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { MAX_FILE_BYTES } from './audit-file.js';

const scenarios = new Set(['rejection', 'tamper', 'wrong', 'missing', 'unavailable']);
const reads = new Set(['/ui.js', '/api/samples', ...Array.from(scenarios, id => `/api/sample/${id}`)]);
const baseHeaders = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
const forwardedHeaders = ['content-type', 'content-disposition', 'content-security-policy'];

function staticFiles() {
  const assets = new Map();
  for (const [path, file, type] of [
    ['/', 'index.html', 'text/html'],
    ['/showcase', 'showcase.html', 'text/html'], ['/showcase.css', 'showcase.css', 'text/css'],
    ['/showcase.js', 'showcase.js', 'text/javascript'], ['/PretendardVariable.woff2', 'PretendardVariable.woff2', 'font/woff2'],
    ['/Pretendard-LICENSE.txt', 'Pretendard-LICENSE.txt', 'text/plain'],
  ]) {
    const body = readFileSync(new URL(file, import.meta.url));
    let style = "'self'";
    if (path === '/') {
      const css = /<style>([\s\S]*?)<\/style>/.exec(body.toString('utf8'))[1];
      style = `'sha256-${createHash('sha256').update(css.replace(/\r\n?/g, '\n')).digest('base64')}'`;
    }
    assets.set(path, { body, headers: { ...baseHeaders, 'content-type': type === 'font/woff2' ? type : `${type}; charset=utf-8`,
      'content-security-policy': `default-src 'self'; style-src ${style}; script-src 'self'; frame-ancestors 'none'; base-uri 'none'` } });
  }
  return assets;
}

class InputError extends Error {
  constructor(status, code) { super(code); this.status = status; }
}
const isMap = value => value !== null && typeof value === 'object' && !Array.isArray(value);

async function archiveBody(req) {
  let bytes = 0;
  const chunks = [];
  if (Number(req.headers['content-length']) > MAX_FILE_BYTES) throw new InputError(413, 'FILE_TOO_LARGE');
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > MAX_FILE_BYTES) throw new InputError(413, 'FILE_TOO_LARGE');
    chunks.push(chunk);
  }
  const body = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, bytes);
  let value;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)); } catch { throw new InputError(400, 'INVALID_JSON'); }
  if (value?.format !== 'trust404-audit-v1') throw new InputError(400, 'INVALID_FILE_FORMAT');
  if (!isMap(value.batches)) throw new InputError(400, 'INVALID_BATCHES');
  if (!isMap(value.blobs)) throw new InputError(400, 'INVALID_BLOBS');
  if (Object.keys(value.batches).length > 1000 || Object.keys(value.blobs).length > 10000) throw new InputError(413, 'FILE_TOO_LARGE');
  return { body, profileId: value.profileId };
}

function json(res, status, data, head = false, csp = null) {
  res.writeHead(status, { ...baseHeaders, 'content-type': 'application/json', ...(csp && { 'content-security-policy': csp }) }).end(head ? null : JSON.stringify(data));
}

export async function startPrivateGateway({ demoPort = 4040, origins = [] } = {}) {
  if (!Number.isInteger(demoPort) || demoPort < 1 || demoPort > 65535) throw Error('INVALID_DEMO_PORT');
  const allowed = new Map();
  for (const origin of origins) {
    const url = new URL(origin);
    if (url.protocol !== 'https:' || url.origin !== origin) throw Error('INVALID_PRIVATE_ORIGIN');
    allowed.set(url.host, origin);
  }
  const assets = staticFiles();
  const getLocal = (path, options) => fetch(`http://127.0.0.1:${demoPort}${path}`, {
    ...options, redirect: 'error', signal: AbortSignal.timeout(6500),
  });
  async function readLocal(path) {
    const r = await getLocal(path);
    if (!r.ok) { await r.body?.cancel(); throw Error('LOCAL_DEMO_UNAVAILABLE'); }
    return r.json();
  }
  async function localStatus() {
    const r = await getLocal('/api/status');
    if (!r.ok) { await r.body?.cancel(); throw Error('LOCAL_DEMO_UNAVAILABLE'); }
    const s = await r.json();
    if (s.environment !== 'local-anvil' || s.chainId !== 31337 || s.aomiConnected !== false ||
        !Array.isArray(s.scenarios) || s.scenarios.length !== scenarios.size ||
        !s.scenarios.every(item => scenarios.has(item.id) && /^0x[0-9a-f]{64}$/.test(item.policyHash)) ||
        new Set(s.scenarios.map(item => item.id)).size !== scenarios.size || new Set(s.scenarios.map(item => item.policyHash)).size !== scenarios.size) throw Error('LOCAL_DEMO_REQUIRED');
    return { status: s, csp: r.headers.get('content-security-policy') };
  }
  async function visibleProfiles() {
    const [{ status: s }, profiles] = await Promise.all([localStatus(), readLocal('/api/profiles')]);
    const active = new Set(s.scenarios.map(item => item.policyHash));
    return profiles.filter(profile => profile.chainId === '31337' && active.has(profile.id));
  }
  async function relay(res, upstream, head = false) {
    if (!upstream.ok) { await upstream.body?.cancel(); throw Error('LOCAL_DEMO_UNAVAILABLE'); }
    const headers = { ...baseHeaders };
    for (const key of forwardedHeaders) if (upstream.headers.has(key)) headers[key] = upstream.headers.get(key);
    const bytes = head ? null : Buffer.from(await upstream.arrayBuffer());
    if (head) await upstream.body?.cancel();
    res.writeHead(upstream.status, headers).end(bytes);
  }

  await visibleProfiles();
  let uploads = 0;
  const server = createServer({ requestTimeout: 10000, headersTimeout: 5000, connectionsCheckingInterval: 1000 }, async (req, res) => {
    const path = req.url, head = req.method === 'HEAD';
    try {
      const origin = allowed.get(req.headers.host);
      if (!origin) throw new InputError(403, 'PRIVATE_DEMO_HOST_REQUIRED');
      if ((req.method === 'POST' || req.headers.origin !== undefined) && req.headers.origin !== origin) throw new InputError(403, 'PRIVATE_DEMO_ORIGIN_REQUIRED');
      if (req.method === 'GET' || head) {
        const asset = assets.get(path);
        if (asset) return res.writeHead(200, asset.headers).end(head ? null : asset.body);
        if (path === '/api/profiles') return json(res, 200, await visibleProfiles(), head);
        if (path === '/api/status') {
          const { status, csp } = await localStatus();
          return json(res, 200, status, head, csp);
        }
        if (reads.has(path)) return await relay(res, await getLocal(path), head);
      }
      if (req.method !== 'POST' || path !== '/api/audit-file') throw new InputError(404, 'DEMO_ROUTE_NOT_FOUND');
      if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') throw new InputError(415, 'JSON_REQUIRED');
      if (uploads >= 2) throw new InputError(429, 'AUDIT_BUSY');
      uploads++;
      try {
        const { body, profileId } = await archiveBody(req);
        if (!(await visibleProfiles()).some(p => p.id === profileId)) throw new InputError(422, 'UNKNOWN_TRUST_PROFILE');
        const result = await getLocal(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
        if (!result.ok) {
          const { error } = await result.json();
          if (error === 'INVALID_NUMBER' || error === 'INVALID_UNICODE') throw new InputError(400, error);
          throw Error('LOCAL_DEMO_UNAVAILABLE');
        }
        await relay(res, result);
      } finally { uploads--; }
    } catch (error) {
      if (!req.complete) res.setHeader('connection', 'close');
      if (!res.destroyed && !res.headersSent) json(res, error instanceof InputError ? error.status : 502,
        { error: error instanceof InputError ? error.message : 'LOCAL_DEMO_UNAVAILABLE' }, head);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const host = `127.0.0.1:${server.address().port}`;
  allowed.set(host, `http://${host}`);
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = await startPrivateGateway({ origins: process.argv.slice(2) });
  console.log(`PRIVATE_AUDIT_READY ${server.address().port}`);
}
