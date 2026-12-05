const { isPermanentWorkoutVideoUrl } = require('./videoStorage');

/**
 * Server-side import cache (table `import_cache`, see supabase-import-cache-migration.sql).
 *
 * One row per social post (stable source key). A re-import of the same post by
 * any user copies the finished workout from here instead of paying for Apify,
 * OpenAI, Gemini, ffmpeg and storage again. The copy points at the same stored
 * video/clip/thumbnail files (public bucket, never deleted per workout).
 *
 * Every function is best-effort: a missing table or a Supabase error is logged
 * and treated as a cache miss, so imports never fail because of the cache.
 */

const PLACEHOLDER_NAMES = new Set(['processing...check back later', 'exercise', 'exercises', 'unknown']);

/** Per-user fields that must never be shared with other users. */
const PRIVATE_EXERCISE_FIELDS = new Set([
  'attachments',
  'completed',
  'completedSets',
  'weight',
  'weights',
  'lbs',
  'kg',
  'actualReps',
  'userNotes',
  'personalNotes',
]);

function isMissingTableError(error) {
  const message = String(error?.message || '');
  return error?.code === '42P01' || error?.code === 'PGRST205' || /import_cache/.test(message) && /does not exist|schema cache/i.test(message);
}

let warnedMissingTable = false;
function warn(prefix, error) {
  if (isMissingTableError(error)) {
    if (!warnedMissingTable) {
      warnedMissingTable = true;
      console.warn('♻️ import_cache table not found — run supabase-import-cache-migration.sql to enable reuse');
    }
    return;
  }
  console.warn(`♻️ ${prefix}:`, error?.message || error);
}

function sanitizeExercises(exercises) {
  if (!Array.isArray(exercises)) return [];
  return exercises
    .filter((exercise) => exercise && typeof exercise === 'object')
    .map((exercise) => {
      const clean = {};
      for (const [key, value] of Object.entries(exercise)) {
        if (!PRIVATE_EXERCISE_FIELDS.has(key)) clean[key] = value;
      }
      return clean;
    });
}

/** True when the exercise list is a real, finished import (not a placeholder). */
function isReusableExerciseList(exercises) {
  if (!Array.isArray(exercises) || exercises.length === 0) return false;
  return exercises.some((exercise) => {
    const name = String(exercise?.name || '').trim().toLowerCase();
    return name.length >= 2 && !PLACEHOLDER_NAMES.has(name);
  });
}

/**
 * 2 = has video mode (permanently stored video + at least one exercise marker),
 * 1 = usable exercises but no video mode (imports from before video mode, or posts without a video),
 * 0 = not reusable.
 */
function quality(row) {
  if (!row || !isReusableExerciseList(row.exercises)) return 0;
  const stored = Array.isArray(row.stored_video_urls) ? row.stored_video_urls : [];
  const hasStoredVideo = stored.some((url) => isPermanentWorkoutVideoUrl(url)) || isPermanentWorkoutVideoUrl(row.video_url);
  const hasMarkers = row.exercises.some(
    (exercise) => exercise && exercise.videoStartMs != null && exercise.videoStartMs >= 0 && exercise.videoMarkerAttached !== false,
  );
  return hasStoredVideo && hasMarkers ? 2 : 1;
}

/**
 * Reuse only what is as good as a fresh import today: workouts with video mode,
 * or ones the current pipeline already processed (video_analyzed) that simply
 * have no video to analyse. Old pre-video-mode copies are skipped, re-imported
 * once, and replaced in the cache by the better result.
 */
function isServeable(row) {
  const q = quality(row);
  return q === 2 || (q === 1 && row.video_analyzed === true);
}

async function getCachedImport(supabase, sourceKey) {
  if (!sourceKey) return null;
  try {
    const { data, error } = await supabase
      .from('import_cache')
      .select('*')
      .eq('source_key', sourceKey)
      .maybeSingle();
    if (error) {
      warn('cache lookup failed', error);
      return null;
    }
    if (!data) return null;
    if (!isServeable(data)) {
      console.log(`♻️ Cached ${sourceKey} has no video mode yet — importing fresh to upgrade it`);
      return null;
    }
    return data;
  } catch (error) {
    warn('cache lookup failed', error);
    return null;
  }
}

/**
 * Store a finished import. An existing row is replaced only by a better one:
 * video mode beats no video mode, and a current-pipeline result beats an old one.
 * `analyzed` = produced by today's pipeline (true for every live import).
 */
async function saveImportCache(supabase, sourceKey, workout, { analyzed = false } = {}) {
  if (!sourceKey || !workout) return false;
  const exercises = sanitizeExercises(workout.exercises);
  const candidate = { ...workout, exercises };
  const newQuality = quality(candidate);
  if (newQuality === 0) return false;

  const row = {
    source_key: sourceKey,
    canonical_url: workout.url || null,
    source: workout.source || null,
    name: String(workout.name || 'Imported Workout'),
    exercises,
    notes: workout.notes || null,
    duration: workout.duration || null,
    difficulty: workout.difficulty || null,
    display_url: workout.display_url || null,
    video_url: workout.video_url || null,
    stored_video_urls: Array.isArray(workout.stored_video_urls) ? workout.stored_video_urls : [],
    hashtags: Array.isArray(workout.hashtags) ? workout.hashtags : null,
    type: workout.type || null,
    child_posts: workout.child_posts || null,
    source_workout_id: workout.id || null,
    video_analyzed: analyzed || newQuality === 2,
    updated_at: new Date().toISOString(),
  };

  try {
    const { data: existing, error: readError } = await supabase
      .from('import_cache')
      .select('source_key, exercises, video_url, stored_video_urls, video_analyzed')
      .eq('source_key', sourceKey)
      .maybeSingle();
    if (readError) {
      warn('cache save failed', readError);
      return false;
    }
    if (existing) {
      const oldQuality = quality(existing);
      const better = newQuality > oldQuality || (newQuality === oldQuality && row.video_analyzed && existing.video_analyzed !== true);
      if (!better) return false;
    }

    const write = (payload) => (existing
      ? supabase.from('import_cache').update(payload).eq('source_key', sourceKey)
      : supabase.from('import_cache').insert(payload));
    let { error } = await write(row);
    if (error && /video_analyzed|updated_at/.test(String(error.message))) {
      // Migration not run yet: save without the newer columns.
      const { video_analyzed, updated_at, ...legacy } = row;
      ({ error } = await write(legacy));
    }
    if (error) {
      if (error.code !== '23505') warn('cache save failed', error);
      return false;
    }
    console.log(`♻️ Cached ${sourceKey} from workout ${workout.id || '?'} (${newQuality === 2 ? 'video mode' : 'no video'}${existing ? ', upgraded' : ''})`);
    return true;
  } catch (error) {
    warn('cache save failed', error);
    return false;
  }
}

/** Read the finished workout row back and cache it (used after both import paths). */
async function cacheWorkoutById(supabase, sourceKey, workoutId, options = {}) {
  if (!sourceKey || !workoutId) return false;
  try {
    const { data, error } = await supabase
      .from('workouts')
      .select('id, name, source, url, display_url, hashtags, type, exercises, notes, duration, difficulty, video_url, stored_video_urls, child_posts, status')
      .eq('id', workoutId)
      .maybeSingle();
    if (error || !data) {
      if (error) warn('cache read-back failed', error);
      return false;
    }
    if (data.status && data.status !== 'completed') return false;
    return saveImportCache(supabase, sourceKey, data, options);
  } catch (error) {
    warn('cache read-back failed', error);
    return false;
  }
}

/** Workout column updates that turn an import placeholder into the cached workout. */
function workoutUpdatesFromCache(cached, { url } = {}) {
  return {
    name: cached.name,
    source: cached.source,
    url: cached.canonical_url || url || null,
    display_url: cached.display_url,
    hashtags: cached.hashtags || [],
    type: cached.type,
    exercises: cached.exercises,
    notes: cached.notes,
    duration: cached.duration,
    difficulty: cached.difficulty,
    video_url: cached.video_url,
    stored_video_urls: Array.isArray(cached.stored_video_urls) ? cached.stored_video_urls : [],
    child_posts: cached.child_posts || [],
    match_found: true,
    status: 'completed',
    processing_error: null,
  };
}

async function recordCacheHit(supabase, sourceKey) {
  try {
    const { error } = await supabase.rpc('bump_import_cache_hit', { p_source_key: sourceKey });
    if (error) warn('hit counter failed', error);
  } catch (error) {
    warn('hit counter failed', error);
  }
}

/**
 * Permanent per-user import history (table import_history): kept even when the
 * workout is deleted, so "you imported this before" still works afterwards.
 */
async function recordImportHistory(supabase, userId, sourceKey) {
  if (!userId || !sourceKey) return;
  try {
    // Only kept for the accounts on the duplicate-check list.
    const { isCheckedUser } = require('./duplicateImportCheck');
    if (!(await isCheckedUser(supabase, userId))) return;
    const now = new Date().toISOString();
    const { error } = await supabase
      .from('import_history')
      .upsert({ user_id: userId, source_key: sourceKey, last_imported_at: now }, { onConflict: 'user_id,source_key' });
    if (error) warn('import history save failed', error);
  } catch (error) {
    warn('import history save failed', error);
  }
}

/** Remember which post a workout came from (ignored if the column doesn't exist yet). */
async function tagWorkoutSourceKey(supabase, workoutId, sourceKey) {
  if (!workoutId || !sourceKey) return;
  try {
    const { error } = await supabase
      .from('workouts')
      .update({ source_key: sourceKey })
      .eq('id', workoutId);
    if (error && !/source_key/.test(String(error.message))) warn('source_key tag failed', error);
  } catch (error) {
    warn('source_key tag failed', error);
  }
}

module.exports = {
  getCachedImport,
  quality,
  isServeable,
  saveImportCache,
  cacheWorkoutById,
  workoutUpdatesFromCache,
  recordCacheHit,
  tagWorkoutSourceKey,
  recordImportHistory,
  sanitizeExercises,
  isReusableExerciseList,
};
