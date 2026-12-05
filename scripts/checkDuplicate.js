#!/usr/bin/env node
/**
 * Why isn't the "imported by you previously" check firing?
 *   railway run node scripts/checkDuplicate.js "<video link she imported>"
 * Never prints keys. Read-only.
 */
require('dotenv').config();
const { createClient } = require('@supabase/supabase-js');
const { resolveSourceKey } = require('../utils/sourceKey');
const { findOwnPreviousImport, isCheckedUser } = require('../utils/duplicateImportCheck');

(async () => {
  const url = process.argv[2];
  const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
  console.log('DUPLICATE_IMPORT_CHECK_EMAILS on Railway:', process.env.DUPLICATE_IMPORT_CHECK_EMAILS || '(not set → julia.roberts.fitsaver@gmail.com)');

  const { data: users, error } = await sb.from('users').select('id, email').or('email.ilike.%julia%,email.ilike.%roberts%');
  if (error) { console.log('users lookup failed:', error.message); return; }
  console.log(`\nAccounts matching julia/roberts: ${users.length}`);
  for (const u of users) {
    const checked = await isCheckedUser(sb, u.id);
    const { count: total } = await sb.from('workouts').select('id', { count: 'exact', head: true }).eq('local_user_id', u.id);
    const { count: keyed } = await sb.from('workouts').select('id', { count: 'exact', head: true }).eq('local_user_id', u.id).not('source_key', 'is', null);
    const { count: hist, error: hErr } = await sb.from('import_history').select('source_key', { count: 'exact', head: true }).eq('user_id', u.id);
    console.log(`  ${u.id}  email="${u.email}"  checked=${checked}  workouts=${total}  with_post_id=${keyed}  history=${hErr ? 'table missing: ' + hErr.message : hist}`);
  }

  if (url) {
    const key = await resolveSourceKey(url);
    console.log(`\nLink → post id: ${key || '(could not resolve)'}`);
    for (const u of users) {
      const { data: rows } = await sb.from('workouts').select('id, status, source_key, url').eq('local_user_id', u.id).ilike('url', `%${(key || '').split(':')[1] || 'zzzz'}%`).limit(5);
      console.log(`  ${u.id}: workouts with this video in the link: ${rows?.length || 0}`, (rows || []).map((r) => `${r.id}:${r.status}:${r.source_key || 'NO KEY'}`).join(' '));
      const previous = await findOwnPreviousImport(sb, { userId: u.id, url, excludeWorkoutId: 'diagnostic' });
      console.log(`  → check result for ${u.id}: ${previous ? 'WOULD BLOCK ✔' : 'would allow'}`);
    }
  }
})();
