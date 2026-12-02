#!/usr/bin/env node
/**
 * Fill `import_cache` from workouts that were already imported, so videos users
 * imported before this feature are free to re-import immediately.
 *
 *   node scripts/backfillImportCache.js             # dry run: shows what it would do
 *   node scripts/backfillImportCache.js --apply     # writes import_cache + workouts.source_key
 *   node scripts/backfillImportCache.js --apply --resolve
 *        # also follows short/share links stored in workouts.url (slower, ~1 request each)
 *
 * Needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (same as the server; reads .env).
 *
 * Safety: only workouts the user never edited (user_modifications IS NULL) are
 * read and cached, private exercise fields (attachments, weights…) are stripped, and an
 * existing cache row is never overwritten.
 */
require('dotenv').config();
const { createClient } = require('@supabase/supabase-js');
const { parseSourceKey, resolveSourceKey } = require('../utils/sourceKey');
const { saveImportCache, isReusableExerciseList } = require('../utils/importCache');
const { isPermanentWorkoutVideoUrl } = require('../utils/videoStorage');

const APPLY = process.argv.includes('--apply');
const RESOLVE = process.argv.includes('--resolve');
const LIGHT_PAGE = 200; // small pages + primary-key paging = no statement timeouts
const FULL_BATCH = 20;

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

const FULL_COLUMNS =
  'id, url, source, name, exercises, notes, duration, difficulty, display_url, video_url, stored_video_urls, hashtags, type, child_posts, status, imported_at';

function hasStoredVideo(row) {
  const stored = Array.isArray(row.stored_video_urls) ? row.stored_video_urls : [];
  return stored.some((url) => url && isPermanentWorkoutVideoUrl(url)) ||
    (row.video_url && isPermanentWorkoutVideoUrl(row.video_url));
}

async function withRetry(label, fn) {
  for (let attempt = 1; ; attempt += 1) {
    const { data, error } = await fn();
    if (!error) return data || [];
    if (attempt >= 4) throw new Error(`${label}: ${error.message}`);
    console.warn(`  ${label} failed (${error.message}), retrying…`);
    await new Promise((r) => setTimeout(r, 1500 * attempt));
  }
}

/** Light pass: only small columns, unedited completed imports, paged by primary key. */
async function fetchCandidates() {
  const rows = [];
  let lastId = null;
  for (;;) {
    const page = await withRetry('list workouts', () => {
      let query = supabase
        .from('workouts')
        .select('id, url, video_url, stored_video_urls, imported_at')
        .not('url', 'is', null)
        .is('user_modifications', null)
        .or('status.eq.completed,status.is.null')
        .order('id', { ascending: true })
        .limit(LIGHT_PAGE);
      if (lastId !== null) query = query.gt('id', lastId);
      return query;
    });
    rows.push(...page);
    process.stdout.write(`\r  scanned ${rows.length} workouts…`);
    if (page.length < LIGHT_PAGE) break;
    lastId = page[page.length - 1].id;
  }
  process.stdout.write('\n');
  return rows;
}

const PARALLEL = 4;

async function fetchFull(ids, label) {
  const out = new Map();
  const chunks = [];
  for (let i = 0; i < ids.length; i += FULL_BATCH) chunks.push(ids.slice(i, i + FULL_BATCH));
  let done = 0;
  let cursor = 0;
  async function worker() {
    while (cursor < chunks.length) {
      const chunk = chunks[cursor++];
      const data = await withRetry('load workouts', () =>
        supabase.from('workouts').select(FULL_COLUMNS).in('id', chunk));
      for (const row of data) out.set(row.id, row);
      done += chunk.length;
      process.stdout.write(`\r  ${label}: loaded ${done}/${ids.length}…`);
    }
  }
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  process.stdout.write('\n');
  return out;
}

(async () => {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    console.error('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY first.');
    process.exit(1);
  }
  const rows = await fetchCandidates();
  console.log(`Found ${rows.length} unedited completed imports with a source URL${APPLY ? '' : ' (dry run)'}`);

  const byKey = new Map();
  const keyOf = new Map();
  let unresolved = 0;
  // Short/share links: resolve each distinct link once, 4 at a time.
  const resolved = new Map();
  if (RESOLVE) {
    const shortLinks = [...new Set(rows.map((row) => row.url).filter((url) => !parseSourceKey(url)))];
    console.log(`Resolving ${shortLinks.length} short/share links…`);
    let cursor = 0;
    let done = 0;
    async function resolveWorker() {
      while (cursor < shortLinks.length) {
        const url = shortLinks[cursor++];
        resolved.set(url, await resolveSourceKey(url));
        done += 1;
        if (done % 50 === 0 || done === shortLinks.length) {
          process.stdout.write(`\r  resolved ${done}/${shortLinks.length}…`);
        }
        await new Promise((r) => setTimeout(r, 150)); // be gentle with TikTok/Meta
      }
    }
    await Promise.all(Array.from({ length: PARALLEL }, resolveWorker));
    process.stdout.write('\n');
  }
  for (const row of rows) {
    const key = parseSourceKey(row.url) || resolved.get(row.url) || null;
    if (!key) { unresolved += 1; continue; }
    keyOf.set(row.id, key);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(row);
  }

  // Preference per post: has a permanently stored video, then oldest import.
  const ranked = new Map();
  for (const [key, group] of byKey) {
    ranked.set(key, [...group].sort((a, b) =>
      (hasStoredVideo(b) - hasStoredVideo(a)) ||
      String(a.imported_at || '').localeCompare(String(b.imported_at || ''))));
  }

  let cached = 0;
  let noUsableCopy = 0;
  let pending = [...ranked.entries()].map(([key, list]) => ({ key, list, index: 0 }));
  console.log(`Unique posts: ${ranked.size} — loading their exercise lists…`);
  let pass = 0;
  let examples = 0;
  while (pending.length) {
    pass += 1;
    const full = await fetchFull(pending.map((p) => p.list[p.index].id), pass === 1 ? 'workouts' : `fallback pass ${pass}`);
    const next = [];
    for (const item of pending) {
      const row = full.get(item.list[item.index].id);
      if (row && isReusableExerciseList(row.exercises)) {
        if (APPLY) {
          if (await saveImportCache(supabase, item.key, row)) cached += 1;
          if (cached > 0 && cached % 250 === 0) process.stdout.write(`\r  cached ${cached}…`);
        } else {
          cached += 1;
          if (examples++ < 20) console.log(`  would cache ${item.key} ← workout ${row.id} (${item.list.length} import${item.list.length > 1 ? 's' : ''})`);
        }
      } else if (item.index + 1 < item.list.length) {
        next.push({ ...item, index: item.index + 1 });
      } else {
        noUsableCopy += 1;
      }
    }
    pending = next;
  }

  let tagged = 0;
  if (APPLY) {
    // One update per post (all its workouts at once), a few in parallel.
    const groups = [];
    for (const [key, group] of byKey) {
      const ids = group.map((row) => row.id);
      for (let i = 0; i < ids.length; i += 100) groups.push({ key, ids: ids.slice(i, i + 100) });
    }
    let cursor = 0;
    async function tagWorker() {
      while (cursor < groups.length) {
        const { key, ids } = groups[cursor++];
        const { error } = await supabase.from('workouts').update({ source_key: key }).in('id', ids).is('source_key', null);
        if (!error) tagged += ids.length;
        if (cursor % 200 === 0) process.stdout.write(`\r  tagging workouts ${tagged}…`);
      }
    }
    await Promise.all(Array.from({ length: PARALLEL }, tagWorker));
    process.stdout.write('\n');
  }

  const duplicates = [...byKey.values()].filter((g) => g.length > 1).reduce((n, g) => n + g.length - 1, 0);
  console.log(`\nUnique posts: ${byKey.size} · repeat imports of the same post (paid twice): ${duplicates}`);
  console.log(`${APPLY ? 'Cached' : 'Would cache'}: ${cached} · posts with no usable exercise list: ${noUsableCopy}`);
  console.log(`Links without a readable post id: ${unresolved}${RESOLVE ? '' : ' (add --resolve to follow short links)'}`);
  if (APPLY) console.log(`Tagged workouts.source_key: ${tagged}`);
})().catch((error) => {
  console.error('Backfill failed:', error.message);
  process.exit(1);
});
