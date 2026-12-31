import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { refreshCache } from './fetch-apis.ts';

const rows = ['Alpha', 'Beta', 'Gamma', 'Delta'];
const readme = (names = rows) =>
  `### Jobs\n${names.map((name) => `| [${name}](https://${name.toLowerCase()}.example) | ${name} docs | No | Yes | Unknown |`).join('\n')}`;
const emptyCommunity = { meta: {}, add: [], remove: [], update: [] };

function fixture(t: { after: (callback: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'api-cache-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cachePath = join(dir, 'cache.json');
  const communityPath = join(dir, 'community.json');
  const writeCommunity = (data: unknown) => writeFileSync(communityPath, JSON.stringify(data));
  writeCommunity(emptyCommunity);
  return {
    cachePath,
    communityPath,
    writeCommunity,
    read: () => readFileSync(cachePath, 'utf-8'),
    run: (source = readme(), status = 200) =>
      refreshCache({
        cachePath,
        communityPath,
        fetchReadme: async () => new Response(source, { status }),
      }),
  };
}

test('no-op preserves exact bytes and lastUpdated', async (t) => {
  const f = fixture(t);
  assert.equal(await f.run(), 'updated');
  const previous = JSON.parse(f.read());
  previous.meta.lastUpdated = '2020-01-01T00:00:00.000Z';
  const bytes = JSON.stringify(previous, null, 2);
  writeFileSync(f.cachePath, bytes);
  assert.equal(await f.run(), 'unchanged');
  assert.equal(f.read(), bytes);
});

test('real community update/add/remove changes catalog but stays idempotent', async (t) => {
  const f = fixture(t);
  await f.run();
  f.writeCommunity({
    ...emptyCommunity,
    remove: [{ name: 'Delta' }],
    update: [{ name: 'Alpha', fields: { name: 'Alpha API', description: 'Updated docs' } }],
    add: [
      {
        name: 'Epsilon',
        link: 'https://epsilon.example',
        description: 'Epsilon docs',
        category: 'Jobs',
        auth: 'apiKey',
        https: true,
        cors: 'no',
      },
    ],
  });
  assert.equal(await f.run(), 'updated');
  const data = JSON.parse(f.read());
  assert.equal(data.meta.totalAPIs, 4);
  assert.deepEqual(
    data.categories[0].apis.map((api: { name: string }) => api.name),
    ['Alpha API', 'Beta', 'Gamma', 'Epsilon'],
  );
  assert.equal(data.categories[0].apis[0].slug, 'jobs-alpha');
  assert.equal(data.categories[0].apis[3].auth, 'apiKey');
  const bytes = f.read();
  assert.equal(await f.run(), 'unchanged');
  assert.equal(f.read(), bytes);
});

test('upstream HTTP error, invalid markdown and severe truncation preserve previous cache', async (t) => {
  const f = fixture(t);
  await f.run();
  const bytes = f.read();
  for (const [source, status] of [
    ['Service Unavailable', 503],
    ['not a catalog', 200],
    [readme(['Alpha']), 200],
  ] as const) {
    assert.equal(await f.run(source, status), 'fallback');
    assert.equal(f.read(), bytes);
  }
});

test('malformed community merge does not publish partially applied removals', async (t) => {
  const f = fixture(t);
  await f.run();
  const bytes = f.read();
  f.writeCommunity({ ...emptyCommunity, remove: [{ name: 'Alpha' }], add: [null] });
  assert.equal(await f.run(), 'fallback');
  assert.equal(f.read(), bytes);
});

test('first refresh failure cannot create an empty cache', async (t) => {
  const f = fixture(t);
  await assert.rejects(() => f.run('invalid upstream content'));
  assert.equal(existsSync(f.cachePath), false);
});

test('valid source data can shrink by one entry without being blocked', async (t) => {
  const f = fixture(t);
  await f.run();
  assert.equal(await f.run(readme(['Alpha', 'Beta', 'Gamma'])), 'updated');
  assert.equal(JSON.parse(f.read()).meta.totalAPIs, 3);
});

test('corrections and removals apply to community-only APIs, preserving their slug', async (t) => {
  const f = fixture(t);
  const base = {
    category: 'Jobs',
    auth: '',
    https: true,
    cors: 'unknown',
    description: 'Community API',
  };
  f.writeCommunity({
    ...emptyCommunity,
    add: [
      { ...base, name: 'Community One', link: 'https://one.example' },
      { ...base, name: 'Community Two', link: 'https://two.example' },
    ],
    update: [
      {
        name: 'Community One',
        fields: { name: 'New One', cors: 'no', link: 'https://one.example/docs' },
      },
    ],
    remove: [{ name: 'Community Two' }],
  });
  assert.equal(await f.run(), 'updated');
  const apis = JSON.parse(f.read()).categories[0].apis;
  assert.equal(apis.length, 5);
  assert.deepEqual(
    apis.filter((api: { slug: string }) => api.slug.startsWith('jobs-community-')),
    [
      {
        name: 'New One',
        slug: 'jobs-community-one',
        description: 'Community API',
        auth: '',
        https: true,
        cors: 'no',
        link: 'https://one.example/docs',
      },
    ],
  );
});

test('unsafe URL or slug mutation in an update preserves last known good data', async (t) => {
  const f = fixture(t);
  await f.run();
  const bytes = f.read();
  for (const fields of [{ link: 'javascript:alert(1)' }, { slug: 'other-api' }]) {
    f.writeCommunity({ ...emptyCommunity, update: [{ name: 'Alpha', fields }] });
    assert.equal(await f.run(), 'fallback');
    assert.equal(f.read(), bytes);
  }
});

test('collision preserves former live canonical route and generates stable unique alternatives', async (t) => {
  const f = fixture(t);
  const row = (url: string, desc: string) => `| [Twin](${url}) | ${desc} | No | Yes | Unknown |`;
  const first = row('https://one.example/a', 'first');
  const second = row('https://two.example/b', 'second');
  // Simulate the legacy build: both records used jobs-twin and the last page won.
  writeFileSync(
    f.cachePath,
    JSON.stringify({
      meta: { totalAPIs: 2, totalCategories: 1, lastUpdated: '2020-01-01' },
      categories: [
        {
          name: 'Jobs',
          slug: 'jobs',
          apis: [
            { name: 'Twin', slug: 'jobs-twin', link: 'https://one.example/a' },
            { name: 'Twin', slug: 'jobs-twin', link: 'https://two.example/b' },
          ],
        },
      ],
    }),
  );
  await f.run(`### Jobs\n${first}\n${second}`);
  const paths = Object.fromEntries(
    JSON.parse(f.read()).categories[0].apis.map((api: { link: string; slug: string }) => [
      api.link,
      api.slug,
    ]),
  );
  assert.equal(paths['https://two.example/b'], 'jobs-twin');
  assert.match(paths['https://one.example/a'], /^jobs-twin-one-example-/);
  await f.run(`### Jobs\n${second}\n${first}`);
  assert.deepEqual(
    Object.fromEntries(
      JSON.parse(f.read()).categories[0].apis.map((api: { link: string; slug: string }) => [
        api.link,
        api.slug,
      ]),
    ),
    paths,
  );
});

test('exact referral duplicate collapses but distinct API URLs remain', async (t) => {
  const f = fixture(t);
  const rows = [
    'https://same.example/?utm_source=referral',
    'https://same.example/',
    'https://same.example/other',
  ].map((url) => `| [Twin](${url}) | docs | No | Yes | Unknown |`);
  await f.run(`### Jobs\n${rows.join('\n')}`);
  const data = JSON.parse(f.read());
  assert.equal(data.meta.totalAPIs, 2);
  assert.equal(new Set(data.categories[0].apis.map((api: { slug: string }) => api.slug)).size, 2);
  assert.equal(
    data.categories[0].apis.some((api: { link: string }) => api.link.includes('utm_')),
    false,
  );
});
