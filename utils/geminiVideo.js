const fs = require('fs');
const fetch = require('node-fetch');

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com';
const DEFAULT_MODEL = 'gemini-3.8-flash';
// Reels often switch movement every few seconds; at 2 fps segments get merged.
const DEFAULT_VIDEO_FPS = 4;
const DEFAULT_FALLBACK_MODELS = 'gemini-3.5-flash-lite';
const BUSY_RETRY_DELAY_MS = 1500;
const DEFAULT_GENERATE_TIMEOUT_MS = 60000;
// Busy models can hang instead of returning 503, so give the primary model a
// short window when a fallback is available.
const DEFAULT_PRIMARY_TIMEOUT_MS = 25000;
const FILE_ACTIVE_TIMEOUT_MS = 60000;
const FILE_POLL_INTERVAL_MS = 1000;
// Gemini rejects inline requests over ~20 MB; base64 adds a third.
const MAX_INLINE_VIDEO_BYTES = 14 * 1024 * 1024;

async function fetchWithTimeout(url, options, timeoutMs, label) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (error) {
    if (error.name === 'AbortError') {
      throw new Error(`${label} timed out after ${Math.round(timeoutMs / 1000)}s`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function getGeminiConfig() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return null;
  }
  const fps = Number(process.env.GEMINI_VIDEO_FPS);
  const timeoutMs = Number(process.env.GEMINI_TIMEOUT_MS);
  const primaryTimeoutMs = Number(process.env.GEMINI_PRIMARY_TIMEOUT_MS);
  const fallbackModels = (process.env.GEMINI_FALLBACK_MODELS ?? DEFAULT_FALLBACK_MODELS)
    .split(',')
    .map((model) => model.trim())
    .filter(Boolean);
  const primaryModel = process.env.GEMINI_MODEL || DEFAULT_MODEL;
  return {
    apiKey,
    models: [...new Set([primaryModel, ...fallbackModels])],
    fps: Number.isFinite(fps) && fps > 0 ? fps : DEFAULT_VIDEO_FPS,
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_GENERATE_TIMEOUT_MS,
    primaryTimeoutMs: Number.isFinite(primaryTimeoutMs) && primaryTimeoutMs > 0
      ? primaryTimeoutMs
      : DEFAULT_PRIMARY_TIMEOUT_MS,
    thinkingLevel: process.env.GEMINI_THINKING_LEVEL || 'low',
  };
}

function isGeminiVideoEnabled() {
  return Boolean(getGeminiConfig());
}

async function readGeminiError(response) {
  const body = await response.text().catch(() => '');
  try {
    return JSON.parse(body)?.error?.message || body || response.statusText;
  } catch {
    return body || response.statusText;
  }
}

async function uploadVideoFile(apiKey, videoPath, mimeType) {
  const size = fs.statSync(videoPath).size;
  const start = await fetchWithTimeout(`${GEMINI_API_BASE}/upload/v1beta/files`, {
    method: 'POST',
    headers: {
      'x-goog-api-key': apiKey,
      'X-Goog-Upload-Protocol': 'resumable',
      'X-Goog-Upload-Command': 'start',
      'X-Goog-Upload-Header-Content-Length': String(size),
      'X-Goog-Upload-Header-Content-Type': mimeType,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ file: { display_name: `fitsaver-${Date.now()}` } }),
  }, 30000, 'Gemini upload start');
  if (!start.ok) {
    throw new Error(`Gemini upload start failed (${start.status}): ${await readGeminiError(start)}`);
  }

  const uploadUrl = start.headers.get('x-goog-upload-url');
  if (!uploadUrl) {
    throw new Error('Gemini upload start did not return an upload URL');
  }

  const upload = await fetchWithTimeout(uploadUrl, {
    method: 'POST',
    headers: {
      'Content-Length': String(size),
      'X-Goog-Upload-Offset': '0',
      'X-Goog-Upload-Command': 'upload, finalize',
    },
    body: fs.createReadStream(videoPath),
  }, 60000, 'Gemini upload');
  if (!upload.ok) {
    throw new Error(`Gemini upload failed (${upload.status}): ${await readGeminiError(upload)}`);
  }

  const { file } = await upload.json();
  if (!file?.name) {
    throw new Error('Gemini upload did not return a file');
  }
  return file;
}

async function waitForFileActive(apiKey, file) {
  const deadline = Date.now() + FILE_ACTIVE_TIMEOUT_MS;
  let current = file;
  while (current.state === 'PROCESSING') {
    if (Date.now() > deadline) {
      throw new Error('Gemini video file did not finish processing in time');
    }
    await new Promise((resolve) => setTimeout(resolve, FILE_POLL_INTERVAL_MS));
    const response = await fetch(`${GEMINI_API_BASE}/v1beta/${current.name}`, {
      headers: { 'x-goog-api-key': apiKey },
    });
    if (!response.ok) {
      throw new Error(`Gemini file status failed (${response.status}): ${await readGeminiError(response)}`);
    }
    current = await response.json();
  }
  if (current.state !== 'ACTIVE') {
    throw new Error(`Gemini video file is ${current.state || 'unavailable'}`);
  }
  return current;
}

async function deleteFile(apiKey, fileName) {
  try {
    await fetch(`${GEMINI_API_BASE}/v1beta/${fileName}`, {
      method: 'DELETE',
      headers: { 'x-goog-api-key': apiKey },
    });
  } catch (error) {
    console.warn(`⚠️ Could not delete Gemini file ${fileName}:`, error.message);
  }
}

const ROUTINE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    isWorkout: { type: 'BOOLEAN' },
    contentType: { type: 'STRING', enum: ['workout', 'fitness', 'unrelated'] },
    fitnessLabel: { type: 'STRING' },
    summary: { type: 'STRING' },
    name: { type: 'STRING' },
    duration: { type: 'STRING' },
    difficulty: { type: 'STRING', enum: ['Beginner', 'Intermediate', 'Advanced'] },
    notes: { type: 'STRING' },
    exercises: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          name: { type: 'STRING' },
          startSec: { type: 'NUMBER' },
          endSec: { type: 'NUMBER' },
          reps: { type: 'STRING' },
          sets: { type: 'STRING' },
          sides: { type: 'STRING' },
          instructions: { type: 'STRING' },
          cues: { type: 'ARRAY', items: { type: 'STRING' } },
        },
        required: ['name', 'startSec', 'endSec', 'reps'],
      },
    },
  },
  required: ['isWorkout', 'name', 'exercises'],
};

function buildRoutinePrompt(caption) {
  const cleanedCaption = String(caption || '')
    .replace(/FITSAVER_EXTRACT_FROM_VIDEO/g, '')
    .trim();

  return `You are turning a short-form workout video (Instagram Reel, TikTok, or Facebook video) into a follow-along routine.
Watch the whole video, including motion, on-screen text, and spoken audio. Use the caption as extra context.

CAPTION:
${cleanedCaption || '(none)'}

Rules:
- List every distinct movement in the order it is performed, with startSec and endSec (seconds from the start of this video) for the segment where it is demonstrated.
- Start a new movement every time the motion pattern changes, even when the person stays in the same position with the same props or there is no cut. Short reels often switch movement every 2-5 seconds, so a 15-60 second reel usually has several movements.
- Name each movement precisely by what the person is actually doing, including position and equipment (e.g. "Seated flutter kicks", "Dumbbell Romanian deadlift"). Prefer the creator's on-screen or spoken name when given.
- If a movement is done on each side, set sides to "both sides" (or "left"/"right"). Otherwise leave sides empty.
- reps: only the reps or time the creator states on screen, in audio, or in the caption, written like "12 reps" or "30 seconds". If nothing is stated, return an empty string. Never guess numbers.
- sets: only if stated for that movement. Put whole-workout rounds or rest periods in notes.
- If the video shows the same circuit repeated, list each movement once (first occurrence) and describe the repeats in notes.
- instructions: one short sentence on how to perform it. cues: up to 3 short form cues.
- Do not include intros, outros, talking segments, or transitions as movements.
- If the video is not a workout or exercise demonstration, set isWorkout to false and return no exercises.
- contentType: "workout" when it demonstrates exercises to follow; "fitness" when it is about fitness, training, nutrition, mobility, recovery, gym life, motivation or a body transformation but has no routine to follow; "unrelated" for anything else.
- When contentType is "fitness": fitnessLabel is 1-2 words for the kind of content (e.g. "Nutrition", "Form tips", "Motivation", "Transformation", "Gym vlog", "Mobility", "Recovery", "Training advice"); name is a short descriptive title (max 6 words); summary is 1-2 plain sentences on what the video covers and the key takeaway.`;
}

async function generateRoutine(config, model, timeoutMs, videoPart, caption) {
  const response = await fetchWithTimeout(
    `${GEMINI_API_BASE}/v1beta/models/${model}:generateContent`,
    {
      method: 'POST',
      headers: {
        'x-goog-api-key': config.apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        contents: [{
          role: 'user',
          parts: [
            { ...videoPart, video_metadata: { fps: config.fps } },
            { text: buildRoutinePrompt(caption) },
          ],
        }],
        generationConfig: {
          temperature: 0.2,
          responseMimeType: 'application/json',
          responseSchema: ROUTINE_SCHEMA,
          ...(config.thinkingLevel !== 'default'
            ? { thinkingConfig: { thinkingLevel: config.thinkingLevel } }
            : {}),
        },
      }),
    },
    timeoutMs,
    `Gemini ${model}`,
  );

  if (!response.ok) {
    throw new Error(`Gemini ${model} failed (${response.status}): ${await readGeminiError(response)}`);
  }

  const data = await response.json();
  const usage = data.usageMetadata;
  if (usage) {
    console.log(
      `🧾 Gemini ${model} tokens — input: ${usage.promptTokenCount || 0}, `
      + `output: ${usage.candidatesTokenCount || 0}, thinking: ${usage.thoughtsTokenCount || 0}`,
    );
  }
  const text = (data.candidates?.[0]?.content?.parts || [])
    .map((part) => part.text || '')
    .join('')
    .trim();
  if (!text) {
    const reason = data.candidates?.[0]?.finishReason || data.promptFeedback?.blockReason || 'empty response';
    throw new Error(`Gemini returned no routine (${reason})`);
  }
  return JSON.parse(text);
}

async function generateRoutineWithFallback(config, videoPart, caption) {
  let lastError = null;
  for (let index = 0; index < config.models.length; index += 1) {
    const model = config.models[index];
    const hasFallback = index < config.models.length - 1;
    const timeoutMs = hasFallback
      ? Math.min(config.primaryTimeoutMs, config.timeoutMs)
      : config.timeoutMs;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const started = Date.now();
      try {
        const routine = await generateRoutine(config, model, timeoutMs, videoPart, caption);
        console.log(`🎥 Gemini ${model} responded in ${((Date.now() - started) / 1000).toFixed(1)}s`);
        return routine;
      } catch (error) {
        lastError = error;
        const busy = /\((429|503)\)/.test(error.message);
        if (busy && attempt === 1) {
          console.warn(`⚠️ ${error.message} — retrying ${model}`);
          await new Promise((resolve) => setTimeout(resolve, BUSY_RETRY_DELAY_MS));
          continue;
        }
        console.warn(
          `⚠️ ${error.message}${hasFallback ? ` — trying ${config.models[index + 1]}` : ''}`,
        );
        break;
      }
    }
  }
  throw lastError;
}

function toMs(seconds) {
  const value = Number(seconds);
  return Number.isFinite(value) && value >= 0 ? Math.round(value * 1000) : null;
}

function buildExerciseNotes(exercise) {
  const parts = [];
  if (exercise.sides) parts.push(`Sides: ${exercise.sides}`);
  if (exercise.instructions) parts.push(exercise.instructions);
  const cues = Array.isArray(exercise.cues) ? exercise.cues.filter(Boolean) : [];
  if (cues.length) parts.push(`Cues: ${cues.join('; ')}`);
  return parts.join('\n');
}

function toWorkoutExercises(routineExercises, videoDurationMs) {
  if (!Array.isArray(routineExercises)) {
    return [];
  }

  return routineExercises
    .map((exercise) => {
      const name = String(exercise?.name || '').trim();
      if (!name) return null;

      let videoStartMs = toMs(exercise.startSec);
      let videoEndMs = toMs(exercise.endSec);
      if (videoDurationMs > 0) {
        if (videoStartMs != null) videoStartMs = Math.min(videoStartMs, videoDurationMs);
        if (videoEndMs != null) videoEndMs = Math.min(videoEndMs, videoDurationMs);
      }
      const hasRange = videoStartMs != null && videoEndMs != null && videoEndMs > videoStartMs;

      const reps = String(exercise.reps || '').trim();
      const sets = String(exercise.sets || '').trim();
      const notes = buildExerciseNotes(exercise);

      return {
        name,
        reps: reps || 'Freeflow',
        ...(sets ? { sets } : {}),
        ...(notes ? { notes } : {}),
        ...(videoStartMs != null
          ? {
              videoStartMs,
              ...(hasRange ? { videoEndMs } : {}),
              videoMarkerAttached: true,
            }
          : {}),
      };
    })
    .filter(Boolean);
}

/**
 * Send a local workout video to Gemini and return a routine in FitSaver's
 * workout shape, with per-exercise video timestamps.
 */
async function analyzeWorkoutVideo({ videoPath, caption, videoDurationMs = 0, mimeType = 'video/mp4' }) {
  const config = getGeminiConfig();
  if (!config) {
    throw new Error('GEMINI_API_KEY is not configured on the server');
  }

  const size = fs.statSync(videoPath).size;
  let uploaded = null;
  try {
    let videoPart;
    if (size <= MAX_INLINE_VIDEO_BYTES) {
      videoPart = {
        inline_data: { mime_type: mimeType, data: fs.readFileSync(videoPath).toString('base64') },
      };
    } else {
      uploaded = await uploadVideoFile(config.apiKey, videoPath, mimeType);
      const file = await waitForFileActive(config.apiKey, uploaded);
      videoPart = { file_data: { mime_type: file.mimeType, file_uri: file.uri } };
    }

    console.log(
      `🎥 Gemini analyzing ${(size / 1024 / 1024).toFixed(1)} MB `
      + `${uploaded ? 'uploaded' : 'inline'} video at ${config.fps} fps (${config.models.join(' → ')})`,
    );
    const routine = await generateRoutineWithFallback(config, videoPart, caption);

    if (routine?.isWorkout === false) {
      const contentType = routine?.contentType === 'fitness' ? 'fitness' : 'unrelated';
      return {
        isWorkout: false,
        contentType,
        fitnessLabel: contentType === 'fitness' ? String(routine?.fitnessLabel || 'Fitness').trim().slice(0, 30) : '',
        name: String(routine?.name || '').trim().slice(0, 80),
        summary: String(routine?.summary || '').trim().slice(0, 600),
        exercises: [],
      };
    }

    return {
      isWorkout: true,
      name: String(routine?.name || '').trim() || 'Imported Workout',
      duration: routine?.duration || '',
      difficulty: routine?.difficulty || '',
      notes: routine?.notes || '',
      exercises: toWorkoutExercises(routine?.exercises, videoDurationMs),
    };
  } finally {
    if (uploaded) {
      await deleteFile(config.apiKey, uploaded.name);
    }
  }
}

module.exports = {
  analyzeWorkoutVideo,
  isGeminiVideoEnabled,
};
