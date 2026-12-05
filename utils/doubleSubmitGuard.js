/**
 * One share can reach the app twice (iOS share extension delivering the link
 * twice, or share + clipboard), which used to create two identical workouts.
 * If the same user already started importing the same link in the last few
 * minutes, the newer request is refused; the older one carries on. The app
 * deletes the refused placeholder, so only one card remains. No quota is used.
 */
const { parseSourceKey } = require('./sourceKey');

const WINDOW_MS = 5 * 60 * 1000;

function idNumber(id) {
  const n = Number(id);
  return Number.isFinite(n) ? n : null;
}

/** Returns the earlier duplicate workout, or null. Never throws. */
async function findRecentDuplicate(supabase, { userId, workoutId, url }) {
  try {
    const since = new Date(Date.now() - WINDOW_MS).toISOString();
    const { data, error } = await supabase
      .from('workouts')
      .select('id, url, source_key, status, imported_at')
      .eq('local_user_id', userId)
      .neq('id', String(workoutId))
      .gte('imported_at', since)
      .neq('status', 'failed')
      .limit(50);
    if (error || !data?.length) return null;

    const key = parseSourceKey(url);
    const sameVideo = (row) =>
      (row.url && row.url.trim() === String(url).trim()) ||
      (key && (row.source_key === key || parseSourceKey(row.url) === key));

    // Only an OLDER import blocks this one, so two simultaneous requests can't block each other.
    const mine = idNumber(workoutId);
    return data.find((row) => {
      if (!sameVideo(row)) return false;
      const other = idNumber(row.id);
      if (mine !== null && other !== null) return other < mine;
      return Date.parse(row.imported_at || '') <= Date.now();
    }) || null;
  } catch (error) {
    console.warn('🔂 Duplicate-submit check skipped:', error.message);
    return null;
  }
}

module.exports = { findRecentDuplicate };
