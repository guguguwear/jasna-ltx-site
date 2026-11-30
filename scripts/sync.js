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

function magnetHash(link) {
  if (!link?.startsWith('magnet:?')) return null;
  for (const value of new URLSearchParams(link.slice(8)).getAll('xt')) {
    const match = /^urn:btih:(.*)$/i.exec(value);
    if (match && (HEX_BTIH.test(match[1]) || BASE32_BTIH.test(match[1]))) return match[1].toLowerCase();
  }
  return null;
}

function linkType(link) {
  if (typeof link !== 'string') return null;
  if (magnetHash(link)) return 'magnet';
  if (/^ed2k:\/\/\|file\|[^|]+\|[1-9]\d*\|[0-9a-f]{32}\|\//i.test(link)) return 'ed2k';
  return null;
}

function xmlDecode(value) {
  return value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function releaseIdentity(link) {
  return magnetHash(link) ?? link;
}

function sourceUrl(value) {
  return /^https:\/\/sukebei\.nyaa\.si\/view\/\d+$/.test(value) ? value : '';
}

function releaseSize(value) {
  const match = /^(\d+(?:\.\d+)?)\s*(B|KiB|MiB|GiB|TiB)$/.exec(value);
  if (!match) return 0;
  const bytes = Math.round(Number(match[1]) * 1024 ** ['B', 'KiB', 'MiB', 'GiB', 'TiB'].indexOf(match[2]));
  return Number.isSafeInteger(bytes) ? bytes : 0;
}

function parseRss(xml) {
  if (!/^\s*(?:<\?xml[^?]*\?>\s*)?<rss\b[^>]*>[\s\S]*<\/rss>\s*$/i.test(xml)
    || !/<channel\b[^>]*>[\s\S]*<\/channel>/i.test(xml)) {
    throw new Error('Expected an RSS document');
  }
  return Array.from(xml.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/g), ([, block]) => {
    const pick = tag => xmlDecode(block.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`))?.[1] ?? '').trim();
    const hash = pick('nyaa:infoHash');
    const rawLink = pick('link');
    // Nyaa exposes the v1 info hash in RSS; its HTTPS link serves torrent metadata, not ed2k.
    const link = linkType(rawLink) ? rawLink : HEX_BTIH.test(hash) ? `magnet:?xt=urn:btih:${hash.toLowerCase()}` : '';
    return { title: pick('title'), link, date: pick('pubDate'),
      url: sourceUrl(pick('guid')), size: releaseSize(pick('nyaa:size')) };
  });
}

async function collectRss(bases, query, gatewayToken) {
  let sawEmptyFeed = false;
  for (const base of bases) {
    const url = new URL('/', base);
    url.searchParams.set('q', query);
    url.searchParams.set('page', 'rss');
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
  if (sawEmptyFeed) return [];
  throw new Error('No configured source returned a valid RSS feed');
}

function candidateOf(release, now) {
  const timestamp = Date.parse(release.date);
  return {
    added_at: now.getTime(), code: releaseCode(release.title) ?? '',
    date: Number.isFinite(timestamp) ? new Date(timestamp).toISOString().slice(0, 10) : '',
    link: release.link, linkPending: false, linkType: linkType(release.link),
    size: release.size ?? 0, title: release.title, url: release.url ?? '', _source: 'nyaa:auto',
  };
}

function updateIncoming(document, releases, now) {
  const known = new Map();
  const legacyByCode = new Map();
  for (const [index, entry] of document.items.entries()) {
    if (linkType(entry.link)) known.set(releaseIdentity(entry.link), index);
    else {
      const code = codeKey(entry.code);
      if (code) legacyByCode.set(code, index);
    }
  }
  let added = 0;
  let repaired = 0;
  let enriched = 0;
  const items = [...document.items];
  const additions = [];
  for (const release of releases) {
    if (!linkType(release.link)) continue;
    const identity = releaseIdentity(release.link);
    const candidate = candidateOf(release, now);
    if (known.has(identity)) {
      // Only fill source metadata previously missing from a retained candidate.
      const index = known.get(identity);
      if (index >= items.length) continue;
      const entry = items[index];
      const values = Object.fromEntries(['date', 'size', 'url'].filter(key => !entry[key] && candidate[key]).map(key => [key, candidate[key]]));
      if (Object.keys(values).length) {
        items[index] = { ...entry, ...values };
        enriched++;
      }
      continue;
    }
    const index = legacyByCode.get(candidate.code);
    if (index !== undefined) {
      legacyByCode.delete(candidate.code);
      const entry = items[index];
      items[index] = { ...candidate, ...entry, date: entry.date || candidate.date, size: entry.size || candidate.size,
        url: entry.url || candidate.url, link: candidate.link, linkType: candidate.linkType, linkPending: false };
      known.set(identity, index);
      repaired++;
    } else {
      known.set(identity, items.length + additions.length);
      additions.push(candidate);
      added++;
    }
  }
  if (!added && !repaired && !enriched) return { document, added, repaired, enriched };
  return {
    document: {
      ...document, items: [...additions.reverse(), ...items], updated_at: now.toISOString(),
      nyaa: { ...document.nyaa, added: (document.nyaa?.added ?? 0) + added, checked_at: now.getTime(), ok: true, error: null },
    },
    added, repaired, enriched,
  };
}

function hasDownloadLink(item) {
  return Boolean(item.link?.trim() || item.links?.some(value => value?.trim()));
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
    if (!link || codes.get(code) !== 1 || hasDownloadLink(item)) return item;
    filled++;
    return { ...item, links: [link], linkPending: false, pending_links: [] };
  });
  return { document: filled ? { ...catalogue, items, updated_at: now.toISOString() } : catalogue, filled };
}

function addNewWorks(catalogue, releases, now) {
  const existing = new Set(catalogue.items.map(item => codeKey(item.code)).filter(Boolean));
  const byCode = new Map();
  for (const release of releases) {
    if (!linkType(release.link)) continue;
    const candidate = candidateOf(release, now);
    if (!candidate.code || existing.has(candidate.code)) continue;
    let work = byCode.get(candidate.code);
    if (!work) {
      work = { ...candidate, actors: [], comments: 0, cover: '', director: '', genres: [], likers: 0,
        link: '', links: [], lists: 0, maker: '', missing: false, pending: false, pending_links: [],
        people: 0, rawScore: null, score: null, series: '', shot: '', subtitle: '', title_zh: '', votes: 0, waiting: false };
      byCode.set(candidate.code, work);
    }
    if (!work.links.some(link => releaseIdentity(link) === releaseIdentity(candidate.link))) {
      work.links.push(candidate.link);
    }
  }
  const added = byCode.size;
  return { document: added ? { ...catalogue, items: [...byCode.values(), ...catalogue.items], updated_at: now.toISOString() } : catalogue, added };
}

function confirmCatalogue(catalogue, now) {
  let confirmed = 0;
  const items = catalogue.items.map(item => {
    if (!item.pending && !item.linkPending && !item.pending_links?.length) return item;
    confirmed++;
    return { ...item, pending: false, linkPending: false, pending_links: [] };
  });
  return { document: confirmed ? { ...catalogue, items, updated_at: now.toISOString() } : catalogue, confirmed };
}

function pruneUnlinkedWorks(catalogue, now) {
  const items = catalogue.items.filter(hasDownloadLink);
  const removed = catalogue.items.length - items.length;
  return { document: removed ? { ...catalogue, items, updated_at: now.toISOString() } : catalogue, removed };
}

function readDocument(file) {
  const document = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(document?.items)) throw new Error(`Missing items array in ${path.basename(file)}`);
  return document;
}

async function main() {
  const catalogue = readDocument(MOVIES_FILE);
  const confirm = process.argv.includes('--confirm-all');
  const prune = process.argv.includes('--prune-unlinked');
  if (confirm && prune) throw new Error('Choose only one catalogue maintenance operation');
  if (confirm || prune) {
    const now = new Date();
    const result = confirm ? confirmCatalogue(catalogue, now) : pruneUnlinkedWorks(catalogue, now);
    console.log(confirm ? `[sync] confirmed_records=${result.confirmed}` : `[sync] removed_unlinked_works=${result.removed}`);
    if (!process.argv.includes('--dry-run') && result.document !== catalogue) {
      fs.writeFileSync(MOVIES_FILE, JSON.stringify(result.document), 'utf8');
    }
    return;
  }

  const gateway = process.env.NYAA_GATEWAY_URL;
  const gatewayToken = gateway ? process.env.RSS_GATEWAY_TOKEN : undefined;
  const query = process.env.NYAA_QUERY || 'ltx';
  const bases = gateway ? [gateway] : (process.env.NYAA_BASE ?? 'https://sukebei.nyaa.si')
    .split(',').map(value => value.trim()).filter(Boolean);
  if (gateway) {
    const url = new URL(gateway);
    if (url.protocol !== 'https:' || url.href !== `${url.origin}/` || query !== 'ltx') {
      throw new Error('NYAA_GATEWAY_URL must be an HTTPS origin and NYAA_QUERY must be ltx');
    }
    if (!/^[a-f0-9]{64}$/.test(gatewayToken)) throw new Error('Missing or invalid RSS_GATEWAY_TOKEN');
  }
  const previous = readDocument(INCOMING_FILE);
  const releases = await collectRss(bases, query, gatewayToken);
  const valid = releases.filter(release => linkType(release.link));
  if (releases.length && !valid.length) throw new Error('RSS returned items but no usable download links');
  const now = new Date();
  const incoming = updateIncoming(previous, valid, now);
  const merged = fillMissingLinks(catalogue, incoming.document, now);
  const works = addNewWorks(merged.document, valid, now);
  console.log(`[sync] rss=${releases.length} usable=${valid.length} added=${incoming.added} repaired=${incoming.repaired} filled=${merged.filled} enriched=${incoming.enriched} new_works=${works.added}`);
  if (process.argv.includes('--dry-run')) return;
  if (incoming.document !== previous) fs.writeFileSync(INCOMING_FILE, JSON.stringify(incoming.document, null, 2), 'utf8');
  if (works.document !== catalogue) fs.writeFileSync(MOVIES_FILE, JSON.stringify(works.document), 'utf8');
}

if (require.main === module) {
  main().catch(error => { console.error('[sync]', error.message); process.exitCode = 1; });
}

module.exports = { parseRss, updateIncoming, fillMissingLinks, addNewWorks, confirmCatalogue, pruneUnlinkedWorks };
