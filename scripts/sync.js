#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DATA_DIR = path.resolve(__dirname, '../data');
const INCOMING_FILE = path.join(DATA_DIR, 'nyaa-incoming.json');
const MOVIES_FILE = path.join(DATA_DIR, 'movies.json');
const HEX_BTIH = /^[0-9a-f]{40}$/i;
const BASE32_BTIH = /^[a-z2-7]{32}$/i;

function codeKey(code) {
  const match = /^([A-Z]{2,6})[-_]?(\d{2,5})$/i.exec(code?.trim() ?? '');
  return match ? `${match[1].toUpperCase()}-${match[2]}` : null;
}

function releaseCode(title) {
  const codes = new Set(Array.from(title.matchAll(/(?<![A-Z0-9])[A-Z]{2,6}[-_]?\d{2,5}(?![A-Z0-9])/gi),
    ([value]) => codeKey(value)));
  return codes.size === 1 ? codes.values().next().value : null;
}

function linkType(link) {
  if (typeof link !== 'string') return null;
  if (link.startsWith('magnet:?')) {
    const hashes = new URLSearchParams(link.slice(8)).getAll('xt');
    if (hashes.some(value => {
      const match = /^urn:btih:(.*)$/i.exec(value);
      return match && (HEX_BTIH.test(match[1]) || BASE32_BTIH.test(match[1]));
    })) return 'magnet';
  }
  if (/^ed2k:\/\/\|file\|[^|]+\|[1-9]\d*\|[0-9a-f]{32}\|\//i.test(link)) return 'ed2k';
  return null;
}

function xmlDecode(value) {
  return value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function parseRss(xml) {
  if (!/^\s*(?:<\?xml[^?]*\?>\s*)?<rss\b[^>]*>[\s\S]*<\/rss>\s*$/i.test(xml)
    || !/<channel\b[^>]*>[\s\S]*<\/channel>/i.test(xml)) {
    throw new Error('Expected an RSS document');
  }
  return Array.from(xml.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/g), ([, block]) => {
    const pick = tag => xmlDecode(block.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))?.[1] ?? '').trim();
    const hash = pick('nyaa:infoHash');
    const rawLink = pick('link');
    // Nyaa exposes the v1 info hash in RSS; its HTTPS link serves torrent metadata, not ed2k.
    const link = linkType(rawLink) ? rawLink : HEX_BTIH.test(hash) ? `magnet:?xt=urn:btih:${hash.toLowerCase()}` : '';
    return { title: pick('title'), link, date: pick('pubDate') };
  });
}

async function collectRss(bases, query, gatewayToken) {
  let sawEmptyFeed = false;
  for (const base of bases) {
    for (const category of ['2_2', null]) {
      const url = new URL('/', base);
      url.searchParams.set('page', 'rss');
      url.searchParams.set('q', query);
      if (category) {
        url.searchParams.set('c', category);
        url.searchParams.set('f', '0');
      }
      try {
        const headers = { Accept: 'application/rss+xml,application/xml,text/xml', 'User-Agent': 'Jasna-LTX RSS sync' };
        if (gatewayToken) headers.Authorization = `Bearer ${gatewayToken}`;
        const response = await fetch(url, {
          headers,
          redirect: gatewayToken ? 'error' : 'follow',
          signal: AbortSignal.timeout(20_000),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const releases = parseRss(await response.text());
        if (releases.length) return releases;
        sawEmptyFeed = true;
      } catch (error) {
        const causeCode = error.cause?.code;
        console.warn(`[sync] RSS ${url.hostname}: ${error.message}${causeCode ? ` (${causeCode})` : ''}`);
      }
    }
  }
  if (sawEmptyFeed) return [];
  throw new Error('No configured source returned a valid RSS feed');
}

function updateIncoming(document, releases, now) {
  const byCode = new Map();
  for (const [index, entry] of document.items.entries()) {
    const code = codeKey(entry.code);
    if (code && (!byCode.has(code) || linkType(entry.link))) byCode.set(code, index);
  }
  let added = 0;
  let repaired = 0;
  const items = [...document.items];
  const additions = [];
  for (const release of releases) {
    const type = linkType(release.link);
    const code = releaseCode(release.title);
    if (!type || !code) continue;
    const index = byCode.get(code);
    if (index !== undefined) {
      if (index >= items.length || linkType(items[index].link)) continue;
      items[index] = { ...items[index], link: release.link, linkType: type, linkPending: true };
      repaired++;
      continue;
    }
    const timestamp = Date.parse(release.date);
    byCode.set(code, items.length + additions.length);
    additions.push({
      actors: [], added_at: now.getTime(), code, comments: 0, cover: '',
      date: Number.isFinite(timestamp) ? new Date(timestamp).toISOString().slice(0, 10) : '',
      director: '', genres: [], likers: 0, link: release.link, linkPending: true,
      linkType: type, score: 0, title: release.title, _source: 'nyaa:auto',
    });
    added++;
  }
  if (!added && !repaired) return { document, added, repaired };
  return {
    document: {
      ...document, items: [...additions.reverse(), ...items], updated_at: now.toISOString(),
      nyaa: { ...document.nyaa, added: (document.nyaa?.added ?? 0) + added, checked_at: now.getTime(), ok: true, error: null },
    },
    added, repaired,
  };
}

function fillMissingLinks(catalogue, incoming, now) {
  const codes = new Map();
  for (const item of catalogue.items) {
    const code = codeKey(item.code);
    if (code) codes.set(code, (codes.get(code) ?? 0) + 1);
  }
  const candidates = new Map();
  for (const item of incoming.items) {
    const code = codeKey(item.code);
    if (code && linkType(item.link) && !candidates.has(code)) candidates.set(code, item.link);
  }
  let filled = 0;
  const items = catalogue.items.map(item => {
    const code = codeKey(item.code);
    const link = candidates.get(code);
    if (!link || codes.get(code) !== 1 || item.link?.trim() || item.links?.some(value => value?.trim())) return item;
    filled++;
    // The RSS hash is syntactically valid, but the release has not been independently verified.
    return { ...item, links: [link], pending_links: [link] };
  });
  return { document: filled ? { ...catalogue, items, updated_at: now.toISOString() } : catalogue, filled };
}

function readDocument(file) {
  const document = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(document?.items)) throw new Error(`Missing items array in ${path.basename(file)}`);
  return document;
}

async function main() {
  const gateway = process.env.NYAA_GATEWAY_URL;
  const gatewayToken = gateway ? process.env.RSS_GATEWAY_TOKEN : undefined;
  const query = process.env.NYAA_QUERY || 'LTX';
  const bases = gateway ? [gateway] : (process.env.NYAA_BASE ?? 'https://sukebei.nyaa.si')
    .split(',').map(value => value.trim()).filter(Boolean);
  if (gateway) {
    const url = new URL(gateway);
    if (url.protocol !== 'https:' || url.href !== `${url.origin}/` || query !== 'LTX') {
      throw new Error('NYAA_GATEWAY_URL must be an HTTPS origin and NYAA_QUERY must be LTX');
    }
    if (!/^[a-f0-9]{64}$/.test(gatewayToken)) throw new Error('Missing or invalid RSS_GATEWAY_TOKEN');
  }
  const maxItems = Number(process.env.MAX_ITEMS ?? '100');
  if (!Number.isSafeInteger(maxItems) || maxItems < 1) throw new Error('MAX_ITEMS must be a positive integer');

  const previous = readDocument(INCOMING_FILE);
  const catalogue = readDocument(MOVIES_FILE);
  const releases = await collectRss(bases, query, gatewayToken);
  const valid = releases.filter(release => linkType(release.link));
  if (releases.length && !valid.length) throw new Error('RSS returned items but no usable download links');
  const now = new Date();
  const incoming = updateIncoming(previous, valid.slice(0, maxItems), now);
  const merged = fillMissingLinks(catalogue, incoming.document, now);
  console.log(`[sync] rss=${releases.length} usable=${valid.length} added=${incoming.added} repaired=${incoming.repaired} filled=${merged.filled}`);
  if (process.argv.includes('--dry-run')) return;
  if (incoming.document !== previous) fs.writeFileSync(INCOMING_FILE, JSON.stringify(incoming.document, null, 2), 'utf8');
  if (merged.document !== catalogue) fs.writeFileSync(MOVIES_FILE, JSON.stringify(merged.document), 'utf8');
}

if (require.main === module) {
  main().catch(error => { console.error('[sync]', error.message); process.exitCode = 1; });
}

module.exports = { parseRss, updateIncoming, fillMissingLinks };
