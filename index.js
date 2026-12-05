const express = require('express');
const cors = require('cors');
const multer = require('multer');
const Queue = require('bull');
const { createClient } = require('@supabase/supabase-js');
const fs = require('fs');
const path = require('path');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;

// Configure multer for file uploads
const upload = multer({ 
  dest: '/tmp/uploads/',
  limits: { fileSize: 50 * 1024 * 1024 } // 50MB limit
});

// Middleware
app.use(cors());
app.use(express.json({ limit: '2mb' }));

// Debug: Log environment variables (without exposing full values)
console.log('🔍 Environment Check:');
console.log('  SUPABASE_URL:', process.env.SUPABASE_URL ? '✅ Set' : '❌ Missing');
console.log('  SUPABASE_SERVICE_ROLE_KEY:', process.env.SUPABASE_SERVICE_ROLE_KEY ? '✅ Set' : '❌ Missing');
console.log('  OPENAI_API_KEY:', process.env.OPENAI_API_KEY ? '✅ Set' : '❌ Missing');
console.log('  APIFY_TOKEN:', process.env.APIFY_TOKEN ? '✅ Set' : '❌ Missing');
console.log('  REDIS_URL:', process.env.REDIS_URL ? '✅ Set' : '❌ Missing');

// Initialize Supabase client
if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
  console.error('❌ ERROR: Missing required environment variables!');
  console.error('   Please set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in Railway dashboard');
  console.error('   Go to: Railway Dashboard → Your Service → Variables tab');
  process.exit(1);
}

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// Initialize Bull queue
const videoQueue = new Queue('video-processing', process.env.REDIS_URL || 'redis://localhost:6379', {
  defaultJobOptions: {
    attempts: 3, // Retry up to 3 times for rate limits
    backoff: {
      type: 'exponential',
      delay: 60000, // Start with 1 minute delay (rate limits reset per minute)
    },
    // Keep a short, bounded history for onboarding and the import queue screen.
    removeOnComplete: { age: 7 * 24 * 60 * 60, count: 100 },
    removeOnFail: { age: 7 * 24 * 60 * 60, count: 100 },
  },
});

// Import job processor
const processVideoJob = require('./processors/videoProcessor');
const processImportJob = require('./processors/importProcessor');
const { findOwnPreviousImport, ALREADY_IMPORTED_MESSAGE } = require('./utils/duplicateImportCheck');
const { findRecentDuplicate } = require('./utils/doubleSubmitGuard');
const { stitchAndStoreWorkoutVideo } = require('./utils/stitchAndStoreWorkoutVideo');
const workoutOpenAi = require('./utils/workoutOpenAi');
const apifyCaption = require('./utils/apifyCaption');
const { sendSocialActivityNotification } = require('./utils/pushNotifications');

function envConcurrency(name, fallback) {
  const parsed = Number.parseInt(process.env[name], 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

// Caption scrape/parse can overlap. Video analysis is heavier (FFmpeg + vision).
const URL_IMPORT_CONCURRENCY = envConcurrency('URL_IMPORT_CONCURRENCY', 4);
const VIDEO_CONCURRENCY = envConcurrency('VIDEO_CONCURRENCY', 3);
console.log(
  `📊 Queue concurrency — url-import: ${URL_IMPORT_CONCURRENCY}, video: ${VIDEO_CONCURRENCY}`,
);

async function routeQueuedJob(job) {
  const isUrlImport = job.name === 'url-import' || job.data?.jobType === 'url-import';
  if (isUrlImport) {
    console.log(`🌐 Processing URL import job ${job.id}...`);
    return await processImportJob(job, supabase, videoQueue);
  }
  console.log(`🎬 Processing video job ${job.id}...`);
  return await processVideoJob(job, supabase);
}

videoQueue.process('url-import', URL_IMPORT_CONCURRENCY, routeQueuedJob);
videoQueue.process('video', VIDEO_CONCURRENCY, routeQueuedJob);
// Drain unnamed jobs from before named processors existed.
videoQueue.process(VIDEO_CONCURRENCY, routeQueuedJob);

// Job event handlers
videoQueue.on('completed', (job, result) => {
  console.log(`✅ Job ${job.id} completed successfully`);
});

videoQueue.on('failed', (job, err) => {
  console.error(`❌ Job ${job.id} failed:`, err.message);
});

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

/** Notify post owner of a like or comment (uses Expo push + users.push_token). */
app.post('/api/notify-social-activity', async (req, res) => {
  try {
    const { postId, actorUserId, type, commentPreview } = req.body || {};
    if (!postId || !actorUserId || (type !== 'like' && type !== 'comment')) {
      return res.status(400).json({
        error: 'Missing or invalid fields: postId, actorUserId, type (like|comment)',
      });
    }

    const result = await sendSocialActivityNotification(supabase, {
      postId,
      actorUserId,
      type,
      commentPreview,
    });

    res.json({ success: true, ...result });
  } catch (error) {
    console.error('❌ notify-social-activity failed:', error.message);
    res.status(500).json({ error: 'Failed to send social notification', message: error.message });
  }
});

// --- Secure import API (OpenAI + Apify keys stay server-side) ---

app.post('/api/validate-workout', async (req, res) => {
  try {
    const { text, hashtags } = req.body;
    if (!text || typeof text !== 'string') {
      return res.status(400).json({ error: 'Missing required field: text' });
    }

    const result = await workoutOpenAi.validateWorkoutContent(text, hashtags);
    res.json(result);
  } catch (error) {
    console.error('❌ validate-workout failed:', error.message);
    res.status(500).json({ error: 'Failed to validate workout content', message: error.message });
  }
});

app.post('/api/parse-workout', async (req, res) => {
  try {
    const { text, predictDifficulty } = req.body;
    if (!text || typeof text !== 'string') {
      return res.status(400).json({ error: 'Missing required field: text' });
    }

    const workout = await workoutOpenAi.parseWorkoutWithAI(text);
    if (predictDifficulty && workout.exercises?.length > 0 && !workout.difficulty) {
      try {
        workout.difficulty = await workoutOpenAi.predictDifficulty(workout);
      } catch (difficultyError) {
        console.warn('⚠️ Difficulty prediction failed:', difficultyError.message);
      }
    }

    res.json({ workout });
  } catch (error) {
    console.error('❌ parse-workout failed:', error.message);
    res.status(500).json({ error: 'Failed to parse workout', message: error.message });
  }
});

app.post('/api/extract-caption', async (req, res) => {
  try {
    const { url } = req.body;
    if (!url || typeof url !== 'string') {
      return res.status(400).json({ error: 'Missing required field: url' });
    }

    const extracted = await apifyCaption.extractCaption(url);
    res.json({ extracted });
  } catch (error) {
    console.error('❌ extract-caption failed:', error.message);
    res.status(500).json({ error: 'Failed to extract caption', message: error.message });
  }
});

app.post('/api/import-duration', async (req, res) => {
  try {
    const { url } = req.body;
    if (!url || typeof url !== 'string') {
      return res.status(400).json({ error: 'Missing required field: url' });
    }

    const videoDurationSec = await apifyCaption.getImportVideoDurationSec(url);
    res.json({
      videoDurationSec: typeof videoDurationSec === 'number' && Number.isFinite(videoDurationSec)
        ? videoDurationSec
        : null,
    });
  } catch (error) {
    console.error('❌ import-duration failed:', error.message);
    res.json({ videoDurationSec: null });
  }
});

app.post('/api/extract-image-text', async (req, res) => {
  try {
    const { imageUrl } = req.body;
    if (!imageUrl || typeof imageUrl !== 'string') {
      return res.status(400).json({ error: 'Missing required field: imageUrl' });
    }

    const text = await workoutOpenAi.extractTextFromImage(imageUrl);
    res.json({ text });
  } catch (error) {
    console.error('❌ extract-image-text failed:', error.message);
    res.status(500).json({ error: 'Failed to extract image text', message: error.message });
  }
});

app.post('/api/extract-frame-text', async (req, res) => {
  try {
    const { frameUrl } = req.body;
    if (!frameUrl || typeof frameUrl !== 'string') {
      return res.status(400).json({ error: 'Missing required field: frameUrl' });
    }

    const text = await workoutOpenAi.extractTextFromFrame(frameUrl);
    res.json({ text });
  } catch (error) {
    console.error('❌ extract-frame-text failed:', error.message);
    res.status(500).json({ error: 'Failed to extract frame text', message: error.message });
  }
});

// Queue the complete URL import pipeline: scrape → validate → parse → optional video analysis.
app.post('/api/process-import', async (req, res) => {
  try {
    const { workoutId, userId, url, source, retry, consumeQuota } = req.body || {};
    if (!workoutId || !userId || !url || typeof url !== 'string') {
      return res.status(400).json({
        error: 'Missing required fields: workoutId, userId, url',
      });
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(url);
    } catch {
      return res.status(400).json({ error: 'Invalid import URL' });
    }
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
      return res.status(400).json({ error: 'Import URL must use http or https' });
    }

    const { data: placeholder, error: lookupError } = await supabase
      .from('workouts')
      .select('id')
      .eq('id', workoutId)
      .eq('local_user_id', userId)
      .maybeSingle();

    if (lookupError) {
      throw new Error(`Could not verify import placeholder: ${lookupError.message}`);
    }
    if (!placeholder) {
      if (retry !== true) {
        return res.status(404).json({ error: 'Import placeholder not found for this user' });
      }

      const { error: insertError } = await supabase.from('workouts').insert({
        id: String(workoutId),
        local_user_id: userId,
        name: typeof source === 'string' && source ? `${source} import` : 'Imported Workout',
        url,
        source: typeof source === 'string' ? source : null,
        status: 'processing',
        processing_error: null,
        exercises: [{ name: 'Processing...check back later', reps: '', sets: '', notes: '' }],
        imported_at: new Date().toISOString(),
      });
      if (insertError) {
        console.error('❌ Could not recreate import placeholder:', insertError.message);
        return res.status(404).json({ error: 'Import placeholder not found for this user' });
      }
    }

    // Same link submitted twice in a row (one share delivered twice): keep only the first.
    if (retry !== true) {
      const duplicate = await findRecentDuplicate(supabase, { userId, workoutId, url });
      if (duplicate) {
        console.log(`🔂 ${userId}: ${workoutId} duplicates ${duplicate.id} (same link) — refused`);
        return res.status(409).json({
          error: 'This import is already in progress',
          message: 'This import is already in progress',
          code: 'DUPLICATE_SUBMIT',
          existingWorkoutId: duplicate.id,
        });
      }
    }

    // Selected accounts: refuse re-importing a video they already have (no quota used).
    if (retry !== true) {
      const previous = await findOwnPreviousImport(supabase, { userId, url, excludeWorkoutId: workoutId });
      if (previous) {
        console.log(`🔁 ${userId} already imported ${previous.sourceKey} as ${previous.id}`);
        return res.status(409).json({
          error: ALREADY_IMPORTED_MESSAGE,
          message: ALREADY_IMPORTED_MESSAGE,
          code: 'ALREADY_IMPORTED',
          existingWorkoutId: previous.id,
        });
      }
    }

    const jobId = `import-${workoutId}`;
    let existingJob = await videoQueue.getJob(jobId);
    if (existingJob && retry === true) {
      const state = await existingJob.getState();
      if (state === 'failed' || state === 'completed') {
        await existingJob.remove();
        existingJob = null;
      }
    }
    if (retry === true) {
      const followUp = await videoQueue.getJob(`video-${workoutId}`);
      if (followUp) {
        const followUpState = await followUp.getState();
        if (followUpState === 'failed' || followUpState === 'completed') {
          await followUp.remove();
        }
      }
    }
    const job = existingJob || await videoQueue.add(
      'url-import',
      {
        jobType: 'url-import',
        workoutId,
        userId,
        url,
        source: typeof source === 'string' ? source : undefined,
        consumeQuota: consumeQuota === true,
      },
      { jobId },
    );
    if (!existingJob && retry === true) {
      const { error: retryUpdateError } = await supabase
        .from('workouts')
        .update({ status: 'processing', processing_error: null })
        .eq('id', workoutId)
        .eq('local_user_id', userId);
      if (retryUpdateError) {
        console.warn(`⚠️ Could not reset retry status for ${workoutId}:`, retryUpdateError.message);
      }
    }

    res.json({
      success: true,
      jobId: job.id,
      queue: 'unified',
      message: existingJob ? 'Import already queued' : 'Import processing started',
    });
  } catch (error) {
    console.error('❌ Error submitting URL import:', error);
    res.status(500).json({
      error: 'Failed to submit URL import',
      message: error.message,
    });
  }
});

function clientJobStatus(state) {
  return state === 'delayed' || state === 'paused' ? 'waiting' : state;
}

async function serializeImportJob(job, positionById) {
  const state = await job.getState();
  const status = clientJobStatus(state);
  const failedReason = status === 'failed' ? job.failedReason || 'Import failed' : undefined;
  const result = job.returnvalue && typeof job.returnvalue === 'object' ? job.returnvalue : {};

  return {
    jobId: String(job.id),
    workoutId: job.data?.workoutId,
    status,
    progress: Number(job.progress()) || 0,
    position: status === 'waiting' ? positionById.get(String(job.id)) : undefined,
    source: job.data?.source || null,
    url: job.data?.url || null,
    quotaConsumed: job.data?.quotaConsumed === true,
    workoutName: result.workoutName || null,
    submittedAt: job.timestamp ? new Date(job.timestamp).toISOString() : null,
    startedAt: job.processedOn ? new Date(job.processedOn).toISOString() : null,
    completedAt: job.finishedOn ? new Date(job.finishedOn).toISOString() : null,
    error: failedReason,
  };
}

// List recent and current URL imports for one user. Current jobs are returned
// first in queue order, followed by the most recently completed/failed jobs.
app.get('/api/import-jobs/:userId', async (req, res) => {
  try {
    const { userId } = req.params;
    if (!userId) {
      return res.status(400).json({ error: 'Missing userId' });
    }

    const [active, waiting, delayed, completed, failed] = await Promise.all([
      videoQueue.getActive(),
      videoQueue.getWaiting(),
      videoQueue.getDelayed(),
      videoQueue.getCompleted(0, 99),
      videoQueue.getFailed(0, 99),
    ]);
    const waitingJobs = [...waiting, ...delayed];
    const positionById = new Map(
      waitingJobs.map((job, index) => [String(job.id), index + 1]),
    );
    const jobs = [...active, ...waitingJobs, ...completed, ...failed]
      .filter((job) => job.data?.userId === userId);
    const serialized = await Promise.all(
      jobs.map((job) => serializeImportJob(job, positionById)),
    );
    const statusRank = { active: 0, waiting: 1, failed: 2, completed: 3 };
    const byWorkout = new Map();
    for (const item of serialized) {
      const key = item.workoutId || item.jobId;
      const existing = byWorkout.get(key);
      if (!existing || (statusRank[item.status] ?? 9) < (statusRank[existing.status] ?? 9)) {
        byWorkout.set(key, item);
      }
    }
    const deduped = [...byWorkout.values()];
    const current = deduped.filter(
      (job) => job.status === 'active' || job.status === 'waiting',
    );
    const history = deduped
      .filter((job) => job.status === 'completed' || job.status === 'failed')
      .sort((a, b) => Date.parse(b.completedAt || '') - Date.parse(a.completedAt || ''));

    res.json({ jobs: [...current, ...history] });
  } catch (error) {
    console.error('❌ Error listing import jobs:', error);
    res.status(500).json({
      error: 'Failed to list import jobs',
      message: error.message,
    });
  }
});

// FFmpeg check endpoint
app.get('/ffmpeg-check', async (req, res) => {
  try {
    const { exec } = require('child_process');
    const { promisify } = require('util');
    const execPromise = promisify(exec);
    
    const { stdout, stderr } = await execPromise('ffmpeg -version');
    res.json({ 
      status: 'ok', 
      ffmpeg: 'installed',
      version: stdout.split('\n')[0]
    });
  } catch (error) {
    res.status(500).json({ 
      status: 'error', 
      ffmpeg: 'not found',
      error: error.message 
    });
  }
});

// Submit video processing job (with file upload for TikTok)
app.post('/api/process-video-upload', upload.array('videos', 10), async (req, res) => {
  try {
    const { workoutId, userId, caption, source, displayUrl } = req.body;
    const uploadedFiles = req.files;

    if (!workoutId || !uploadedFiles || uploadedFiles.length === 0 || !userId) {
      return res.status(400).json({
        error: 'Missing required fields: workoutId, video file(s), userId',
      });
    }

    console.log(`📥 Received video upload for workout ${workoutId} with ${uploadedFiles.length} video(s)`);

    // Store uploaded file paths
    const videoPaths = uploadedFiles.map(file => file.path);

    // Add job to queue with local file paths
    const job = await videoQueue.add('video', {
      workoutId,
      videoFiles: videoPaths, // Local file paths instead of URLs
      userId,
      caption,
      source,
      displayUrl,
      openAIKey: process.env.OPENAI_API_KEY,
    });

    res.json({
      success: true,
      jobId: job.id,
      message: 'Video processing started',
    });
  } catch (error) {
    console.error('❌ Error submitting upload job:', error);
    res.status(500).json({
      error: 'Failed to submit video processing job',
      message: error.message,
    });
  }
});

// Submit video processing job
app.post('/api/process-video', async (req, res) => {
  try {
    const { workoutId, videoUrl, videoUrls, userId, caption, source, displayUrl } = req.body;

    // Support both single videoUrl and multiple videoUrls
    const urls = videoUrls || (videoUrl ? [videoUrl] : []);
    
    if (!workoutId || urls.length === 0 || !userId) {
      return res.status(400).json({
        error: 'Missing required fields: workoutId, videoUrl(s), userId',
      });
    }

    console.log(`📥 Received video processing request for workout ${workoutId} with ${urls.length} video(s)`);

    // Add job to queue
    const job = await videoQueue.add('video', {
      workoutId,
      videoUrls: urls, // Now sending array
      userId,
      caption,
      source,
      displayUrl,
      openAIKey: process.env.OPENAI_API_KEY,
    });

    res.json({
      success: true,
      jobId: job.id,
      message: 'Video processing started',
    });
  } catch (error) {
    console.error('❌ Error submitting job:', error);
    res.status(500).json({
      error: 'Failed to submit video processing job',
      message: error.message,
    });
  }
});

// Stitch carousel clips and store a single playback video (caption imports)
app.post('/api/stitch-and-store-video', async (req, res) => {
  try {
    const { workoutId, userId, videoUrls, source } = req.body;
    const urls = videoUrls || [];

    if (!workoutId || !userId || urls.length === 0) {
      return res.status(400).json({
        error: 'Missing required fields: workoutId, userId, videoUrls',
      });
    }

    console.log(`🎬 Stitch-and-store request for workout ${workoutId} (${urls.length} clip(s))`);

    const result = await stitchAndStoreWorkoutVideo(supabase, {
      workoutId,
      userId,
      videoUrls: urls,
      source,
    });

    res.json({
      success: true,
      permanentUrl: result.permanentUrl,
      storedVideoUrls: result.storedVideoUrls,
    });
  } catch (error) {
    console.error('❌ Error stitching/storing video:', error);
    res.status(500).json({
      error: 'Failed to stitch and store video',
      message: error.message,
    });
  }
});

app.post('/api/import-jobs/:jobId/cancel', async (req, res) => {
  try {
    const { jobId } = req.params;
    const { userId } = req.body || {};
    if (!userId || typeof userId !== 'string') {
      return res.status(400).json({ error: 'Missing required field: userId' });
    }

    const job = await videoQueue.getJob(jobId);
    if (!job) {
      return res.status(404).json({ error: 'Job not found' });
    }
    if (job.data?.userId !== userId) {
      return res.status(403).json({ error: 'This import does not belong to this user' });
    }

    const state = await job.getState();
    const status = clientJobStatus(state);
    if (status === 'active') {
      return res.status(409).json({
        error: 'This import is already processing',
        message: 'You can remove it if it fails, or after it finishes.',
      });
    }

    const workoutId = job.data?.workoutId;
    const shouldDeleteWorkout = status === 'waiting' || status === 'failed';
    const shouldRefundQuota = job.data?.quotaConsumed === true && shouldDeleteWorkout;

    await job.remove();
    if (workoutId) {
      for (const companionId of [`import-${workoutId}`, `video-${workoutId}`]) {
        if (companionId === String(jobId)) continue;
        const companion = await videoQueue.getJob(companionId);
        if (!companion) continue;
        const companionStatus = clientJobStatus(await companion.getState());
        if (companionStatus === 'waiting' || companionStatus === 'failed') {
          await companion.remove();
        }
      }
    }

    if (shouldRefundQuota) {
      try {
        const { data: user } = await supabase
          .from('users')
          .select('imports_used, sub_type')
          .eq('id', userId)
          .maybeSingle();
        const isPaid = ['Annual', 'Annual_Offer', 'Monthly', 'Lifetime'].includes(user?.sub_type);
        const used = Number(user?.imports_used || 0);
        if (!isPaid && used > 0) {
          await supabase
            .from('users')
            .update({ imports_used: used - 1 })
            .eq('id', userId);
        }
      } catch (quotaError) {
        console.warn('⚠️ Could not refund import quota after cancel:', quotaError.message);
      }
    }

    if (shouldDeleteWorkout && workoutId) {
      const { error: deleteError } = await supabase
        .from('workouts')
        .delete()
        .eq('id', workoutId)
        .eq('local_user_id', userId);
      if (deleteError) {
        console.warn(`⚠️ Cancelled job ${jobId}, but workout delete failed:`, deleteError.message);
      }
    }

    res.json({ success: true, jobId, workoutId: workoutId || null });
  } catch (error) {
    console.error('❌ Error cancelling import job:', error);
    res.status(500).json({
      error: 'Failed to remove import',
      message: error.message,
    });
  }
});

// Get job status
app.get('/api/job-status/:jobId', async (req, res) => {
  try {
    const { jobId } = req.params;
    const job = await videoQueue.getJob(jobId);

    if (!job) {
      return res.status(404).json({ error: 'Job not found' });
    }

    let resolvedJob = job;
    let state = await resolvedJob.getState();
    let clientStatus = clientJobStatus(state);

    // URL import can finish after scrape and hand off to a video job.
    if (
      clientStatus === 'completed' &&
      resolvedJob.returnvalue?.path === 'video-queued' &&
      resolvedJob.data?.workoutId
    ) {
      const followUp = await videoQueue.getJob(`video-${resolvedJob.data.workoutId}`);
      if (followUp) {
        resolvedJob = followUp;
        state = await resolvedJob.getState();
        clientStatus = clientJobStatus(state);
      }
    }

    const progress = resolvedJob.progress();

    res.json({
      jobId: resolvedJob.id,
      status: clientStatus,
      progress,
      workoutId: resolvedJob.data.workoutId,
    });
  } catch (error) {
    console.error('❌ Error getting job status:', error);
    res.status(500).json({
      error: 'Failed to get job status',
      message: error.message,
    });
  }
});

// Get queue stats
app.get('/api/stats', async (req, res) => {
  try {
    const counts = await videoQueue.getJobCounts();
    res.json({
      waiting: counts.waiting,
      active: counts.active,
      completed: counts.completed,
      failed: counts.failed,
      delayed: counts.delayed,
      concurrency: {
        urlImport: URL_IMPORT_CONCURRENCY,
        video: VIDEO_CONCURRENCY,
      },
      queue: 'split',
    });
  } catch (error) {
    console.error('❌ Error getting stats:', error);
    res.status(500).json({ error: 'Failed to get stats' });
  }
});

// Start server
app.listen(PORT, () => {
  console.log(`🚀 Server running on port ${PORT}`);
  console.log(`📊 Queue dashboard: http://localhost:${PORT}/admin/queues`);
});

// Graceful shutdown
process.on('SIGTERM', async () => {
  console.log('👋 SIGTERM received, closing server...');
  await videoQueue.close();
  process.exit(0);
});
