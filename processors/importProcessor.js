const apifyCaption = require('../utils/apifyCaption');
const workoutOpenAi = require('../utils/workoutOpenAi');
const { stitchAndStoreWorkoutVideo } = require('../utils/stitchAndStoreWorkoutVideo');
const {
  isPermanentWorkoutImageUrl,
  persistRemoteWorkoutImage,
} = require('../utils/workoutImageStorage');
const { sendWorkoutProcessingNotification } = require('../utils/pushNotifications');
const { assertImportVideoDurationSec } = require('../utils/importVideoLimit');
const { isGeminiVideoEnabled } = require('../utils/geminiVideo');
const { parseSourceKey, resolveSourceKey } = require('../utils/sourceKey');
const importCache = require('../utils/importCache');
const fitnessPosts = require('../utils/fitnessPosts');

const FREE_IMPORT_LIMIT = 3;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

function resolveWeeklyImportWindow(weekStartedAt, nowMs = Date.now()) {
  let startMs = weekStartedAt ? Date.parse(weekStartedAt) : Number.NaN;
  if (!Number.isFinite(startMs)) {
    startMs = nowMs;
  }
  const originalStart = startMs;
  while (nowMs >= startMs + WEEK_MS) {
    startMs += WEEK_MS;
  }
  return {
    weekStartedAt: new Date(startMs).toISOString(),
    rolled: startMs !== originalStart || !weekStartedAt,
  };
}

function isLikelyExerciseName(value) {
  const name = String(value || '').trim();
  if (name.length < 2) return false;
  const lower = name.toLowerCase();
  return ![
    'exercise',
    'exercises',
    'unknown',
    'n/a',
    'not found',
    'processing...check back later',
  ].includes(lower);
}

function hasValidExercises(exercises) {
  return Array.isArray(exercises) && exercises.some(
    (exercise) =>
      isLikelyExerciseName(exercise?.name) &&
      String(exercise?.reps ?? '').trim().length > 0,
  );
}

function collectVideoUrls(extracted) {
  const childUrls = Array.isArray(extracted?.childPosts)
    ? extracted.childPosts.map((child) => child?.videoUrl)
    : [];
  return [...new Set([extracted?.videoUrl, ...childUrls].filter(Boolean))];
}

function normalizeExercises(exercises) {
  if (!Array.isArray(exercises)) return [];
  return exercises.map((exercise) => ({
    name: String(exercise?.name || '').trim(),
    reps: String(exercise?.reps ?? '').trim(),
    ...(exercise?.sets != null && String(exercise.sets).trim()
      ? { sets: String(exercise.sets).trim() }
      : {}),
    ...(exercise?.notes ? { notes: String(exercise.notes) } : {}),
  }));
}

function permanentImportError(message) {
  const error = new Error(message);
  error.nonRetryable = true;
  return error;
}

async function assertOwnedPlaceholder(supabase, workoutId, userId) {
  const { data, error } = await supabase
    .from('workouts')
    .select('id')
    .eq('id', workoutId)
    .eq('local_user_id', userId)
    .maybeSingle();

  if (error) {
    throw new Error(`Could not verify import placeholder: ${error.message}`);
  }
  if (!data) {
    throw new Error('Import placeholder was not found for this user');
  }
}

async function updateWorkout(supabase, workoutId, userId, updates) {
  const { error } = await supabase
    .from('workouts')
    .update(updates)
    .eq('id', workoutId)
    .eq('local_user_id', userId);

  if (error) {
    throw new Error(`Could not update imported workout: ${error.message}`);
  }
}

async function consumeImportQuota(job, supabase, userId) {
  if (!job.data?.consumeQuota || job.data?.quotaConsumed) {
    return;
  }

  const { data: user, error: readError } = await supabase
    .from('users')
    .select('imports_used, sub_type, imports_week_started_at, created_at')
    .eq('id', userId)
    .single();
  if (readError) {
    throw new Error(`Could not check import quota: ${readError.message}`);
  }

  const isPaid = ['Annual', 'Annual_Offer', 'Monthly', 'Lifetime'].includes(user?.sub_type);
  if (isPaid) {
    await job.update({ ...job.data, quotaConsumed: true });
    return;
  }

  const window = resolveWeeklyImportWindow(user?.imports_week_started_at || user?.created_at);
  const used = window.rolled ? 0 : Number(user?.imports_used || 0);
  if (used >= FREE_IMPORT_LIMIT) {
    throw permanentImportError('Import limit reached');
  }

  // Optimistic condition prevents simultaneous background jobs from consuming
  // the same remaining slot.
  let query = supabase
    .from('users')
    .update({
      imports_used: used + 1,
      imports_limit: FREE_IMPORT_LIMIT,
      imports_week_started_at: window.weekStartedAt,
    })
    .eq('id', userId);
  if (!window.rolled) {
    query = user?.imports_used == null
      ? query.is('imports_used', null)
      : query.eq('imports_used', user.imports_used);
  }

  const { data: updated, error: updateError } = await query.select('id').maybeSingle();
  if (updateError) {
    throw new Error(`Could not consume import quota: ${updateError.message}`);
  }
  if (!updated) {
    throw new Error('Import quota changed while this job was starting');
  }

  await job.update({ ...job.data, quotaConsumed: true });
}

async function notify(supabase, userId, workoutName, success, workoutId) {
  try {
    await sendWorkoutProcessingNotification(
      supabase,
      userId,
      workoutName || 'Workout',
      success,
      workoutId,
    );
  } catch (error) {
    console.warn('⚠️ Unified import notification failed:', error.message);
  }
}

/** Stable post id for this import (resolved once, then kept on the job for retries). */
async function resolveImportSourceKey(job, url) {
  if (job.data?.sourceKey) return job.data.sourceKey;
  let sourceKey = null;
  try {
    sourceKey = await resolveSourceKey(url);
  } catch (error) {
    console.warn('🔑 Source key resolution failed:', error.message);
  }
  if (sourceKey && typeof job.update === 'function') {
    try {
      await job.update({ ...job.data, sourceKey });
    } catch {
      // Job data is only a convenience for retries.
    }
  }
  return sourceKey;
}

/** Copy a cached import into this user's placeholder. Returns true when it did. */
async function completeFromCache(job, supabase, { workoutId, userId, url, sourceKey }) {
  const cached = await importCache.getCachedImport(supabase, sourceKey);
  if (!cached) return false;

  console.log(`♻️ Import ${job.id}: reusing cached ${sourceKey} for workout ${workoutId}`);
  await consumeImportQuota(job, supabase, userId);
  job.progress(60);
  await updateWorkout(
    supabase,
    workoutId,
    userId,
    importCache.workoutUpdatesFromCache(cached, { url }),
  );
  await importCache.tagWorkoutSourceKey(supabase, workoutId, sourceKey);
  await importCache.recordImportHistory(supabase, userId, sourceKey);
  await importCache.recordCacheHit(supabase, sourceKey);
  job.progress(100);
  await notify(supabase, userId, cached.name, true, workoutId);
  return cached.name || 'Imported Workout';
}

async function enqueueFollowUpVideoJob(videoQueue, {
  workoutId,
  userId,
  url,
  extracted,
  videoUrls,
  quotaConsumed,
  captionWorkout,
  sourceKey,
}) {
  const jobId = `video-${workoutId}`;
  let existing = await videoQueue.getJob(jobId);
  if (existing) {
    const state = await existing.getState();
    if (state === 'failed' || state === 'completed') {
      await existing.remove();
      existing = null;
    }
  }
  if (existing) {
    return existing;
  }

  return videoQueue.add(
    'video',
    {
      jobType: 'video',
      workoutId,
      userId,
      url: extracted.url || url,
      source: extracted.source,
      videoUrl: extracted.videoUrl || videoUrls[0],
      videoUrls,
      caption: extracted.text,
      captionWorkout: captionWorkout || null,
      displayUrl: extracted.displayUrl,
      openAIKey: process.env.OPENAI_API_KEY,
      quotaConsumed: quotaConsumed === true,
      sourceKey: sourceKey || null,
    },
    { jobId },
  );
}

module.exports = async function processImportJob(job, supabase, videoQueue) {
  const { workoutId, userId, url } = job.data || {};
  let workoutName = 'Workout';

  try {
    await assertOwnedPlaceholder(supabase, workoutId, userId);
    job.progress(5);

    // Same post imported before (by anyone)? Reuse it: no Apify/AI/video cost.
    let sourceKey = await resolveImportSourceKey(job, url);
    const cachedName = sourceKey && await completeFromCache(job, supabase, { workoutId, userId, url, sourceKey });
    if (cachedName) {
      return {
        success: true,
        workoutId,
        workoutName: cachedName,
        path: 'cache',
        sourceKey,
      };
    }

    // Same post judged before as not-a-workout: answer from the verdict, free.
    if (sourceKey) {
      const verdict = await fitnessPosts.getVerdict(supabase, sourceKey);
      if (verdict?.verdict === 'unrelated') {
        await fitnessPosts.markFailed(supabase, workoutId, fitnessPosts.UNRELATED_MESSAGE);
        await fitnessPosts.notifyUnrelated(supabase, userId, workoutId);
        throw fitnessPosts.alreadyHandled(fitnessPosts.UNRELATED_MESSAGE);
      }
      if (verdict?.verdict === 'fitness') {
        const saved = await fitnessPosts.markFitnessPending(supabase, workoutId, {
          title: verdict.title,
          label: verdict.label,
          summary: verdict.summary,
          caption: verdict.caption,
          displayUrl: verdict.display_url,
          videoUrl: verdict.video_url,
          storedVideoUrls: verdict.stored_video_urls,
        });
        if (saved) {
          await fitnessPosts.notifyFitnessPost(supabase, userId, workoutId, verdict.label);
          throw fitnessPosts.alreadyHandled(fitnessPosts.NOT_WORKOUT_MESSAGE);
        }
      }
    }

    console.log(`🌐 Unified import ${job.id}: extracting ${url}`);
    const extracted = await apifyCaption.extractCaption(url);
    if (!sourceKey) {
      // Apify returns the canonical post URL even when the share link didn't resolve.
      sourceKey = parseSourceKey(extracted.url) || null;
      const cachedNameAfterApify = sourceKey && await completeFromCache(job, supabase, { workoutId, userId, url, sourceKey });
      if (cachedNameAfterApify) {
        return {
          success: true,
          workoutId,
          workoutName: cachedNameAfterApify,
          path: 'cache',
          sourceKey,
        };
      }
    }
    assertImportVideoDurationSec(extracted.videoDurationSec);
    job.progress(35);

    const validation = await workoutOpenAi.validateWorkoutContent(
      extracted.text,
      extracted.hashtags,
    );
    if (!validation.isWorkout) {
      throw permanentImportError(validation.reason || 'This content is not workout related');
    }

    await consumeImportQuota(job, supabase, userId);
    const parsed = await workoutOpenAi.parseWorkoutWithAI(extracted.text);
    const exercises = normalizeExercises(parsed.exercises);
    workoutName = parsed.name || 'Imported Workout';
    const videoUrls = collectVideoUrls(extracted);
    const permanentDisplayUrl =
      (await persistRemoteWorkoutImage(supabase, extracted.displayUrl, {
        userId,
        workoutId,
        name: 'cover',
        source: extracted.source,
      })) || extracted.displayUrl || null;
    job.progress(60);

    const captionHasExercises = hasValidExercises(exercises);
    // Captions often name the workout but not the moves; when Gemini can watch
    // the video it is the source of truth and the caption list is only a fallback.
    const analyzeVideo = videoUrls.length > 0 && isGeminiVideoEnabled();

    if (!captionHasExercises || analyzeVideo) {
      if (!videoUrls.length) {
        throw permanentImportError(
          'No exercise list was found in the caption and no downloadable video was available',
        );
      }

      await updateWorkout(supabase, workoutId, userId, {
        name: workoutName,
        source: extracted.source,
        url: extracted.url || url,
        display_url: permanentDisplayUrl,
        hashtags: extracted.hashtags || [],
        type: extracted.type || null,
        video_url: extracted.videoUrl || videoUrls[0],
        child_posts: extracted.childPosts || [],
        notes: parsed.notes || null,
        duration: parsed.duration || null,
        difficulty: parsed.difficulty || null,
        status: 'processing',
        processing_error: null,
      });

      if (!videoQueue) {
        throw new Error('Video queue is not available for follow-up analysis');
      }

      console.log(
        `🎬 URL import ${job.id}: ${captionHasExercises ? 'caption parsed' : 'caption incomplete'}, queueing video analysis`,
      );
      await enqueueFollowUpVideoJob(videoQueue, {
        workoutId,
        userId,
        url,
        extracted,
        videoUrls,
        quotaConsumed: job.data?.quotaConsumed === true,
        sourceKey,
        captionWorkout: captionHasExercises
          ? {
              name: workoutName,
              exercises,
              notes: parsed.notes || '',
              duration: parsed.duration || '',
              difficulty: parsed.difficulty || '',
            }
          : null,
      });
      job.progress(100);
      return {
        success: true,
        workoutId,
        workoutName,
        path: 'video-queued',
      };
    }

    await updateWorkout(supabase, workoutId, userId, {
      name: workoutName,
      source: extracted.source,
      url: extracted.url || url,
      display_url: permanentDisplayUrl,
      hashtags: extracted.hashtags || [],
      type: extracted.type || null,
      video_url: extracted.videoUrl || videoUrls[0] || null,
      child_posts: extracted.childPosts || [],
      exercises,
      notes: parsed.notes || null,
      duration: parsed.duration || null,
      difficulty: parsed.difficulty || null,
      status: 'completed',
      processing_error: null,
    });
    job.progress(80);

    // Keep source-video persistence inside this job so the unified queue truly
    // performs only one import workload at a time.
    if (videoUrls.length) {
      try {
        job.progress(90);
        const stored = await stitchAndStoreWorkoutVideo(supabase, {
          workoutId,
          userId,
          videoUrls,
          source: extracted.source,
          extractCover: !isPermanentWorkoutImageUrl(permanentDisplayUrl),
        });
        const updates = {
          video_url: stored.permanentUrl,
          stored_video_urls: stored.storedVideoUrls,
        };
        if (stored.coverUrl) {
          updates.display_url = stored.coverUrl;
        }
        await updateWorkout(supabase, workoutId, userId, updates);
      } catch (videoError) {
        console.warn('⚠️ Caption import video persistence failed:', videoError.message);
      }
    }

    if (sourceKey) {
      await importCache.tagWorkoutSourceKey(supabase, workoutId, sourceKey);
      await importCache.recordImportHistory(supabase, userId, sourceKey);
      await importCache.cacheWorkoutById(supabase, sourceKey, workoutId, { analyzed: true });
    }

    job.progress(100);
    await notify(supabase, userId, workoutName, true, workoutId);
    return {
      success: true,
      workoutId,
      workoutName,
      path: 'caption',
      exercises: exercises.length,
    };
  } catch (error) {
    if (error.alreadyHandled) {
      if (typeof job.discard === 'function') job.discard();
      throw error;
    }
    console.error(`❌ Unified import failed for ${workoutId}:`, error.message);

    const maxAttempts = Number(job.opts?.attempts || 1);
    const isFinalAttempt = error.nonRetryable || job.attemptsMade + 1 >= maxAttempts;
    if (!isFinalAttempt) {
      try {
        await updateWorkout(supabase, workoutId, userId, {
          status: 'processing',
          processing_error: null,
        });
      } catch (updateError) {
        console.error('❌ Could not preserve retrying import status:', updateError.message);
      }
      throw error;
    }

    if (error.nonRetryable && typeof job.discard === 'function') {
      job.discard();
    }
    try {
      await updateWorkout(supabase, workoutId, userId, {
        status: 'failed',
        processing_error: error.message,
      });
    } catch (updateError) {
      console.error('❌ Could not mark unified import failed:', updateError.message);
    }
    await notify(supabase, userId, workoutName, false, workoutId);
    throw error;
  }
};
