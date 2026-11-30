import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import sync from '../scripts/sync.js';

const run = promisify(execFile);
const { parseRss, updateIncoming, fillMissingLinks, addNewWorks, confirmCatalogue, pruneUnlinkedWorks } = sync;
const now = new Date('2026-11-24T00:00:00Z');
const hash = '0123456789ABCDEF0123456789ABCDEF01234567';
const magnet = `magnet:?xt=urn:btih:${hash.toLowerCase()}`;
const torrent = 'https://example.invalid/download/42.torrent';
const rss = (items = '') => `<?xml version="1.0"?><rss xmlns:nyaa="https://example.invalid/nyaa"><channel>${items}</channel></rss>`;
const entry = (title, link, infoHash = '') => `<item><title>${title}</title><link>${link}</link><nyaa:infoHash>${infoHash}</nyaa:infoHash></item>`;

test('RSS info hashes become magnets; a torrent URL without a valid hash is not a download link', () => {
  const ed2k = 'ed2k://|file|fixture|42|0123456789abcdef0123456789abcdef|/';
  const releases = parseRss(rss(entry('ABC-001', torrent, hash) + entry('ABC-002', torrent, 'not-a-hash')
    + entry('ABC-003', `${magnet}&amp;dn=fixture`) + entry('ABC-004', ed2k)));
  assert.deepEqual(releases.map(release => release.link), [magnet, '', `${magnet}&dn=fixture`, ed2k]);
  assert.deepEqual(parseRss(rss()), []);
  assert.throws(() => parseRss('<html>Access denied</html>'), /Expected an RSS document/);
});

test('repairs legacy entries, stages alternate hashes and ambiguous titles, and deduplicates repeated hashes', () => {
  const previous = { items: [{ code: 'ABC-001', title: 'keep', link: torrent, linkType: 'ed2k' }] };
  const releases = parseRss(rss(entry('release@ABC-001_LTX', torrent, hash) + entry('XYZ-004', torrent, '1'.repeat(40))
    + entry('XYZ-004', torrent, '1'.repeat(40)) + entry('XYZ-004', torrent, '2'.repeat(40))
    + entry('XYZ-005 / XYZ-006', torrent, '3'.repeat(40))));
  const updated = updateIncoming(previous, releases, now);
  assert.equal(updated.added, 3);
  assert.equal(updated.repaired, 1);
  assert.deepEqual(updated.document.items.map(item => [item.code, item.linkType]),
    [['', 'magnet'], ['XYZ-004', 'magnet'], ['XYZ-004', 'magnet'], ['ABC-001', 'magnet']]);
  assert.equal(updated.document.items[3].title, 'keep');
  assert.equal(previous.items[0].link, torrent);
  assert.equal(updateIncoming(updated.document, releases, now).document, updated.document);
});

test('only fills missing links for unique exact numbers and preserves catalogue metadata', () => {
  const catalogue = { actors: ['actor'], items: [
    { code: 'abc-001', title: 'keep', cover: 'keep', links: [' '] },
    { code: 'ABC-002', links: ['existing'], pending_links: ['existing'] },
    { code: 'ABC-003', link: 'existing' },
    { code: 'ABC-004', links: [] },
    { code: 'ABC-005', links: [] },
    { code: 'ABC-006', links: [] },
    { code: 'ABC_006', links: [] },
  ] };
  const incoming = { items: [
    ...['ABC-001', 'ABC-002', 'ABC-003', 'ABC-05', 'ABC-006', 'ABC-007'].map(code => ({ code, link: magnet })),
    { code: 'ABC-004', link: torrent, linkType: 'ed2k' },
  ] };
  const merged = fillMissingLinks(catalogue, incoming, now);
  assert.equal(merged.filled, 1);
  assert.deepEqual(merged.document, { ...catalogue, updated_at: now.toISOString(), items: [
    { ...catalogue.items[0], links: [magnet], linkPending: false, pending_links: [] }, ...catalogue.items.slice(1),
  ] });
  assert.equal(fillMissingLinks(merged.document, incoming, now).document, merged.document);
});

test('imports uniquely identified RSS works and links as confirmed', () => {
  const existing = { code: 'ABC-001', title: 'Keep', cover: 'Keep', links: ['existing'] };
  const catalogue = { items: [existing] };
  const metadata = '<pubDate>Mon, 30 Nov 2026 07:00:00 GMT</pubDate><guid isPermaLink="true">https://sukebei.nyaa.si/view/42</guid><nyaa:size>1.25 GiB</nyaa:size>';
  const releases = parseRss(rss(entry('New XYZ-004', torrent, hash).replace('</item>', `${metadata}</item>`)
    + entry('XYZ-004 alternate', torrent, '1'.repeat(40)) + entry('ABC-001', torrent, '2'.repeat(40))
    + entry('XYZ-005 / XYZ-006', torrent, '3'.repeat(40))));
  const result = addNewWorks(catalogue, releases, now);
  assert.equal(result.added, 1);
  const [work, old] = result.document.items;
  assert.equal(old, existing);
  assert.equal(work.code, 'XYZ-004');
  assert.equal(work.title, 'New XYZ-004');
  assert.equal(work.date, '2026-11-30');
  assert.equal(work.added_at, now.getTime());
  assert.equal(work.url, 'https://sukebei.nyaa.si/view/42');
  assert.equal(work.size, 1.25 * 1024 ** 3);
  assert.equal(work.cover, '');
  assert.equal(work.pending, false);
  assert.equal(work.linkPending, false);
  assert.equal(work.links.length, 2);
  assert.deepEqual(work.pending_links, []);
  assert.equal(addNewWorks(result.document, releases, now).document, result.document);
});

test('catalogue confirmation changes only status flags and is idempotent', () => {
  const pending = { code: 'ABC-001', title: 'Keep', actors: ['Actor'], cover: 'Keep', pending: true,
    links: [magnet], pending_links: [magnet], linkPending: true, added_at: 42 };
  const legacy = { code: 'ABC-002', link: magnet, linkPending: true };
  const unchanged = { code: 'ABC-003', waiting: true, pending: false, pending_links: [] };
  const catalogue = { items: [pending, legacy, unchanged] };
  const result = confirmCatalogue(catalogue, now);
  assert.equal(result.confirmed, 2);
  assert.deepEqual(result.document.items, [
    { ...pending, pending: false, linkPending: false, pending_links: [] },
    { ...legacy, pending: false, linkPending: false, pending_links: [] },
    unchanged,
  ]);
  assert.equal(result.document.items[2], unchanged);
  assert.equal(confirmCatalogue(result.document, now).document, result.document);
});

test('pruning removes only works without a nonblank link in either catalogue field', () => {
  const legacy = { code: 'ABC-001', link: magnet, links: [], title: 'Keep' };
  const current = { code: 'ABC-002', link: ' ', links: ['', magnet], cover: 'Keep' };
  const source = { actors: ['Actor'], items: [
    legacy, { code: 'ABC-003', link: '', links: [] }, current,
    { code: 'ABC-004', link: ' ', links: [' ', ''] }, { code: 'ABC-005' },
  ] };
  const result = pruneUnlinkedWorks(source, now);
  assert.equal(result.removed, 3);
  assert.deepEqual(result.document, { ...source, items: [legacy, current], updated_at: now.toISOString() });
  assert.equal(result.document.items[0], legacy);
  assert.equal(result.document.items[1], current);
  assert.equal(pruneUnlinkedWorks(result.document, now).document, result.document);
});

test('CLI: dry-run and invalid RSS do not write; persists candidates and merges the backlog later', async t => {
  const root = await mkdtemp(join(tmpdir(), 'nyaa-sync-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const script = join(root, 'scripts/sync.js');
  const movies = join(root, 'data/movies.json');
  const incoming = join(root, 'data/nyaa-incoming.json');
  await mkdir(join(root, 'scripts'));
  await mkdir(join(root, 'data'));
  await copyFile(new URL('../scripts/sync.js', import.meta.url), script);
  await writeFile(movies, JSON.stringify({ items: [] }));
  const originalIncoming = JSON.stringify({ items: [] });
  await writeFile(incoming, originalIncoming);

  let body = rss(entry('ABC-001', torrent, hash));
  const server = createServer((request, response) => {
    if (request.url !== '/?q=ltx&page=rss') response.writeHead(404);
    response.end(body);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const env = { ...process.env, NYAA_BASE: `http://127.0.0.1:${server.address().port}`, MAX_ITEMS: '100' };
  const execute = (...args) => run(process.execPath, [script, ...args], { env, timeout: 5000 });

  assert.match((await execute('--dry-run')).stdout, /added=1 repaired=0 filled=0/);
  assert.equal(await readFile(incoming, 'utf8'), originalIncoming);
  assert.equal(await readFile(movies, 'utf8'), JSON.stringify({ items: [] }));
  assert.match((await execute()).stdout, /added=1 repaired=0 filled=0 enriched=0 new_works=1/);
  assert.equal(JSON.parse(await readFile(incoming, 'utf8')).items[0].link, magnet);
  assert.deepEqual(JSON.parse(await readFile(movies, 'utf8')).items[0].pending_links, []);

  const before = JSON.stringify({ items: [{ code: 'ABC-001', title: 'Existing title', links: [] }] });
  await writeFile(movies, before);
  body = '<html>Access denied</html>';
  await assert.rejects(execute(), error => error.code === 1 && /valid RSS feed/.test(error.stderr));
  assert.equal(await readFile(movies, 'utf8'), before);

  body = rss();
  assert.match((await execute()).stdout, /rss=0 usable=0 added=0 repaired=0 filled=1/);
  const result = await readFile(movies, 'utf8');
  assert.deepEqual(JSON.parse(result).items, [{ code: 'ABC-001', title: 'Existing title', links: [magnet], linkPending: false, pending_links: [] }]);
  assert.match((await execute()).stdout, /filled=0/);
  assert.equal(await readFile(movies, 'utf8'), result);

  const pending = JSON.stringify({ items: [{ ...JSON.parse(result).items[0], pending: true }] });
  await writeFile(movies, pending);
  body = '<html>Access denied</html>';
  assert.match((await execute('--confirm-all', '--dry-run')).stdout, /confirmed_records=1/);
  assert.equal(await readFile(movies, 'utf8'), pending);
  assert.match((await execute('--confirm-all')).stdout, /confirmed_records=1/);
  assert.equal(JSON.parse(await readFile(movies, 'utf8')).items[0].pending, false);

  const unlinked = JSON.stringify({ items: [...JSON.parse(result).items, { code: 'ABC-002', links: [] }] });
  await writeFile(movies, unlinked);
  const staged = await readFile(incoming, 'utf8');
  await assert.rejects(execute('--confirm-all', '--prune-unlinked'), /Choose only one catalogue maintenance operation/);
  assert.match((await execute('--prune-unlinked', '--dry-run')).stdout, /removed_unlinked_works=1/);
  assert.equal(await readFile(movies, 'utf8'), unlinked);
  assert.match((await execute('--prune-unlinked')).stdout, /removed_unlinked_works=1/);
  assert.deepEqual(JSON.parse(await readFile(movies, 'utf8')).items, JSON.parse(result).items);
  assert.equal(await readFile(incoming, 'utf8'), staged);
});
