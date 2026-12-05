const fetch = require('node-fetch');
const importCache = require('../utils/importCache');
const fitnessPosts = require('../utils/fitnessPosts');
const FormData = require('form-data');
const JSZip = require('jszip');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const { promisify } = require('util');
const writeFile = promisify(fs.writeFile);
const unlink = promisify(fs.unlink);
const execPromise = promisify(exec);
const { sendWorkoutProcessingNotification } = require('../utils/pushNotifications');
const { uploadWorkoutSourceVideo } = require('../utils/videoStorage');
const { storeExerciseClips } = require('../utils/exerciseClips');
const { downloadVideo } = require('../utils/videoDownload');
const { stitchVideos } = require('../utils/videoStitcher');
const { ensureIosCompatibleVideo } = require('../utils/videoTranscoder');
const { assertImportVideoDurationMs } = require('../utils/importVideoLimit');
const { analyzeWorkoutVideo, isGeminiVideoEnabled } = require('../utils/geminiVideo');
const {
  isPermanentWorkoutImageUrl,
  persistRemoteWorkoutImage,
  uploadWorkoutImageDataUrl,
} = require('../utils/workoutImageStorage');

const FRAME_SAMPLE_STEP = 3;
const FRAME_SAMPLE_INTERVAL_MS = FRAME_SAMPLE_STEP * 1000;

/**
 * Extract frames from a local video file (no upload).
 */
async function extractFramesFromLocalFile({
  videoPath,
  allFrames,
  thumbnailFrameRef,
  captureThumbnail,
  videoLabel,
  timeOffsetMs = 0,
}) {
  console.log(`📦 Extracting frames from ${videoLabel}...`);
  const { frames, firstFrame } = await extractFrames(videoPath, timeOffsetMs);

  if (captureThumbnail && firstFrame) {
    thumbnailFrameRef.value = firstFrame;
  }

  allFrames.push(...frames);
  console.log(`✅ ${videoLabel} processed: ${frames.length} frames extracted`);
}

/**
 * Process video job
 */
module.exports = async function processVideoJob(job, supabase) {
  const {
    workoutId,
    videoUrl,
    videoUrls,
    videoFiles,
    userId,
    caption,
    captionWorkout,
    source,
    displayUrl,
    openAIKey,
    managedByImport,
    url: sourcePostUrl,
    sourceKey,
  } = job.data;
  
  // Support both file uploads and URLs
  const hasFiles = videoFiles && videoFiles.length > 0;
  const hasUrls = videoUrls || videoUrl;
  
  const files = hasFiles ? videoFiles : [];
  const urls = hasUrls ? (videoUrls || [videoUrl]) : [];
  const expectedVideoCount = files.length + urls.length;
  
  console.log(`🎬 Starting video processing for workout ${workoutId} with ${expectedVideoCount} video(s) (${files.length} uploaded, ${urls.length} URLs)`);
  job.progress(10);

  // Kept until exercise clips are cut (after markers are known); always removed.
  let playbackPathForCleanup = null;
  try {
    const allFrames = [];
    const thumbnailFrameRef = { value: null };
    const localVideoPaths = [...files];

    for (let i = 0; i < urls.length; i++) {
      console.log(`📥 Downloading video ${i + 1}/${urls.length}...`);
      const videoPath = await downloadVideo(urls[i], source);
      localVideoPaths.push(videoPath);
      job.progress(10 + (i + 1) * 15 / Math.max(urls.length, 1));
    }

    const totalVideos = localVideoPaths.length;
    console.log(`📊 Collected ${totalVideos} local video file(s) for processing`);

    for (const videoPath of localVideoPaths) {
      assertImportVideoDurationMs(await getVideoDurationMs(videoPath));
    }

    let playbackUploadPath = null;
    if (totalVideos > 0) {
      let sourcePath = localVideoPaths[0];
      if (totalVideos > 1) {
        const stitchedPath = path.join('/tmp', `stitched_${workoutId}_${Date.now()}.mp4`);
        sourcePath = await stitchVideos(localVideoPaths, stitchedPath);
      } else {
        const compatiblePath = path.join('/tmp', `playback_${workoutId}_${Date.now()}.mp4`);
        sourcePath = await ensureIosCompatibleVideo(localVideoPaths[0], compatiblePath);
      }

      playbackUploadPath = sourcePath;
      playbackPathForCleanup = sourcePath;
    }

    let workoutData = null;
    let analysisMethod = 'frames';

    if (playbackUploadPath && isGeminiVideoEnabled()) {
      try {
        console.log('🎥 Analyzing full video with Gemini...');
        const routine = await analyzeWorkoutVideo({
          videoPath: playbackUploadPath,
          caption,
          videoDurationMs: await getVideoDurationMs(playbackUploadPath),
        });
        if (!routine.isWorkout) {
          await handleNonWorkoutVideo(supabase, job, {
            routine,
            playbackPath: playbackUploadPath,
            displayUrl,
            caption,
            source,
          });
        }
        if (routine.exercises.length > 0) {
          workoutData = routine;
          analysisMethod = 'gemini';
          allFrames.push(...await extractMarkerFrames(playbackUploadPath, routine.exercises));
          thumbnailFrameRef.value = await extractFrameAt(playbackUploadPath, 0);
          console.log(`✅ Gemini found ${routine.exercises.length} exercises`);
        } else {
          console.warn('⚠️ Gemini returned no exercises; falling back');
        }
      } catch (geminiError) {
        if (geminiError.nonRetryable) {
          throw geminiError;
        }
        console.warn('⚠️ Gemini video analysis failed; falling back:', geminiError.message);
      }
      job.progress(50);
    }

    if (!workoutData && Array.isArray(captionWorkout?.exercises) && captionWorkout.exercises.length > 0) {
      workoutData = { ...captionWorkout };
      analysisMethod = 'caption';
      thumbnailFrameRef.value = playbackUploadPath
        ? await extractFrameAt(playbackUploadPath, 0)
        : null;
    }

    for (let i = 0; !workoutData && i < localVideoPaths.length; i++) {
      let timeOffsetMs = 0;
      for (let j = 0; j < i; j += 1) {
        timeOffsetMs += await getVideoDurationMs(localVideoPaths[j]);
      }

      await extractFramesFromLocalFile({
        videoPath: localVideoPaths[i],
        allFrames,
        thumbnailFrameRef,
        captureThumbnail: i === 0,
        videoLabel: `video ${i + 1}/${totalVideos}`,
        timeOffsetMs,
      });
      job.progress(25 + (i + 1) * 25 / Math.max(totalVideos, 1));
    }

    let permanentVideoUrls = [];
    if (playbackUploadPath) {
      const playbackUrl = await uploadWorkoutSourceVideo(supabase, {
        localPath: playbackUploadPath,
        userId,
        workoutId,
        index: 'stitched',
      });

      if (playbackUrl) {
        permanentVideoUrls = [playbackUrl];
      }
    }

    for (const localPath of localVideoPaths) {
      if (localPath !== playbackUploadPath && fs.existsSync(localPath)) {
        await unlink(localPath).catch(() => {});
      }
    }
    const playbackDurationMs = playbackUploadPath
      ? await getVideoDurationMs(playbackUploadPath).catch(() => 0)
      : 0;
    const thumbnailFrame = thumbnailFrameRef.value;

    if (analysisMethod === 'frames') {
      if (allFrames.length === 0) {
        throw new Error('No frames extracted from any video');
      }

      console.log(`📊 Total frames from ${totalVideos} video(s): ${allFrames.length}`);

      console.log('🔍 Step 3: Extracting text from frames...');
      const frameTexts = await extractTextFromFrames(allFrames, openAIKey);
      job.progress(75);

      if (!frameTexts.length) {
        throw new Error('No text extracted from video frames');
      }

      const extractedText = frameTexts.map((frame) => frame.text).join('\n\n');

      console.log('🤖 Step 4: Parsing workout with AI...');
      workoutData = await parseWorkoutWithAI(caption, extractedText, openAIKey);
      workoutData.exercises = assignExerciseMarkersFromFrames(
        workoutData.exercises,
        frameTexts,
      );
      workoutData.notes = `${workoutData.notes || ''}\n\n[Enhanced with video frame analysis]`.trim();
    }

    workoutData.exercises = await persistExerciseMarkerThumbnails(
      supabase,
      {
        userId,
        workoutId,
        exercises: workoutData.exercises,
        frames: allFrames,
      },
    );
    console.log(
      `📍 Assigned video markers for ${workoutData.exercises.filter((exercise) => exercise.videoStartMs != null).length}/${workoutData.exercises.length} exercises (${analysisMethod})`,
    );

    // Short per-exercise clips for the phone (additive: older app builds ignore them).
    if (playbackUploadPath && process.env.EXERCISE_CLIPS_ENABLED !== 'false') {
      workoutData.exercises = await storeExerciseClips(supabase, {
        sourcePath: playbackUploadPath,
        durationMs: playbackDurationMs,
        exercises: workoutData.exercises,
        sourceUrl: sourcePostUrl || urls[0] || null,
        workoutId,
      });
    }
    if (playbackPathForCleanup && fs.existsSync(playbackPathForCleanup)) {
      await unlink(playbackPathForCleanup).catch(() => {});
    }
    playbackPathForCleanup = null;
    job.progress(90);

    // Step 5: Update workout in database
    console.log('💾 Step 5: Updating workout in database...');
    let finalDisplayUrl = displayUrl;
    if (!isPermanentWorkoutImageUrl(displayUrl)) {
      const persistedRemote = await persistRemoteWorkoutImage(supabase, displayUrl, {
        userId,
        workoutId,
        name: 'cover',
        source,
      });
      if (persistedRemote) {
        finalDisplayUrl = persistedRemote;
      } else if (thumbnailFrame) {
        const uploadedCover = await uploadWorkoutImageDataUrl(supabase, thumbnailFrame, {
          userId,
          workoutId,
          name: 'cover',
        });
        if (uploadedCover) {
          finalDisplayUrl = uploadedCover;
        } else if (!String(displayUrl || '').startsWith('data:image')) {
          finalDisplayUrl = displayUrl;
        }
      }
    }
    
    await updateWorkout(supabase, workoutId, {
      exercises: workoutData.exercises,
      name: workoutData.name,
      duration: workoutData.duration,
      difficulty: workoutData.difficulty,
      notes: workoutData.notes,
      displayUrl: finalDisplayUrl,
      status: 'completed',
      ...(permanentVideoUrls.length > 0
        ? {
            videoUrl: permanentVideoUrls[0],
            storedVideoUrls: permanentVideoUrls,
          }
        : {}),
    });

    // Make this post free to import for the next user (URL imports only).
    if (sourceKey) {
      await importCache.tagWorkoutSourceKey(supabase, workoutId, sourceKey);
      await importCache.recordImportHistory(supabase, userId, sourceKey);
      await importCache.cacheWorkoutById(supabase, sourceKey, workoutId, { analyzed: true });
    }

    job.progress(100);
    console.log(`✅ Workout ${workoutId} processed successfully`);

    // Send push notification to user
    try {
      await sendWorkoutProcessingNotification(
        supabase,
        userId,
        workoutData.name || 'Your workout',
        true,
        workoutId
      );
    } catch (notifError) {
      // Don't fail the job if notification fails
      console.warn('⚠️ Failed to send notification:', notifError.message);
    }

    return {
      success: true,
      workoutId,
      exercises: workoutData.exercises.length,
    };

  } catch (error) {
    if (playbackPathForCleanup && fs.existsSync(playbackPathForCleanup)) {
      await unlink(playbackPathForCleanup).catch(() => {});
    }
    // Not-a-workout results were fully recorded already (fitness post or clear message).
    if (error.alreadyHandled) {
      if (typeof job.discard === 'function') job.discard();
      console.log(`💪 ${workoutId}: ${error.message}`);
      throw error;
    }
    console.error(`❌ Error processing workout ${workoutId}:`, error.message);

    // The unified URL-import processor owns retries, final status, and failure
    // notifications. Let it handle the error instead of completing at "processing".
    if (managedByImport) {
      throw error;
    }

    // Check if it's a rate limit error
    const isRateLimitError = error.message.includes('429');
    
    if (isRateLimitError) {
      const maxAttempts = Number(job.opts?.attempts || 1);
      const isFinalAttempt = job.attemptsMade + 1 >= maxAttempts;
      console.log(
        `⏳ Rate limit hit for workout ${workoutId}; `
        + (isFinalAttempt ? 'no retries remain' : 'returning it to the unified queue'),
      );
      await updateWorkout(supabase, workoutId, {
        status: isFinalAttempt ? 'failed' : 'processing',
        processingError: isFinalAttempt ? error.message : null,
        notes: isFinalAttempt
          ? 'Processing failed after repeated API rate limits.'
          : '⏳ Hit API rate limit. Retrying automatically.',
      });
      if (isFinalAttempt) {
        try {
          await sendWorkoutProcessingNotification(
            supabase,
            userId,
            'Workout',
            false,
            workoutId,
          );
        } catch (notifError) {
          console.warn('⚠️ Failed to send rate-limit failure notification:', notifError.message);
        }
      }
      // Throw so Bull applies the queue's exponential retry policy and records
      // the final attempt as failed instead of completed.
      throw error;
    } else {
      if (error.nonRetryable && typeof job.discard === 'function') {
        job.discard();
      }
      // Mark workout as permanently failed for other errors
      await updateWorkout(supabase, workoutId, {
        status: 'failed',
        processingError: error.message,
      });
      
      // Send failure notification to user
      try {
        await sendWorkoutProcessingNotification(
          supabase,
          userId,
          'Workout',
          false,
          workoutId
        );
      } catch (notifError) {
        console.warn('⚠️ Failed to send failure notification:', notifError.message);
      }
      
      // Throw to mark job as failed
      throw error;
    }
  }
};

/**
 * Read video duration in milliseconds via ffprobe.
 */
async function getVideoDurationMs(videoPath) {
  try {
    const { stdout } = await execPromise(
      `ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 "${videoPath}"`,
      { timeout: 30000, maxBuffer: 1024 * 1024 },
    );
    const seconds = parseFloat(String(stdout).trim());
    if (!Number.isFinite(seconds) || seconds <= 0) {
      return 0;
    }
    return Math.round(seconds * 1000);
  } catch (error) {
    console.warn(`⚠️ Could not read duration for ${videoPath}:`, error.message);
    return 0;
  }
}

/**
 * Grab a single JPEG frame at timeMs as a data URL.
 */
async function extractFrameAt(videoPath, timeMs) {
  const outputPath = path.join('/tmp', `frame_${Date.now()}_${Math.round(timeMs)}.jpg`);
  try {
    await execPromise(
      `ffmpeg -y -ss ${(Math.max(0, timeMs) / 1000).toFixed(3)} -i "${videoPath}" -frames:v 1 -q:v 3 "${outputPath}"`,
      { timeout: 30000, maxBuffer: 1024 * 1024 },
    );
    if (!fs.existsSync(outputPath)) {
      return null;
    }
    return `data:image/jpeg;base64,${fs.readFileSync(outputPath).toString('base64')}`;
  } catch (error) {
    console.warn(`⚠️ Could not grab frame at ${timeMs}ms:`, error.message);
    return null;
  } finally {
    await unlink(outputPath).catch(() => {});
  }
}

/**
 * One thumbnail per exercise, taken partway into its segment so the movement
 * is visible, keyed by videoStartMs for persistExerciseMarkerThumbnails.
 */
async function extractMarkerFrames(videoPath, exercises) {
  const frames = [];
  for (const exercise of exercises) {
    if (typeof exercise.videoStartMs !== 'number') {
      continue;
    }
    const segmentMs = typeof exercise.videoEndMs === 'number'
      ? exercise.videoEndMs - exercise.videoStartMs
      : 0;
    const dataUrl = await extractFrameAt(videoPath, exercise.videoStartMs + segmentMs * 0.4);
    if (dataUrl) {
      frames.push({ dataUrl, timeMs: exercise.videoStartMs });
    }
  }
  return frames;
}

/**
 * Extract frames from video using local FFmpeg.
 * Returns sampled frames every FRAME_SAMPLE_STEP seconds with timestamps.
 */
async function extractFrames(videoPath, timeOffsetMs = 0) {
  // Check if file exists
  if (!fs.existsSync(videoPath)) {
    throw new Error(`Video file not found: ${videoPath}`);
  }
  
  const stats = fs.statSync(videoPath);
  console.log(`📹 Video file size: ${(stats.size / 1024 / 1024).toFixed(2)} MB`);
  
  // Create output directory for frames
  const framesDir = path.join('/tmp', `frames_${Date.now()}`);
  if (!fs.existsSync(framesDir)) {
    fs.mkdirSync(framesDir, { recursive: true });
  }
  
  console.log('🎞️ Extracting frames with local FFmpeg...');
  
  try {
    // Write only the frames GPT/markers use: one still every FRAME_SAMPLE_STEP seconds.
    const command = `ffmpeg -i "${videoPath}" -vf fps=1/${FRAME_SAMPLE_STEP} -q:v 2 "${framesDir}/frame_%04d.png"`;
    
    console.log(`🔧 FFmpeg command: ${command}`);
    
    const { stdout, stderr } = await execPromise(command, {
      timeout: 120000, // 2 minute timeout
      maxBuffer: 10 * 1024 * 1024, // 10MB buffer for command output
    });
    
    console.log('✅ FFmpeg extraction complete');
    if (stderr) {
      console.log('📋 FFmpeg output:', stderr.substring(0, 200)); // Log first 200 chars of stderr
    }
    
    // Read all frame files
    const frameFiles = fs.readdirSync(framesDir)
      .filter(f => f.endsWith('.png'))
      .sort();
    
    if (frameFiles.length === 0) {
      throw new Error('No frames extracted from video');
    }
    
    console.log(`📸 Found ${frameFiles.length} frames`);
    
    // Convert frames to base64
    const frames = [];
    let firstFrame = null;
    
    for (let i = 0; i < frameFiles.length; i += 1) {
      const framePath = path.join(framesDir, frameFiles[i]);
      const imageBuffer = fs.readFileSync(framePath);
      const base64 = imageBuffer.toString('base64');
      const dataUrl = `data:image/png;base64,${base64}`;
      const timeMs = timeOffsetMs + i * FRAME_SAMPLE_INTERVAL_MS;
      frames.push({ dataUrl, timeMs });

      if (i === 0) {
        firstFrame = dataUrl;
      }
    }
    
    // Cleanup frames directory
    for (const file of frameFiles) {
      await unlink(path.join(framesDir, file));
    }
    fs.rmdirSync(framesDir);
    
    console.log(`✅ Extracted ${frames.length} frames (every ${FRAME_SAMPLE_STEP} seconds)`);
    return { frames, firstFrame };
    
  } catch (error) {
    // Cleanup on error
    if (fs.existsSync(framesDir)) {
      try {
        const files = fs.readdirSync(framesDir);
        for (const file of files) {
          await unlink(path.join(framesDir, file));
        }
        fs.rmdirSync(framesDir);
      } catch (cleanupError) {
        console.warn('⚠️ Cleanup error:', cleanupError.message);
      }
    }
    
    console.error('❌ FFmpeg error details:', {
      message: error.message,
      code: error.code,
      killed: error.killed,
      signal: error.signal,
      stderr: error.stderr?.substring(0, 500), // Log first 500 chars
      stdout: error.stdout?.substring(0, 500)
    });
    
    if (error.killed && error.signal === 'SIGTERM') {
      throw new Error('FFmpeg processing timeout (exceeded 2 minutes)');
    }
    throw new Error(`FFmpeg error: ${error.message}`);
  }
}

/**
 * Extract text from video frames using OpenAI Vision.
 * Preserves the timestamp of each sampled frame.
 */
async function extractTextFromFrames(frames, openAIKey) {
  const frameTexts = [];

  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i];
    const imageUrl = typeof frame === 'string' ? frame : frame.dataUrl;
    const timeMs = typeof frame === 'string' ? i * FRAME_SAMPLE_INTERVAL_MS : frame.timeMs;

    console.log(`📝 Processing frame ${i + 1}/${frames.length} @ ${timeMs}ms...`);

    try {
      const response = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${openAIKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'gpt-4o-mini',
          messages: [{
            role: 'user',
            content: [
              {
                type: 'text',
                text: 'Extract all visible text from this workout video frame. Include exercise names, rep counts, set counts, durations, and any other text visible on screen. Return only the extracted text, nothing else.',
              },
              {
                type: 'image_url',
                image_url: {
                  url: imageUrl,
                  detail: 'low',
                },
              },
            ],
          }],
          max_tokens: 500,
        }),
      });

      if (response.ok) {
        const data = await response.json();
        const text = data.choices[0]?.message?.content || '';
        if (text.trim().length > 0) {
          frameTexts.push({ timeMs, text: text.trim() });
        }
      } else {
        const errorData = await response.json().catch(() => ({}));
        console.warn(`⚠️ Frame ${i + 1} API error (${response.status}):`, errorData.error?.message || response.statusText);
      }
    } catch (error) {
      console.warn(`⚠️ Error processing frame ${i + 1}:`, error.message);
    }
  }

  console.log(`✅ Extracted text from ${frameTexts.length}/${frames.length} frames`);
  return frameTexts;
}

function normalizeExerciseMatchText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function findFrameDataUrl(frames, timeMs) {
  if (!Array.isArray(frames) || typeof timeMs !== 'number') {
    return null;
  }

  const exact = frames.find((frame) => frame?.timeMs === timeMs && frame.dataUrl);
  if (exact?.dataUrl) {
    return exact.dataUrl;
  }

  let closest = null;
  let closestDelta = Number.POSITIVE_INFINITY;
  for (const frame of frames) {
    if (!frame?.dataUrl || typeof frame.timeMs !== 'number') {
      continue;
    }
    const delta = Math.abs(frame.timeMs - timeMs);
    if (delta < closestDelta) {
      closest = frame;
      closestDelta = delta;
    }
  }

  return closest?.dataUrl || null;
}

async function persistExerciseMarkerThumbnails(supabase, { userId, workoutId, exercises, frames }) {
  if (!Array.isArray(exercises) || exercises.length === 0) {
    return exercises;
  }

  const updated = [];
  for (let index = 0; index < exercises.length; index += 1) {
    const exercise = exercises[index];
    const dataUrl = findFrameDataUrl(frames, exercise?.videoStartMs);
    if (!dataUrl) {
      updated.push(exercise);
      continue;
    }

    const uploaded = await uploadWorkoutImageDataUrl(supabase, dataUrl, {
      userId,
      workoutId,
      name: `marker_${index}_${exercise.videoStartMs || 0}`,
    });

    updated.push(
      uploaded
        ? { ...exercise, markerThumbnailUri: uploaded }
        : exercise,
    );
  }

  const stored = updated.filter((exercise) => exercise.markerThumbnailUri).length;
  console.log(`🖼️ Stored ${stored}/${updated.length} exercise marker thumbnails`);
  return updated;
}

function findFirstFrameForExercise(exerciseName, frameTexts) {
  const normalizedName = normalizeExerciseMatchText(exerciseName);
  if (!normalizedName) {
    return null;
  }

  const tokens = normalizedName.split(' ').filter((token) => token.length > 2);
  for (const frame of frameTexts) {
    const haystack = normalizeExerciseMatchText(frame.text);
    if (!haystack) {
      continue;
    }

    if (haystack.includes(normalizedName)) {
      return frame;
    }

    if (tokens.length > 0 && tokens.every((token) => haystack.includes(token))) {
      return frame;
    }
  }

  return null;
}

/**
 * Pin each frame-detected exercise to the first sampled frame where it appears.
 */
function assignExerciseMarkersFromFrames(exercises, frameTexts) {
  if (!Array.isArray(exercises) || exercises.length === 0) {
    return exercises;
  }

  let fallbackMs = 0;

  const withMarkers = exercises.map((exercise) => {
    const matchedFrame = findFirstFrameForExercise(exercise?.name, frameTexts);
    const videoStartMs = matchedFrame?.timeMs ?? fallbackMs;

    if (!matchedFrame) {
      fallbackMs += FRAME_SAMPLE_INTERVAL_MS;
    }

    return {
      ...exercise,
      videoStartMs,
      videoMarkerAttached: true,
    };
  });

  return withMarkers.map((exercise, index) => {
    const nextExercise = withMarkers
      .slice(index + 1)
      .find((item) => item.videoStartMs != null && item.videoStartMs > exercise.videoStartMs);
    if (!nextExercise) {
      return exercise;
    }

    return {
      ...exercise,
      videoEndMs: nextExercise.videoStartMs,
    };
  });
}

/**
 * Parse workout using OpenAI
 */
async function parseWorkoutWithAI(caption, extractedText, openAIKey) {
  const cleanedCaption = String(caption || '')
    .replace(/FITSAVER_EXTRACT_FROM_VIDEO/g, '')
    .trim();
  const combinedText = `CAPTION AND VIDEO TRANSCRIPT:
${cleanedCaption || '(none)'}

=== EXTRACTED FROM VIDEO FRAMES ===
${extractedText}

Use the video frames as the source of truth for the exercise list, reps, and order.
Use the caption/transcript to fill missing names, rounds, rest, or notes.
Do not invent exercises that are not in the frames or caption.`;

  const response = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${openAIKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: 'gpt-4o-mini',
      messages: [{
        role: 'system',
        content: 'You are a fitness expert. Build the workout from the video frames plus the caption/transcript. Prefer on-screen exercise text from frames. Use the caption/transcript for extra context. Ignore FITSAVER_EXTRACT_FROM_VIDEO placeholders. Do not invent exercises. Return ONLY a valid JSON object with this structure: {"name": "workout name", "exercises": [{"name": "exercise", "reps": "10", "sets": "3", "notes": ""}], "duration": "45 min", "difficulty": "Intermediate", "notes": "any additional notes"}. Do not include any explanation or markdown.',
      }, {
        role: 'user',
        content: combinedText,
      }],
      max_tokens: 2000,
      temperature: 0.3,
    }),
  });

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    const errorMessage = errorData.error?.message || errorData.message || response.statusText;
    console.error(`❌ OpenAI API error (${response.status}):`, errorMessage);
    throw new Error(`OpenAI API error: ${response.status} - ${errorMessage}`);
  }

  const data = await response.json();
  const content = data.choices[0]?.message?.content || '';
  
  // Parse JSON response
  const jsonMatch = content.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    throw new Error('Failed to parse workout data from AI response');
  }

  const workoutData = JSON.parse(jsonMatch[0]);
  
  // Validate structure
  if (!workoutData.exercises || !Array.isArray(workoutData.exercises)) {
    throw new Error('Invalid workout structure from AI');
  }

  return workoutData;
}

/**
 * Update workout in Supabase
 */
/**
 * Gemini says the video has no routine. Fitness content becomes a pending
 * "fitness post" the user can keep (video + cover stored, import refunded);
 * anything else fails with a clear message. Always throws alreadyHandled.
 */
async function handleNonWorkoutVideo(supabase, job, { routine, playbackPath, displayUrl, caption, source }) {
  const { workoutId, userId, sourceKey, quotaConsumed } = job.data || {};
  const cleanCaption = String(caption || '').replace(/FITSAVER_EXTRACT_FROM_VIDEO/g, '').trim();

  if (routine.contentType !== 'fitness') {
    await fitnessPosts.markFailed(supabase, workoutId, fitnessPosts.UNRELATED_MESSAGE);
    await fitnessPosts.saveVerdict(supabase, sourceKey, { verdict: 'unrelated' });
    await fitnessPosts.notifyUnrelated(supabase, userId, workoutId);
    throw fitnessPosts.alreadyHandled(fitnessPosts.UNRELATED_MESSAGE);
  }

  let storedVideoUrls = [];
  try {
    const url = playbackPath
      ? await uploadWorkoutSourceVideo(supabase, { localPath: playbackPath, userId, workoutId, index: 'stitched' })
      : null;
    if (url) storedVideoUrls = [url];
  } catch (error) {
    console.warn('💪 Fitness post video upload failed:', error.message);
  }

  let cover = isPermanentWorkoutImageUrl(displayUrl) ? displayUrl : null;
  if (!cover && displayUrl) {
    cover = await persistRemoteWorkoutImage(supabase, displayUrl, { userId, workoutId, name: 'cover', source }).catch(() => null);
  }
  if (!cover && playbackPath) {
    const frame = await extractFrameAt(playbackPath, 0).catch(() => null);
    if (frame) cover = await uploadWorkoutImageDataUrl(supabase, frame, { userId, workoutId, name: 'cover' }).catch(() => null);
  }

  const post = {
    title: routine.name || 'Fitness video',
    label: routine.fitnessLabel || 'Fitness',
    summary: routine.summary || '',
    caption: cleanCaption,
    displayUrl: cover || displayUrl || null,
    videoUrl: storedVideoUrls[0] || null,
    storedVideoUrls,
  };
  const saved = await fitnessPosts.markFitnessPending(supabase, workoutId, post);
  if (!saved) {
    await fitnessPosts.markFailed(supabase, workoutId, fitnessPosts.NOT_WORKOUT_MESSAGE);
    await fitnessPosts.notifyUnrelated(supabase, userId, workoutId);
    throw fitnessPosts.alreadyHandled(fitnessPosts.NOT_WORKOUT_MESSAGE);
  }
  if (quotaConsumed) await fitnessPosts.refundImportQuota(supabase, userId);
  if (storedVideoUrls.length) {
    await fitnessPosts.saveVerdict(supabase, sourceKey, { verdict: 'fitness', ...post });
  }
  await fitnessPosts.notifyFitnessPost(supabase, userId, workoutId, post.label);
  throw fitnessPosts.alreadyHandled(fitnessPosts.NOT_WORKOUT_MESSAGE);
}

async function updateWorkout(supabase, workoutId, updates) {
  const updateData = {};

  if (updates.status !== undefined) updateData.status = updates.status;
  if (updates.exercises) updateData.exercises = updates.exercises;
  if (updates.name) updateData.name = updates.name;
  if (updates.duration) updateData.duration = updates.duration;
  if (updates.difficulty) updateData.difficulty = updates.difficulty;
  if (updates.notes) updateData.notes = updates.notes;
  if (updates.displayUrl) updateData.display_url = updates.displayUrl;
  if (updates.videoUrl) updateData.video_url = updates.videoUrl;
  if (updates.storedVideoUrls) updateData.stored_video_urls = updates.storedVideoUrls;
  if (updates.processingError !== undefined) {
    updateData.processing_error = updates.processingError;
  }

  if (Object.keys(updateData).length === 0) {
    return;
  }

  const { error } = await supabase
    .from('workouts')
    .update(updateData)
    .eq('id', workoutId);

  if (error) {
    throw new Error(`Supabase error: ${error.message}`);
  }

  console.log(`✅ Workout ${workoutId} updated in database`);
}

module.exports.handleNonWorkoutVideo = handleNonWorkoutVideo; // exposed for tests
