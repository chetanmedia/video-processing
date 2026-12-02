/**
 * Stable identity for a social video, independent of the share link.
 *
 * Share links change on every share (TikTok vm./vt. codes, Facebook /share/r/
 * tokens, Instagram ?igsh=), but the post id inside the real URL does not:
 *
 *   tiktok:7301234567890123456     tiktok.com/@user/video/<id>
 *   instagram:C1a2B3c4D5e          instagram.com/(p|reel|reels|tv)/<shortcode>
 *   facebook:123456789012345       facebook.com/reel/<id>, /videos/<id>, watch?v=<id>
 *   youtube:dQw4w9WgXcQ            youtube.com/shorts/<id>, watch?v=<id>, youtu.be/<id>
 *
 * parseSourceKey() reads the id straight from a URL (no network).
 * resolveSourceKey() also follows short/share links (redirect headers only, a
 * few hundred ms, no Apify) until a URL with an id appears.
 */
const axios = require('axios');

const MAX_REDIRECT_HOPS = 6;
const HOP_TIMEOUT_MS = 6000;
const BROWSER_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

function decodeEntities(value) {
  return String(value || '')
    .replace(/&amp;/g, '&')
    .replace(/\\u0026/g, '&')
    .replace(/\\\//g, '/')
    .trim();
}

function safeUrl(raw) {
  try {
    return new URL(decodeEntities(raw));
  } catch {
    return null;
  }
}

function hostOf(u) {
  return u.hostname.toLowerCase().replace(/^(www|m|mobile|web|mbasic)\./, '');
}

function parseTikTok(u) {
  const host = hostOf(u);
  if (!host.endsWith('tiktok.com')) return null;
  const match = u.pathname.match(/\/(?:video|photo|v)\/(\d{8,25})/i);
  if (match) return `tiktok:${match[1]}`;
  // Embeds: tiktok.com/embed/v2/<id>, tiktok.com/embed/<id>
  const embed = u.pathname.match(/\/embed\/(?:v2\/)?(\d{8,25})/i);
  if (embed) return `tiktok:${embed[1]}`;
  const itemId = u.searchParams.get('item_id') || u.searchParams.get('share_item_id');
  if (itemId && /^\d{8,25}$/.test(itemId)) return `tiktok:${itemId}`;
  return null;
}

function parseInstagram(u) {
  const host = hostOf(u);
  if (host !== 'instagram.com' && host !== 'instagr.am') return null;
  // /p/<code>, /reel/<code>, /reels/<code>, /tv/<code>, also /<username>/reel/<code>
  const match = u.pathname.match(/\/(?:p|reel|reels|tv)\/([A-Za-z0-9_-]{5,40})/i);
  if (!match) return null;
  // /share/... tokens are not shortcodes
  if (/\/share\//i.test(u.pathname)) return null;
  return `instagram:${match[1]}`;
}

function parseFacebook(u) {
  const host = hostOf(u);
  if (!(host === 'facebook.com' || host.endsWith('.facebook.com'))) return null;
  if (/\/share\//i.test(u.pathname)) return null;
  const reel = u.pathname.match(/\/reels?\/(\d{6,25})/i);
  if (reel) return `facebook:${reel[1]}`;
  const video = u.pathname.match(/\/videos\/(?:[^/]+\/)?(\d{6,25})/i);
  if (video) return `facebook:${video[1]}`;
  const v = u.searchParams.get('v') || u.searchParams.get('video_id');
  if (v && /^\d{6,25}$/.test(v) && /\/(watch|video\.php|reel)/i.test(u.pathname)) {
    return `facebook:${v}`;
  }
  return null;
}

function parseYouTube(u) {
  const host = hostOf(u);
  if (host === 'youtu.be') {
    const id = u.pathname.split('/').filter(Boolean)[0];
    return id && /^[A-Za-z0-9_-]{6,20}$/.test(id) ? `youtube:${id}` : null;
  }
  if (!host.endsWith('youtube.com')) return null;
  const shorts = u.pathname.match(/\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{6,20})/i);
  if (shorts) return `youtube:${shorts[1]}`;
  const v = u.searchParams.get('v');
  return v && /^[A-Za-z0-9_-]{6,20}$/.test(v) ? `youtube:${v}` : null;
}

/** Login/consent walls carry the real target in a query param. */
function nestedTargets(u) {
  const out = [];
  for (const key of ['next', 'u', 'url', 'redirect', 'redirect_url', 'continue']) {
    const value = u.searchParams.get(key);
    if (value && /^https?:/i.test(value)) out.push(value);
  }
  return out;
}

/** Stable key from the URL alone, or null (short/share links need resolveSourceKey). */
function parseSourceKey(raw) {
  const u = safeUrl(raw);
  if (!u || !/^https?:$/.test(u.protocol)) return null;
  const direct = parseTikTok(u) || parseInstagram(u) || parseFacebook(u) || parseYouTube(u);
  if (direct) return direct;
  for (const nested of nestedTargets(u)) {
    const key = parseSourceKey(nested);
    if (key) return key;
  }
  return null;
}

function isSupportedHost(raw) {
  const u = safeUrl(raw);
  if (!u) return false;
  const host = hostOf(u);
  return (
    host.endsWith('tiktok.com') ||
    host === 'instagram.com' ||
    host === 'instagr.am' ||
    host === 'facebook.com' ||
    host.endsWith('.facebook.com') ||
    host === 'fb.watch' ||
    host.endsWith('youtube.com') ||
    host === 'youtu.be'
  );
}

function keyFromHtml(html) {
  if (!html) return null;
  const patterns = [
    /<meta[^>]+property=["']og:url["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:url["']/i,
    /<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i,
  ];
  for (const pattern of patterns) {
    const match = html.match(pattern);
    const key = match?.[1] ? parseSourceKey(decodeEntities(match[1])) : null;
    if (key) return key;
  }
  return null;
}

/**
 * Follow redirects one hop at a time and stop as soon as a URL carries an id.
 * Never throws: returns null when the link can't be resolved.
 */
async function resolveSourceKey(raw, { http = axios } = {}) {
  const immediate = parseSourceKey(raw);
  if (immediate) return immediate;
  if (!isSupportedHost(raw)) return null;

  let current = decodeEntities(raw);
  for (let hop = 0; hop < MAX_REDIRECT_HOPS; hop += 1) {
    let response;
    try {
      response = await http.get(current, {
        maxRedirects: 0,
        timeout: HOP_TIMEOUT_MS,
        responseType: 'text',
        headers: {
          'User-Agent': BROWSER_UA,
          Accept: 'text/html,application/xhtml+xml',
          'Accept-Language': 'en-US,en;q=0.9',
        },
        validateStatus: (status) => status >= 200 && status < 400,
      });
    } catch (error) {
      console.warn(`🔑 Source key: could not follow ${current}: ${error.message}`);
      return null;
    }

    const location = response.headers?.location;
    if (response.status >= 300 && location) {
      const next = new URL(location, current).toString();
      const key = parseSourceKey(next);
      if (key) return key;
      current = next;
      continue;
    }

    // Final page: Facebook/Instagram share pages expose the real post in og:url.
    const html = typeof response.data === 'string' ? response.data : '';
    return keyFromHtml(html);
  }
  return null;
}

module.exports = {
  parseSourceKey,
  resolveSourceKey,
};
