import http from 'node:http';
import { canonical, parse, Problem, integer, fail } from '../contract.js';

const LIMIT = 16384;
const TIMEOUT = 4000;

function respond(res, code, data) {
  if (res.destroyed) return;
  const body = canonical(data);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store', 'Connection': 'close' });
  res.end(body);
}

function reject(res, code, reason) {
  respond(res, code, { error: reason });
}

function receive(req, res, submit) {
  const chunks = [];
  let size = 0;
  let completed = false;
  const stop = setTimeout(() => {
    if (completed) return;
    completed = true;
    reject(res, 408, 'timeout');
    req.destroy();
  }, TIMEOUT);
  const finish = () => {
    clearTimeout(stop);
  };
  req.on('data', chunk => {
    if (completed) return;
    size += chunk.length;
    if (size > LIMIT) {
      completed = true;
      finish();
      reject(res, 413, 'size');
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.once('close', finish);
  req.once('error', finish);
  req.once('end', () => {
    if (completed) return;
    completed = true;
    finish();
    try {
      const raw = parse(Buffer.concat(chunks), LIMIT);
      respond(res, 200, submit(raw));
    } catch (error) {
      if (error instanceof Problem) reject(res, 400, error.code);
      else reject(res, 503, 'storage');
    }
  });
}

export function createServer(center) {
  const server = http.createServer({ requestTimeout: TIMEOUT, headersTimeout: TIMEOUT, maxHeaderSize: 8192 }, (req,res) => {
    if (req.method !== 'POST' || req.url !== '/intake' || req.headers['content-type'] !== 'application/json') {
      reject(res, 404, 'endpoint');
      return;
    }
    const length = req.headers['content-length'];
    if (length === undefined || !/^\d+$/.test(length) || Number(length) > LIMIT) {
      reject(res, 413, 'size');
      return;
    }
    receive(req, res, packet => center.submit(packet));
  });
  server.maxConnections = 12;
  server.keepAliveTimeout = 1000;
  return server;
}

export async function listen(server, port = 0) {
  integer(port, '本机端口', 0, 65535);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  return server.address().port;
}

export function send(port, data) {
  integer(port, '本机端口', 1, 65535);
  const body = canonical(data);
  if (Buffer.byteLength(body) > LIMIT) fail('size', '发送内容过长');
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/intake', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      agent: false }, res => {
      const chunks = [];
      let n = 0;
      res.on('data', value => {
        n += value.length;
        if (n > LIMIT) {
          res.destroy(new Problem('size', '回复过长'));
        } else chunks.push(value);
      });
      res.once('error', reject);
      res.once('end', () => {
        try {
          const result = parse(Buffer.concat(chunks), LIMIT);
          if (res.statusCode !== 200) fail(result.error ?? 'transport', '中心未接受该帧');
          resolve(result);
        } catch (error) {
          reject(error);
        }
      });
    });
    req.setTimeout(TIMEOUT, () => req.destroy(new Problem('timeout','本机连接超时')));
    req.once('error', reject);
    req.end(body);
  });
}
