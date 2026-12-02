#!/usr/bin/env node
/**
 * Checks every outside service an import depends on, using Railway's own variables:
 *   railway run node scripts/diagnose.js
 * Prints OK / FAIL per service. Never prints key values.
 */
require('dotenv').config();
const axios = require('axios');
const { createClient } = require('@supabase/supabase-js');

const ok = (name, detail = '') => console.log(`✅ ${name}${detail ? ' — ' + detail : ''}`);
const bad = (name, detail) => console.log(`❌ ${name} — ${detail}`);
const errText = (e) => e.response ? `HTTP ${e.response.status} ${JSON.stringify(e.response.data).slice(0, 220)}` : e.message;

function keyRole(k) {
  if (!k) return 'missing';
  if (k.startsWith('sb_secret_')) return 'secret';
  if (k.startsWith('sb_publishable_')) return 'publishable';
  try { const p = JSON.parse(Buffer.from(k.split('.')[1], 'base64')); return `${p.role} (project ${p.ref})`; } catch { return 'unreadable'; }
}

(async () => {
  const url = process.env.SUPABASE_URL || '';
  console.log(`Supabase URL project: ${url.replace(/^https?:\/\//, '').split('.')[0] || 'missing'} · key: ${keyRole(process.env.SUPABASE_SERVICE_ROLE_KEY)}`);

  // 1. Supabase read + write path the importer uses
  try {
    const sb = createClient(url, process.env.SUPABASE_SERVICE_ROLE_KEY);
    const { data, error } = await sb.from('workouts').select('id, status, processing_error, imported_at').order('imported_at', { ascending: false }).limit(8);
    if (error) bad('Supabase read', error.message);
    else {
      ok('Supabase read', `${data.length} recent workouts visible`);
      for (const w of data) console.log(`     ${w.imported_at?.slice(0, 16)}  ${w.status || '-'}  ${(w.processing_error || '').slice(0, 120)}`);
    }
    const { error: userErr } = await sb.from('users').select('id').limit(1);
    if (userErr) bad('Supabase users table', userErr.message); else ok('Supabase users table');
  } catch (e) { bad('Supabase', e.message); }

  // 2. Apify (all TikTok / Instagram / Facebook extraction)
  const apify = process.env.APIFY_TOKEN;
  if (!apify) bad('Apify', 'APIFY_TOKEN missing');
  else {
    try {
      const me = await axios.get('https://api.apify.com/v2/users/me', { params: { token: apify }, timeout: 15000 });
      ok('Apify token', `account ${me.data?.data?.username || '?'}, plan ${me.data?.data?.plan?.id || '?'}`);
      try {
        const lim = await axios.get('https://api.apify.com/v2/users/me/limits', { params: { token: apify }, timeout: 15000 });
        const d = lim.data?.data || {};
        const used = d.current?.monthlyUsageUsd, max = d.limits?.maxMonthlyUsageUsd;
        const line = `monthly usage $${used ?? '?'} of $${max ?? '?'}`;
        if (used != null && max != null && used >= max) bad('Apify credit', `${line} — LIMIT REACHED`); else ok('Apify credit', line);
      } catch (e) { bad('Apify limits', errText(e)); }
    } catch (e) { bad('Apify token', errText(e)); }
  }

  // 3. OpenAI (workout check + parsing)
  const openai = process.env.OPENAI_API_KEY;
  if (!openai) bad('OpenAI', 'OPENAI_API_KEY missing');
  else {
    try {
      await axios.post('https://api.openai.com/v1/chat/completions',
        { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'Reply OK' }], max_tokens: 3 },
        { headers: { Authorization: `Bearer ${openai}` }, timeout: 20000 });
      ok('OpenAI', 'test completion worked');
    } catch (e) { bad('OpenAI', errText(e)); }
  }

  // 4. Gemini (video analysis)
  const gemini = process.env.GEMINI_API_KEY;
  if (!gemini) console.log('⚪ Gemini — GEMINI_API_KEY not set (video analysis off)');
  else {
    try {
      await axios.get('https://generativelanguage.googleapis.com/v1beta/models', { params: { key: gemini }, timeout: 15000 });
      ok('Gemini key');
    } catch (e) { bad('Gemini key', errText(e)); }
  }
  console.log('\n(Redis is internal to Railway and can only be checked in the Railway logs.)');
})();
