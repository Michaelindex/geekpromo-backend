import test from 'node:test';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import express from 'express';
import { geekGuardRoutes } from '../src/routes/geekGuardRoutes.js';

async function listen(app, t) {
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

test('rotas desligadas por padrão, consultas delimitadas e revisão exclusiva do administrador', async t => {
  process.env.JWT_SECRET = 'chave-apenas-do-teste-local';
  const upstream = express();
  upstream.use(express.json());
  const calls = [];
  upstream.use((req, res) => {
    calls.push({ path: req.path, body: req.body });
    res.json({ success: true });
  });
  const base = await listen(upstream, t);
  const app = express();
  app.use(express.json());
  app.use('/private', geekGuardRoutes({ mode: 'shadow', base, publicRoutes: false }));
  app.use('/off', geekGuardRoutes({ mode: 'off', base }));
  app.use('/api', geekGuardRoutes({ mode: 'shadow', base }));
  const host = await listen(app, t);
  const request = (route, payload, token) => fetch(host + route, {
    method: payload ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + (token || '') },
    body: JSON.stringify(payload),
  });
  assert.equal((await request('/off/geek-guard/verify', {})).status, 404);
  assert.equal((await request('/api/admin/geek-guard/overview')).status, 401);
  assert.equal((await request('/api/admin/geek-guard/session', {})).status, 401);
  assert.equal((await request('/api/geek-guard/rules', {})).status, 404);
  assert.equal((await request('/api/geek-guard/report', { image: 'inválida' })).status, 400);
  assert.equal((await request('/api/admin/geek-guard/access', {})).status, 401);
  assert.equal((await request('/api/admin/geek-guard/connections')).status, 401);
  assert.equal((await request('/private/geek-guard/report', {})).status, 404);
  assert.equal((await request('/private/admin/geek-guard/connections')).status, 401);
  assert.equal(calls.length, 0);
  assert.equal((await request('/api/geek-guard/report', { description: 'Texto' })).status, 200);
  assert.equal(calls[0].path, '/guard/report');
  assert.equal(calls[0].body.image, undefined);
  const token = jwt.sign({ role: 'admin', id: 'test' }, process.env.JWT_SECRET);
  assert.equal((await request('/api/admin/geek-guard/review', { actor: 'forjado' }, token)).status, 200);
  assert.equal(calls[1].body.actor, 'test');
});
