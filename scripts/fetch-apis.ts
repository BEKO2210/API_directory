import { writeFileSync, existsSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CACHE_PATH = join(__dirname, '..', 'src', 'data', 'apis-cache.json');
const COMMUNITY_PATH = join(__dirname, '..', 'src', 'data', 'community-apis.json');
const README_URL = 'https://raw.githubusercontent.com/public-apis/public-apis/master/README.md';

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');
}

interface RawAPI {
  name: string;
  slug: string;
  description: string;
  auth: string;
  https: boolean;
  cors: string;
  link: string;
}

interface RawCategory {
  name: string;
  slug: string;
  apis: RawAPI[];
}

function parseTableRow(row: string): Omit<RawAPI, 'slug'> | null {
  const match = row.match(
    /\[([^\]]+)\]\(([^)]+)\)\s*\|\s*([^|]*?)\s*\|\s*([^|]*?)\s*\|\s*(Yes|No)\s*\|\s*(Yes|No|Unknown)/i,
  );
  if (!match) return null;

  const [, name, link, description, auth, https, cors] = match;
  if (!name || !link) return null;

  return {
    name: name.trim(),
    link: link.trim(),
    description: (description ?? '').trim(),
    auth: (auth ?? '').trim().replace(/`/g, ''),
    https: https?.toLowerCase() === 'yes',
    cors: (cors ?? 'unknown').toLowerCase(),
  };
}

function parseReadme(markdown: string): {
  meta: { totalAPIs: number; totalCategories: number; lastUpdated: string };
  categories: RawCategory[];
} {
  const sections = markdown.split(/^###\s+/m);
  const categories: RawCategory[] = [];
  let totalAPIs = 0;

  for (const section of sections) {
    const lines = section.trim().split('\n');
    const categoryName = lines[0]?.trim();
    if (!categoryName) continue;
    if (categoryName.toLowerCase() === 'index' || categoryName.includes('[')) continue;

    const tableLines = lines.filter(
      (line) => line.startsWith('|') && !line.startsWith('| API') && !line.match(/^\|\s*-/),
    );

    const apis: RawAPI[] = [];
    for (const line of tableLines) {
      const parsed = parseTableRow(line);
      if (parsed) {
        apis.push({
          ...parsed,
          slug: slugify(`${categoryName}-${parsed.name}`),
        });
      }
    }

    if (apis.length > 0) {
      categories.push({
        name: categoryName,
        slug: slugify(categoryName),
        apis,
      });
      totalAPIs += apis.length;
    }
  }

  return {
    meta: {
      totalAPIs,
      totalCategories: categories.length,
      lastUpdated: new Date().toISOString(),
    },
    categories,
  };
}

function mergeCommunityData(
  data: ReturnType<typeof parseReadme>,
  communityPath: string,
): ReturnType<typeof parseReadme> {
  if (!existsSync(communityPath)) throw new Error('Community data file missing');
  const community = JSON.parse(readFileSync(communityPath, 'utf-8'));
  if (!community || !['add', 'remove', 'update'].every((key) => Array.isArray(community[key]))) {
    throw new Error('Invalid community data structure');
  }
  const validText = (value: unknown) => typeof value === 'string' && value.trim().length > 0;
  const validUrl = (value: unknown) => {
    if (typeof value !== 'string') return false;
    try {
      const url = new URL(value);
      return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password;
    } catch {
      return false;
    }
  };
  const validField = (key: string, value: unknown): boolean => {
    switch (key) {
      case 'name':
      case 'description':
        return validText(value);
      case 'link':
        return validUrl(value);
      case 'auth':
        return typeof value === 'string';
      case 'https':
        return typeof value === 'boolean';
      case 'cors':
        return ['yes', 'no', 'unknown'].includes(value as string);
      default:
        return false; // URL slugs are stable; never accept arbitrary object keys.
    }
  };
  for (const entry of community.add) {
    if (
      !entry ||
      !validText(entry.category) ||
      !['name', 'link', 'description', 'auth', 'https', 'cors'].every((key) =>
        validField(key, entry[key]),
      )
    ) {
      throw new Error('Invalid community API addition');
    }
  }
  for (const entry of community.remove) {
    if (!entry || !validText(entry.name)) throw new Error('Invalid community API removal');
  }
  for (const entry of community.update) {
    if (
      !entry ||
      !validText(entry.name) ||
      !entry.fields ||
      typeof entry.fields !== 'object' ||
      Array.isArray(entry.fields) ||
      !Object.entries(entry.fields).every(([key, value]) => validField(key, value))
    ) {
      throw new Error('Invalid community API update');
    }
  }

  // Add community-only APIs before applying corrections and removals, so those
  // rules work for both upstream and contributed APIs.
  // Process additions
  if (Array.isArray(community.add)) {
    for (const entry of community.add) {
      // Find or create category
      let cat = data.categories.find((c) => c.name.toLowerCase() === entry.category.toLowerCase());
      if (!cat) {
        cat = { name: entry.category, slug: slugify(entry.category), apis: [] };
        data.categories.push(cat);
        data.meta.totalCategories = data.categories.length;
      }

      // Check for duplicates
      const exists = cat.apis.some(
        (a) => a.name.toLowerCase() === entry.name.toLowerCase() || a.link === entry.link,
      );
      if (exists) continue;

      cat.apis.push({
        name: entry.name,
        slug: slugify(`${entry.category}-${entry.name}`),
        description: entry.description,
        auth: entry.auth,
        https: entry.https,
        cors: entry.cors,
        link: entry.link,
      });
      data.meta.totalAPIs++;
      console.log(
        `  Added community API "${entry.name}" in ${entry.category} (issue #${entry.source_issue})`,
      );
    }
  }

  // Process removals
  if (Array.isArray(community.remove)) {
    for (const removal of community.remove) {
      for (const cat of data.categories) {
        const before = cat.apis.length;
        cat.apis = cat.apis.filter((api) => api.name.toLowerCase() !== removal.name.toLowerCase());
        if (cat.apis.length < before) {
          data.meta.totalAPIs -= before - cat.apis.length;
          console.log(`  Removed "${removal.name}" (issue #${removal.source_issue})`);
        }
      }
    }
  }

  // Process updates
  if (Array.isArray(community.update)) {
    for (const update of community.update) {
      for (const cat of data.categories) {
        const api = cat.apis.find((a) => a.name.toLowerCase() === update.name.toLowerCase());
        if (api) {
          for (const [key, value] of Object.entries(update.fields)) {
            (api as unknown as Record<string, unknown>)[key] = value;
          }
          console.log(`  Updated "${update.name}" (issue #${update.source_issue})`);
          break;
        }
      }
    }
  }

  // Remove empty categories
  data.categories = data.categories.filter((c) => c.apis.length > 0);
  data.meta.totalCategories = data.categories.length;
  return data;
}

type Catalog = ReturnType<typeof parseReadme>;

// Two unrelated APIs may share a name (and therefore the initial slug). Astro
// previously wrote the last one to the shared page. Preserve that live URL and
// allocate stable provider-specific paths to the other entries.
function canonicalLink(link: string): string {
  try {
    const url = new URL(link);
    for (const key of [...url.searchParams.keys()]) {
      if (key.toLowerCase().startsWith('utm_')) url.searchParams.delete(key);
    }
    return url.href;
  } catch {
    return link;
  }
}

function ensureUniqueSlugs(catalog: Catalog, previous?: Catalog): void {
  const previousEntries = previous?.categories.flatMap((cat) => cat.apis) ?? [];
  const basePaths = new Set(catalog.categories.flatMap((cat) => cat.apis.map((api) => api.slug)));
  const used = new Set<string>();
  for (const category of catalog.categories) {
    // Collapse only same-name, same-URL (ignoring referral parameters) rows
    // whose actual metadata is otherwise identical. Prefer the cleanest link.
    const unique = new Map<string, RawAPI>();
    for (const api of category.apis) {
      const key = JSON.stringify([
        api.name.toLowerCase(),
        canonicalLink(api.link),
        api.description,
        api.auth,
        api.https,
        api.cors,
      ]);
      const old = unique.get(key);
      if (!old || (api.link === canonicalLink(api.link) && old.link !== canonicalLink(old.link)))
        unique.set(key, api);
    }
    category.apis = [...unique.values()];
    const groups = new Map<string, RawAPI[]>();
    for (const api of category.apis) {
      const group = groups.get(api.slug) ?? [];
      group.push(api);
      groups.set(api.slug, group);
    }
    for (const [base, group] of groups) {
      const oldCanonical = previousEntries.filter((api) => api.slug === base).at(-1);
      const preferred = group.find(
        (api) => oldCanonical && canonicalLink(api.link) === canonicalLink(oldCanonical.link),
      );
      const winner = preferred ?? group.at(-1)!;
      for (const api of group) {
        if (api === winner && !used.has(base)) {
          // When the former canonical API was removed, keep an already published
          // alternative's path rather than silently redirecting its identity.
          const oldAlternative = previousEntries.find(
            (old) =>
              canonicalLink(old.link) === canonicalLink(api.link) &&
              old.slug.startsWith(`${base}-`) &&
              !basePaths.has(old.slug) &&
              !used.has(old.slug),
          );
          api.slug =
            !preferred && group.length === 1 && oldAlternative ? oldAlternative.slug : base;
        } else {
          const oldAlternative = previousEntries.find(
            (old) =>
              canonicalLink(old.link) === canonicalLink(api.link) &&
              old.slug.startsWith(`${base}-`) &&
              !basePaths.has(old.slug) &&
              !used.has(old.slug),
          );
          if (oldAlternative) api.slug = oldAlternative.slug;
          else {
            let host = 'provider';
            try {
              host = slugify(new URL(api.link).hostname.replace(/^www\./, '')) || host;
            } catch {
              /* malformed upstream URL */
            }
            const prefix = `${base}-${host}`;
            const hash = createHash('sha256').update(api.link).digest('hex').slice(0, 10);
            let candidate = `${prefix}-${hash}`;
            let suffix = 2;
            while (basePaths.has(candidate) || used.has(candidate))
              candidate = `${prefix}-${hash}-${suffix++}`;
            api.slug = candidate;
          }
        }
        used.add(api.slug);
      }
    }
  }
  catalog.meta.totalAPIs = catalog.categories.reduce(
    (total, category) => total + category.apis.length,
    0,
  );
}

// The timestamp describes content changes, not successful checks. Comparing the
// generated content also avoids an unnecessary commit and Pages deployment.
function comparableCatalog(data: Catalog) {
  const { lastUpdated: _lastUpdated, ...meta } = data.meta;
  return { meta, categories: data.categories };
}

function readPrevious(cachePath: string): Catalog | undefined {
  if (!existsSync(cachePath)) return undefined;
  const data = JSON.parse(readFileSync(cachePath, 'utf-8')) as Catalog;
  if (!Array.isArray(data.categories) || !data.meta || typeof data.meta.totalAPIs !== 'number') {
    throw new Error('Existing cache has an invalid structure');
  }
  return data;
}

function writeCacheAtomically(cachePath: string, data: Catalog) {
  const temporary = `${cachePath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(data, null, 2), { encoding: 'utf-8', flag: 'wx' });
    renameSync(temporary, cachePath);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export async function refreshCache({
  cachePath = CACHE_PATH,
  communityPath = COMMUNITY_PATH,
  fetchReadme = fetch,
}: {
  cachePath?: string;
  communityPath?: string;
  fetchReadme?: typeof fetch;
} = {}): Promise<'updated' | 'unchanged' | 'fallback'> {
  console.log('Fetching API data from public-apis repository...');
  const previous = readPrevious(cachePath);
  try {
    const response = await fetchReadme(README_URL);
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    const markdown = await response.text();
    const data = parseReadme(markdown);
    if (data.meta.totalAPIs === 0)
      throw new Error('Upstream README contained no parseable API rows');
    const merged = mergeCommunityData(data, communityPath);
    ensureUniqueSlugs(merged, previous);
    if (merged.meta.totalAPIs === 0) throw new Error('Merged catalog is empty');
    // A broken/truncated upstream table must not silently erase the directory.
    // Large intentional removals require a maintainer to review the input.
    if (previous && merged.meta.totalAPIs < previous.meta.totalAPIs * 0.75) {
      throw new Error('Catalog shrank by more than 25%; review upstream data before publishing');
    }
    console.log(
      `After community merge: ${merged.meta.totalAPIs} APIs across ${merged.meta.totalCategories} categories`,
    );
    if (
      previous &&
      JSON.stringify(comparableCatalog(previous)) === JSON.stringify(comparableCatalog(merged))
    ) {
      console.log('Catalog content unchanged; preserving cache and lastUpdated.');
      return 'unchanged';
    }
    writeCacheAtomically(cachePath, merged);
    console.log(`Cache written to ${cachePath}`);
    return 'updated';
  } catch (error) {
    console.warn('Failed to refresh API data:', error instanceof Error ? error.message : error);
    // Preserve the last known-good catalog on transient failures, rather than
    // publishing an empty or partially merged catalog.
    if (!previous) throw error;
    console.warn('Using existing cache file; no catalog data was changed.');
    return 'fallback';
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  refreshCache().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
