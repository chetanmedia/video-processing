/**
 * Per-account "you already imported this" check.
 *
 * For the accounts listed in DUPLICATE_IMPORT_CHECK_EMAILS (comma-separated env
 * var; defaults to julia.roberts.fitsaver@gmail.com), an import is refused when
 * this user imported the same post before (matched by its stable source key, so
 * any share link of the same video counts), even if they deleted that workout:
 * successful imports are recorded permanently in import_history.
 * Everyone else is unaffected. Best-effort: any error lets the import through.
 */
const { resolveSourceKey } = require('./sourceKey');

const DEFAULT_EMAILS = 'julia.roberts.fitsaver@gmail.com';
const ALREADY_IMPORTED_MESSAGE = 'This workout has been imported by you previously.';

function checkedEmails() {
  return new Set(
    String(process.env.DUPLICATE_IMPORT_CHECK_EMAILS || DEFAULT_EMAILS)
      .split(',')
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean),
  );
}

/** True when this user's account is on the duplicate-check list. */
async function isCheckedUser(supabase, userId) {
  if (!userId) return false;
  try {
    const { data: user } = await supabase.from('users').select('email').eq('id', userId).maybeSingle();
    const email = String(user?.email || '').trim().toLowerCase();
    return Boolean(email) && checkedEmails().has(email);
  } catch {
    return false;
  }
}

/** Returns the user's earlier workout for this post, or null. */
async function findOwnPreviousImport(supabase, { userId, url, excludeWorkoutId }) {
  try {
    if (!(await isCheckedUser(supabase, userId))) return null;

    const sourceKey = await resolveSourceKey(url);
    if (!sourceKey) return null;

    // Permanent history: still there after the workout was deleted.
    const { data: history, error: historyError } = await supabase
      .from('import_history')
      .select('source_key, last_imported_at')
      .eq('user_id', userId)
      .eq('source_key', sourceKey)
      .maybeSingle();
    if (!historyError && history) {
      return { id: null, sourceKey, importedAt: history.last_imported_at };
    }

    // Fallback (e.g. before the history table exists): a workout they still have.
    const { data: own } = await supabase
      .from('workouts')
      .select('id, name, status')
      .eq('local_user_id', userId)
      .eq('source_key', sourceKey)
      .neq('id', String(excludeWorkoutId || ''))
      .neq('status', 'failed')
      .limit(1);
    return own?.[0] ? { ...own[0], sourceKey } : null;
  } catch (error) {
    console.warn('🔁 Duplicate import check skipped:', error.message);
    return null;
  }
}

module.exports = { findOwnPreviousImport, isCheckedUser, ALREADY_IMPORTED_MESSAGE };
