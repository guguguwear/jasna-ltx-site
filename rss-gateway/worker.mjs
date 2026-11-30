import { timingSafeEqual } from 'node:crypto';
import { Buffer } from 'node:buffer';

const origin = 'https://sukebei.nyaa.si/';
const queries = new Set(['?page=rss&q=LTX', '?page=rss&q=LTX&c=2_2&f=0']);
const bearer = /^Bearer ([a-f0-9]{64})$/;
const headers = { 'Cache-Control': 'no-store' };

export default {
  async fetch(request, env) {
    const { pathname, search } = new URL(request.url);
    if (request.method !== 'GET' || pathname !== '/' || !queries.has(search)) {
      return new Response('Not found', { status: 404, headers });
    }
    const token = bearer.exec(request.headers.get('Authorization') ?? '')?.[1];
    const expected = env.RSS_GATEWAY_TOKEN;
    if (!token || !/^[a-f0-9]{64}$/.test(expected)
      || !timingSafeEqual(Buffer.from(token, 'hex'), Buffer.from(expected, 'hex'))) {
      return new Response('Unauthorized', { status: 401, headers });
    }
    try {
      const upstream = await fetch(new URL(search, origin), {
        headers: { Accept: 'application/rss+xml,application/xml,text/xml', 'User-Agent': 'Jasna-LTX RSS sync' },
        redirect: 'manual',
        cache: 'no-store',
        signal: AbortSignal.timeout(15_000),
      });
      if (!upstream.ok) return new Response(`RSS upstream HTTP ${upstream.status}`, { status: 502, headers });
      return new Response(upstream.body, { headers: { ...headers, 'Content-Type': 'application/rss+xml; charset=utf-8' } });
    } catch {
      return new Response('RSS upstream unavailable', { status: 502, headers });
    }
  },
};
