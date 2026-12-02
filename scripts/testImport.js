#!/usr/bin/env node
/**
 * Reproduce exactly what the app does on import, for the account that owns a given workout:
 *   railway run node scripts/testImport.js
 * 1. finds your account from your recent "@cbrownxxxx" TikTok import
 * 2. saves an import placeholder like the app does
 * 3. calls the live /api/process-import and prints the server's real answer
 */
require('dotenv').config();
const axios = require('axios');
const { createClient } = require('@supabase/supabase-js');

const API = 'https://video-processing-production.up.railway.app';
const TEST_URL = process.argv[2] || 'https://www.instagram.com/reel/Dd1Io8CxVwo/';

(async () => {
  const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

  const { data: mine, error: findErr } = await sb.from('workouts')
    .select('id, local_user_id, url').ilike('url', '%cbrownxxxx%').order('imported_at', { ascending: false }).limit(1);
  if (findErr || !mine?.length) { console.log('Could not find your account:', findErr?.message || 'no row'); return; }
  const userId = mine[0].local_user_id;
  console.log('Your user id:', userId);

  const id = String(Date.now());
  const { error: insErr } = await sb.from('workouts').insert({
    id, local_user_id: userId, name: 'Diagnostic import', source: 'Instagram', url: TEST_URL,
    status: 'processing', exercises: [{ name: 'Processing...check back later', reps: '', sets: '', notes: '' }],
    imported_at: new Date().toISOString(),
  });
  console.log(insErr ? `❌ Placeholder insert failed: ${insErr.message}` : `✅ Placeholder saved (${id})`);

  const { data: seen, error: seeErr } = await sb.from('workouts').select('id').eq('id', id).eq('local_user_id', userId).maybeSingle();
  console.log(seeErr ? `❌ Placeholder read-back failed: ${seeErr.message}` : seen ? '✅ Placeholder visible with the server key' : '❌ Placeholder NOT visible with the server key');

  try {
    const res = await axios.post(`${API}/api/process-import`,
      { workoutId: id, userId, url: TEST_URL, source: 'Instagram', consumeQuota: false },
      { timeout: 30000, validateStatus: () => true });
    console.log(`Server answered HTTP ${res.status}:`, JSON.stringify(res.data));
    if (res.status >= 400) await sb.from('workouts').delete().eq('id', id);
    else console.log('→ Import queued; it will appear in your app as "Diagnostic import" when done (delete it after).');
  } catch (e) {
    console.log('❌ Could not reach the server:', e.message);
    await sb.from('workouts').delete().eq('id', id);
  }
})();
