const fetch = require('node-fetch');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const { promisify } = require('util');

const execPromise = promisify(exec);
const unlink = promisify(fs.unlink);

const WORKOUT_IMAGES_BUCKET = 'workout-images';

function isPermanentWorkoutImageUrl(imageUrl) {
  if (!imageUrl) {
    return false;
  }

  return (
    String(imageUrl).includes('supabase.co/storage') ||
    String(imageUrl).includes('supabase.storage') ||
    String(imageUrl).includes('/storage/v1/object/public/workout-images/') ||
    String(imageUrl).includes('/storage/v1/object/sign/workout-images/')
  );
}

function refererForImageUrl(imageUrl, source) {
  const url = String(imageUrl || '');
  if (source === 'Instagram' || url.includes('cdninstagram') || url.includes('instagram.com') || url.includes('fbcdn.net')) {
    return 'https://www.instagram.com/';
  }
  if (source === 'TikTok' || url.includes('tiktok')) {
    return 'https://www.tiktok.com/';
  }
  if (source === 'Facebook' || url.includes('facebook.com') || url.includes('fb.watch')) {
    return 'https://www.facebook.com/';
  }
  return '';
}

async function persistRemoteWorkoutImage(supabase, imageUrl, {
  userId,
  workoutId,
  name = 'cover',
  source,
}) {
  if (!imageUrl || isPermanentWorkoutImageUrl(imageUrl) || String(imageUrl).startsWith('data:image')) {
    return isPermanentWorkoutImageUrl(imageUrl) ? imageUrl : null;
  }

  try {
    const headers = {
      'User-Agent':
        'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1',
      Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
    };
    const referer = refererForImageUrl(imageUrl, source);
    if (referer) {
      headers.Referer = referer;
      headers.Origin = referer.replace(/\/$/, '');
    }

    const response = await fetch(imageUrl, { headers, timeout: 20000 });
    if (!response.ok) {
      console.warn(`⚠️ Cover download failed (${response.status})`);
      return null;
    }

    const buffer = await response.buffer();
    if (!buffer?.length) {
      return null;
    }

    const contentType = String(response.headers.get('content-type') || 'image/jpeg').split(';')[0];
    return uploadWorkoutImageBuffer(supabase, {
      buffer,
      contentType: contentType.startsWith('image/') ? contentType : 'image/jpeg',
      userId,
      workoutId,
      name,
    });
  } catch (error) {
    console.warn('⚠️ Could not persist remote workout cover:', error.message);
    return null;
  }
}

function dataUrlToBuffer(dataUrl) {
  const match = String(dataUrl || '').match(/^data:(image\/[a-zA-Z0+.-]+);base64,(.+)$/);
  if (!match) {
    return null;
  }

  return {
    contentType: match[1],
    buffer: Buffer.from(match[2], 'base64'),
  };
}

function extensionForContentType(contentType) {
  if (contentType.includes('png')) return 'png';
  if (contentType.includes('webp')) return 'webp';
  return 'jpg';
}

async function uploadWorkoutImageBuffer(supabase, {
  buffer,
  contentType,
  userId,
  workoutId,
  name,
}) {
  if (!buffer || !userId || !workoutId || !name) {
    return null;
  }

  const extension = extensionForContentType(contentType || 'image/jpeg');
  const storagePath = `workouts/${userId}/${workoutId}_${name}.${extension}`;

  const { error } = await supabase.storage
    .from(WORKOUT_IMAGES_BUCKET)
    .upload(storagePath, buffer, {
      contentType: contentType || 'image/jpeg',
      upsert: true,
    });

  if (error) {
    console.warn('⚠️ Workout image upload failed:', error.message);
    return null;
  }

  const { data } = supabase.storage.from(WORKOUT_IMAGES_BUCKET).getPublicUrl(storagePath);
  return data?.publicUrl || null;
}

async function persistCoverFromLocalVideo(supabase, videoPath, {
  userId,
  workoutId,
  name = 'cover',
}) {
  if (!videoPath || !fs.existsSync(videoPath) || !userId || !workoutId) {
    return null;
  }

  const outPath = path.join('/tmp', `cover_${workoutId}_${Date.now()}.jpg`);
  try {
    await execPromise(
      `ffmpeg -y -ss 0.4 -i "${videoPath}" -frames:v 1 -q:v 2 "${outPath}"`,
      { timeout: 30000 },
    );
    if (!fs.existsSync(outPath)) {
      return null;
    }
    const buffer = fs.readFileSync(outPath);
    await unlink(outPath).catch(() => {});
    if (!buffer?.length) {
      return null;
    }
    return uploadWorkoutImageBuffer(supabase, {
      buffer,
      contentType: 'image/jpeg',
      userId,
      workoutId,
      name,
    });
  } catch (error) {
    await unlink(outPath).catch(() => {});
    console.warn('⚠️ Could not extract cover from local video:', error.message);
    return null;
  }
}

async function uploadWorkoutImageDataUrl(supabase, dataUrl, params) {
  const parsed = dataUrlToBuffer(dataUrl);
  if (!parsed) {
    return null;
  }

  return uploadWorkoutImageBuffer(supabase, {
    buffer: parsed.buffer,
    contentType: parsed.contentType,
    ...params,
  });
}

module.exports = {
  WORKOUT_IMAGES_BUCKET,
  dataUrlToBuffer,
  isPermanentWorkoutImageUrl,
  persistCoverFromLocalVideo,
  persistRemoteWorkoutImage,
  uploadWorkoutImageBuffer,
  uploadWorkoutImageDataUrl,
};
