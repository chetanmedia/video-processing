/**
 * Fitness posts: videos that are about fitness (nutrition, form tips, motivation,
 * transformations…) but contain no routine to follow.
 *
 * The import ends as a "failed" job with the usual message, so older app builds
 * behave exactly as before. The workout row is marked content_kind
 * 'fitness_pending' with a title, label, summary, cover and stored video; newer
 * builds offer "Save anyway", which turns it into content_kind 'fitness_post'
 * in Uncategorized. These never count against the free import quota.
 *
 * Verdicts are cached per post (table import_verdicts) so the same video isn't
 * paid for again: a fitness post is recreated from the verdict, an unrelated
 * one is rejected before Apify. Everything here is best-effort.
 */

const NOT_WORKOUT_MESSAGE = 'This video does not appear to contain a workout';
const UNRELATED_MESSAGE = "This video doesn't contain a workout or fitness content";

function alreadyHandled(message) {
  const error = new Error(message);
  error.nonRetryable = true;
  error.alreadyHandled = true;
  return error;
}

/** Turn the import placeholder into a pending fitness post. Returns false if the columns don't exist yet. */
async function markFitnessPending(supabase, workoutId, post) {
  const updates = {
    status: 'failed',
    processing_error: NOT_WORKOUT_MESSAGE,
    content_kind: 'fitness_pending',
    fitness_label: post.label || 'Fitness',
    fitness_summary: post.summary || null,
    name: post.title || 'Fitness video',
    notes: post.caption ? String(post.caption).slice(0, 4000) : null,
    exercises: [],
    ...(post.displayUrl ? { display_url: post.displayUrl } : {}),
    ...(post.videoUrl ? { video_url: post.videoUrl } : {}),
    ...(Array.isArray(post.storedVideoUrls) && post.storedVideoUrls.length ? { stored_video_urls: post.storedVideoUrls } : {}),
  };
  const { error } = await supabase.from('workouts').update(updates).eq('id', workoutId);
  if (error) {
    console.warn('💪 Could not save fitness post (run supabase-fitness-posts.sql?):', error.message);
    return false;
  }
  return true;
}

async function markFailed(supabase, workoutId, message) {
  const { error } = await supabase
    .from('workouts')
    .update({ status: 'failed', processing_error: message })
    .eq('id', workoutId);
  if (error) console.warn('💪 Could not mark import failed:', error.message);
}

/** Give a free user their import back (fitness posts are free). */
async function refundImportQuota(supabase, userId) {
  try {
    const { data: user, error } = await supabase
      .from('users')
      .select('imports_used, sub_type')
      .eq('id', userId)
      .maybeSingle();
    if (error || !user) return;
    if (['Annual', 'Annual_Offer', 'Monthly', 'Lifetime'].includes(user.sub_type)) return;
    const used = Number(user.imports_used || 0);
    if (used <= 0) return;
    await supabase.from('users').update({ imports_used: used - 1 }).eq('id', userId).eq('imports_used', used);
    console.log(`💪 Refunded one import to ${userId} (fitness post)`);
  } catch (error) {
    console.warn('💪 Import refund failed:', error.message);
  }
}

async function notifyFitnessPost(supabase, userId, workoutId, label) {
  try {
    const { sendPushNotification, getUserPushToken } = require('./pushNotifications');
    const token = await getUserPushToken(supabase, userId);
    if (!token) return;
    await sendPushNotification(token, {
      title: 'Not a workout, but worth keeping?',
      body: `This video has no exercises to follow, but it looks like ${label ? label.toLowerCase() : 'fitness'} content. Tap to save it.`,
      data: { type: 'fitness_post_pending', workoutId, success: false },
    });
  } catch (error) {
    console.warn('💪 Fitness post notification failed:', error.message);
  }
}

async function notifyUnrelated(supabase, userId, workoutId) {
  try {
    const { sendWorkoutProcessingNotification } = require('./pushNotifications');
    await sendWorkoutProcessingNotification(supabase, userId, 'Workout', false, workoutId);
  } catch (error) {
    console.warn('💪 Notification failed:', error.message);
  }
}

async function getVerdict(supabase, sourceKey) {
  if (!sourceKey) return null;
  try {
    const { data, error } = await supabase.from('import_verdicts').select('*').eq('source_key', sourceKey).maybeSingle();
    if (error) return null;
    return data || null;
  } catch {
    return null;
  }
}

async function saveVerdict(supabase, sourceKey, verdict) {
  if (!sourceKey) return;
  try {
    const { error } = await supabase.from('import_verdicts').upsert({
      source_key: sourceKey,
      verdict: verdict.verdict,
      label: verdict.label || null,
      title: verdict.title || null,
      summary: verdict.summary || null,
      caption: verdict.caption ? String(verdict.caption).slice(0, 4000) : null,
      display_url: verdict.displayUrl || null,
      video_url: verdict.videoUrl || null,
      stored_video_urls: verdict.storedVideoUrls || [],
      updated_at: new Date().toISOString(),
    }, { onConflict: 'source_key' });
    if (error) console.warn('💪 Verdict cache save failed:', error.message);
  } catch (error) {
    console.warn('💪 Verdict cache save failed:', error.message);
  }
}

module.exports = {
  NOT_WORKOUT_MESSAGE,
  UNRELATED_MESSAGE,
  alreadyHandled,
  markFitnessPending,
  markFailed,
  refundImportQuota,
  notifyFitnessPost,
  notifyUnrelated,
  getVerdict,
  saveVerdict,
};
