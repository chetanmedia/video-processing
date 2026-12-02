/**
 * Per-exercise clips (Ripp-style): after an import has exercise markers, cut a
 * short 480p clip of each exercise's marked range and store it in Storage. The
 * app keeps these on the phone and loops them in Video Mode instead of streaming
 * and seeking the full source video.
 *
 * Rules:
 * - A clip is only cut when it covers the exercise's WHOLE range (start -> its end,
 *   else the next marked exercise's start, else the end of the video) and that
 *   range is CLIP_MAX_MS or shorter. Longer ranges keep streaming the full video,
 *   so Video Mode loops exactly the same segment it always has.
 * - Ranges that start at/after the end of the video (model timing past the end)
 *   are skipped.
 * - Keys are content-addressed by the source link, so the same reel imported by
 *   several users (or copied from Discover) with the same timings is stored once.
 * - Never throws: an exercise whose clip fails just keeps streaming as before.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { WORKOUT_VIDEOS_BUCKET } = require('./videoStorage');

const CLIP_MAX_MS = 20000;
const CLIP_MIN_MS = 1000;

function runFfmpeg(args, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('ffmpeg timed out'));
    }, timeoutMs);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited ${code}: ${stderr.slice(-300)}`));
    });
  });
}

/** Stable key for a source: the post link without query/hash, else the workout id. */
function sourceKey({ sourceUrl, workoutId }) {
  let fingerprint = '';
  if (sourceUrl) {
    try {
      const u = new URL(String(sourceUrl).trim());
      fingerprint = `${u.hostname.replace(/^www\./, '').toLowerCase()}${u.pathname.replace(/\/+$/, '')}`;
    } catch {
      fingerprint = String(sourceUrl).trim();
    }
  }
  if (!fingerprint) fingerprint = `workout:${workoutId}`;
  return crypto.createHash('sha1').update(fingerprint).digest('hex');
}

function isAttached(exercise) {
  return (
    exercise &&
    typeof exercise.videoStartMs === 'number' &&
    exercise.videoStartMs >= 0 &&
    exercise.videoMarkerAttached !== false
  );
}

/**
 * The range the app plays for exercise i (mirrors VideoModeWorkoutScreen.clipFor):
 * its own videoEndMs, else the next attached exercise's start, else the video end.
 * Returns null when no clip should be cut.
 */
function exerciseClipWindow(exercises, i, durationMs) {
  const exercise = exercises[i];
  if (!isAttached(exercise)) return null;
  const startMs = Math.round(exercise.videoStartMs);
  if (durationMs > 0 && startMs >= durationMs - CLIP_MIN_MS) return null;

  let endMs = null;
  let toEnd = false;
  if (typeof exercise.videoEndMs === 'number' && exercise.videoEndMs > startMs) {
    endMs = Math.round(exercise.videoEndMs);
  } else {
    const next = exercises
      .slice(i + 1)
      .find((item) => isAttached(item) && item.videoStartMs > startMs);
    if (next) {
      endMs = Math.round(next.videoStartMs);
    } else if (durationMs > 0) {
      endMs = Math.round(durationMs);
      toEnd = true;
    }
  }
  if (endMs == null) return null;
  if (durationMs > 0 && endMs > durationMs) {
    endMs = Math.round(durationMs);
    toEnd = true;
  }
  const length = endMs - startMs;
  if (length < CLIP_MIN_MS || length > CLIP_MAX_MS) return null;
  return { startMs, endMs, toEnd };
}

/** 480p, small mono audio, keyframe every second, fast start: ~60-90 KB per second. */
async function cutExerciseClip(inputPath, outputPath, startMs, endMs) {
  await runFfmpeg([
    '-hide_banner', '-loglevel', 'error', '-y',
    '-ss', (startMs / 1000).toFixed(3),
    '-to', (endMs / 1000).toFixed(3),
    '-i', inputPath,
    '-vf', "scale='min(480,iw)':-2",
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '32',
    '-pix_fmt', 'yuv420p',
    '-force_key_frames', 'expr:gte(t,n_forced*1)',
    '-c:a', 'aac', '-b:a', '32k', '-ac', '1',
    '-movflags', '+faststart',
    outputPath,
  ]);
  return outputPath;
}

/**
 * Cut and upload clips. Returns a new exercises array; exercises that got a clip
 * gain clipUrl, clipStartMs, clipEndMs and (when the range runs to the end of the
 * video) clipToEnd. Everything else is unchanged.
 */
async function storeExerciseClips(supabase, {
  sourcePath,
  durationMs,
  exercises,
  sourceUrl,
  workoutId,
}) {
  if (!supabase || !sourcePath || !fs.existsSync(sourcePath) || !Array.isArray(exercises)) {
    return exercises;
  }
  const base = `clips/${sourceKey({ sourceUrl, workoutId })}`;
  const workDir = fs.mkdtempSync(path.join('/tmp', `clips_${workoutId || 'x'}_`));
  const out = exercises.map((exercise) => ({ ...exercise }));
  let stored = 0;
  let bytes = 0;
  try {
    for (let i = 0; i < out.length; i += 1) {
      const window = exerciseClipWindow(out, i, Number(durationMs) || 0);
      if (!window) continue;
      const name = `${i}-${window.startMs}-${window.endMs}.mp4`;
      const localPath = path.join(workDir, name);
      try {
        await cutExerciseClip(sourcePath, localPath, window.startMs, window.endMs);
        const buffer = fs.readFileSync(localPath);
        const key = `${base}/${name}`;
        const { error } = await supabase.storage
          .from(WORKOUT_VIDEOS_BUCKET)
          .upload(key, buffer, { contentType: 'video/mp4', upsert: true, cacheControl: '31536000' });
        if (error) throw new Error(error.message);
        const { data } = supabase.storage.from(WORKOUT_VIDEOS_BUCKET).getPublicUrl(key);
        if (!data?.publicUrl) throw new Error('no public URL');
        out[i].clipUrl = data.publicUrl;
        out[i].clipStartMs = window.startMs;
        out[i].clipEndMs = window.endMs;
        if (window.toEnd) out[i].clipToEnd = true;
        stored += 1;
        bytes += buffer.length;
      } catch (error) {
        console.warn(`✂️ Exercise ${i} clip failed:`, error.message);
      }
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
  if (stored) {
    console.log(`✂️ Stored ${stored}/${out.length} exercise clips (${(bytes / 1024 / 1024).toFixed(2)} MB)`);
  }
  return out;
}

module.exports = {
  CLIP_MAX_MS,
  exerciseClipWindow,
  cutExerciseClip,
  storeExerciseClips,
  sourceKey,
};
