import assert from 'node:assert/strict';
import { test } from 'node:test';
import gateway from '../rss-gateway/worker.mjs';

const token = '1'.repeat(64);
const env = { RSS_GATEWAY_TOKEN: token };
const endpoint = 'https://gateway.example/?page=rss&q=LTX&c=2_2&f=0';
const authorized = { Authorization: `Bearer ${token}` };

function request(url = endpoint, headers = authorized, method = 'GET') {
  return new Request(url, { method, headers });
}

test('RSS gateway rejects invalid requests before touching upstream', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected upstream call'));
  assert.equal((await gateway.fetch(request(endpoint, {}), env)).status, 401);
  assert.equal((await gateway.fetch(request(endpoint, { Authorization: `Bearer ${'2'.repeat(64)}` }), env)).status, 401);
  assert.equal((await gateway.fetch(request(), { RSS_GATEWAY_TOKEN: 'invalid' })).status, 401);
  assert.equal((await gateway.fetch(request(), {})).status, 401);
  assert.equal((await gateway.fetch(request('https://gateway.example/?page=rss'), env)).status, 404);
  assert.equal((await gateway.fetch(request(`${endpoint}&url=https://other.example/`), env)).status, 404);
  assert.equal((await gateway.fetch(request(endpoint, authorized, 'POST'), env)).status, 404);
  assert.equal(fetch.mock.callCount(), 0);
});

test('RSS gateway fixes the upstream and never forwards authentication or redirects', async t => {
  const xml = '<rss><channel></channel></rss>';
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(String(url), 'https://sukebei.nyaa.si/?page=rss&q=LTX&c=2_2&f=0');
    assert.equal(options.redirect, 'manual');
    assert.equal(new Headers(options.headers).has('Authorization'), false);
    return new Response(xml, { headers: { 'Set-Cookie': 'upstream=ignored' } });
  });
  const response = await gateway.fetch(request(), env);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal(response.headers.has('Set-Cookie'), false);
  assert.equal(await response.text(), xml);
});

test('RSS gateway reports an upstream redirect or transport failure as an error', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.redirect('https://other.example/'));
  const redirect = await gateway.fetch(request('https://gateway.example/?page=rss&q=LTX'), env);
  assert.equal(redirect.status, 502);
  assert.equal(redirect.headers.has('Location'), false);
  fetch.mock.mockImplementation(async () => { throw new TypeError('fetch failed'); });
  assert.equal((await gateway.fetch(request(), env)).status, 502);
});
