// Tools Jarvis can use on the phone. Each tool: { name, description, parameters, run(args, ctx) }.
// ctx = { settings, ui: { card(title, detail, actions) }, speak(text), notify(title, body), signal }

import { askOpenJarvis, openJarvisAvailable, groundedSearch } from './llm.js';
import { NATIVE, nativeSync, nativeFetch } from './native.js';

const nativeOnly = () => !!NATIVE;

const S = (description, extra = {}) => ({ type: 'string', description, ...extra });
const N = (description) => ({ type: 'number', description });
const B = (description) => ({ type: 'boolean', description });
const obj = (properties, required = []) => ({ type: 'object', properties, required });

// ---------------------------------------------------------------- storage

const store = {
  get(key, fallback) {
    try { const v = localStorage.getItem(`jarvis.${key}`); return v ? JSON.parse(v) : fallback; } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(`jarvis.${key}`, JSON.stringify(value)); } catch { }
  },
};
export { store };

// ---------------------------------------------------------------- helpers

// Open a URL / app link. Browsers only allow this right after a tap, so we also
// show a card with a button the user can tap if the automatic open was blocked.
function launch(ctx, url, title, detail) {
  let opened = false;
  if (NATIVE) {
    // The Android app can open apps and links directly, even from the floating bubble.
    try { opened = !!NATIVE.openUrl(url); } catch { }
    if (!opened) ctx.ui.card(title, detail || url, [{ label: 'Open', href: url }]);
    return opened;
  }
  if (ctx.settings.autoOpen) {
    try {
      if (/^https?:/i.test(url)) {
        const w = window.open(url, '_blank');
        if (w) { try { w.opener = null; } catch { } opened = true; }
      } else {
        window.location.href = url;
        opened = true; // can't detect if the OS blocked it
      }
    } catch { }
  }
  ctx.ui.card(title, detail || url, [{ label: 'Open', href: url }]);
  return opened;
}

function cleanNumber(n) {
  return String(n || '').replace(/[^\d+*#]/g, '');
}

function parseContacts(text) {
  return String(text || '').split('\n').map(l => l.trim()).filter(Boolean).map(l => {
    const m = l.match(/^(.*?)[\s:=,-]+(\+?[\d\s()-]{5,})$/);
    return m ? { name: m[1].trim(), number: cleanNumber(m[2]) } : null;
  }).filter(Boolean);
}

function getPosition() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error('Location not available on this device'));
    navigator.geolocation.getCurrentPosition(
      p => resolve({ lat: p.coords.latitude, lon: p.coords.longitude, accuracy_m: Math.round(p.coords.accuracy) }),
      e => reject(new Error(e.code === 1 ? 'Location permission denied' : 'Could not get location')),
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 });
  });
}

const WMO = {
  0: 'clear sky', 1: 'mainly clear', 2: 'partly cloudy', 3: 'overcast', 45: 'fog', 48: 'freezing fog',
  51: 'light drizzle', 53: 'drizzle', 55: 'heavy drizzle', 56: 'freezing drizzle', 57: 'freezing drizzle',
  61: 'light rain', 63: 'rain', 65: 'heavy rain', 66: 'freezing rain', 67: 'freezing rain',
  71: 'light snow', 73: 'snow', 75: 'heavy snow', 77: 'snow grains',
  80: 'light showers', 81: 'showers', 82: 'violent showers', 85: 'snow showers', 86: 'heavy snow showers',
  95: 'thunderstorm', 96: 'thunderstorm with hail', 99: 'thunderstorm with heavy hail',
};

function pad(n) { return String(n).padStart(2, '0'); }
function gcalStamp(d) {
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}T${pad(d.getHours())}${pad(d.getMinutes())}00`;
}
function parseWhen(s) {
  const d = new Date(s);
  if (isNaN(d)) throw new Error(`Could not understand the time "${s}". Use ISO format like 2026-11-24T09:00.`);
  return d;
}

// --------------------------------------------------------- timers & reminders

const timers = new Map(); // id -> { label, due, handle }

export function initScheduler(ctx) {
  // Reminders survive reloads (stored); checked every 15 s while the app is open.
  setInterval(() => {
    const now = Date.now();
    const list = store.get('reminders', []);
    const due = list.filter(r => r.due <= now);
    if (!due.length) return;
    store.set('reminders', list.filter(r => r.due > now));
    for (const r of due) if (!r.native) ctx.alert('Reminder', r.text);
  }, 15000);
}

// ---------------------------------------------------------------- flashlight

let torchStream = null;
async function setTorch(on) {
  if (!on) {
    torchStream?.getTracks().forEach(t => t.stop());
    torchStream = null;
    return { ok: true, flashlight: 'off' };
  }
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('Camera access is not available in this browser');
  torchStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } } });
  const track = torchStream.getVideoTracks()[0];
  const caps = track.getCapabilities?.() || {};
  if (!caps.torch) {
    torchStream.getTracks().forEach(t => t.stop()); torchStream = null;
    throw new Error('This browser cannot control the flashlight (works in Chrome on most Android phones)');
  }
  await track.applyConstraints({ advanced: [{ torch: true }] });
  return { ok: true, flashlight: 'on' };
}

// ---------------------------------------------------------------- apps

const APPS = {
  youtube: 'https://www.youtube.com/',
  'youtube music': 'https://music.youtube.com/',
  spotify: 'https://open.spotify.com/',
  instagram: 'https://www.instagram.com/',
  facebook: 'https://www.facebook.com/',
  whatsapp: 'https://wa.me/',
  telegram: 'https://t.me/',
  x: 'https://x.com/', twitter: 'https://x.com/',
  linkedin: 'https://www.linkedin.com/',
  gmail: 'https://mail.google.com/',
  'google maps': 'https://maps.google.com/', maps: 'https://maps.google.com/',
  'google drive': 'https://drive.google.com/', drive: 'https://drive.google.com/',
  'google photos': 'https://photos.google.com/', photos: 'https://photos.google.com/',
  calendar: 'https://calendar.google.com/',
  'google keep': 'https://keep.google.com/', keep: 'https://keep.google.com/',
  netflix: 'https://www.netflix.com/',
  amazon: 'https://www.amazon.in/',
  flipkart: 'https://www.flipkart.com/',
  'prime video': 'https://www.primevideo.com/',
  hotstar: 'https://www.hotstar.com/',
  github: 'https://github.com/',
  reddit: 'https://www.reddit.com/',
  'play store': 'https://play.google.com/store/apps',
  gemini: 'https://gemini.google.com/',
  grok: 'https://grok.com/',
  phone: 'tel:', dialer: 'tel:',
  messages: 'sms:', sms: 'sms:',
  camera: 'intent:#Intent;action=android.media.action.STILL_IMAGE_CAMERA;end',
  settings: 'intent:#Intent;action=android.settings.SETTINGS;end',
  wifi: 'intent:#Intent;action=android.settings.WIFI_SETTINGS;end',
  bluetooth: 'intent:#Intent;action=android.settings.BLUETOOTH_SETTINGS;end',
  clock: 'intent:#Intent;action=android.intent.action.SHOW_ALARMS;end',
  alarm: 'intent:#Intent;action=android.intent.action.SHOW_ALARMS;end',
};

// ---------------------------------------------------------------- tools

// ------------------------------------------------------------------ waiting for the screen

// After opening an app or tapping, the new screen takes a moment to appear. Reading or tapping
// waits until it has settled, so the AI sees WhatsApp, not the screen before it.
let lastScreenChange = 0;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
export function screenChanged() { lastScreenChange = Date.now(); }
async function settle(ms = 1500) {
  const wait = lastScreenChange + ms - Date.now();
  if (wait > 0) await sleep(wait);
}

// Contacts often lack the country code that WhatsApp links need ("98765 43210" → "919876543210").
const DIAL = { IN: '91', US: '1', GB: '44', AE: '971', SG: '65', AU: '61', CA: '1', LK: '94', MY: '60', SA: '966', DE: '49', FR: '33' };
function withCountryCode(digits, settings) {
  const cc = DIAL[String(settings.lang || '').split('-')[1]?.toUpperCase()];
  let n = digits.replace(/^\+/, '');
  if (n.startsWith('00')) n = n.slice(2);
  if (cc && n.length === 11 && n.startsWith('0')) n = n.slice(1);
  if (cc && n.length === 10) n = cc + n;
  return n;
}

// ------------------------------------------------------------------ web reading

const UA = { 'User-Agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Mobile Safari/537.36' };

async function getText(url, signal) {
  if (!NATIVE) throw new Error('Reading the web needs the Android app (browsers block it).');
  const res = await nativeFetch(url, { headers: UA, signal });
  if (!res.ok) throw new Error(`The site answered ${res.status}.`);
  return res.text();
}

// Region for news, from the speech language ("en-IN" → India).
function region(settings) {
  const [lang, cc] = String(settings.lang || 'en-US').split('-');
  return { hl: `${lang}-${(cc || 'US').toUpperCase()}`, gl: (cc || 'US').toUpperCase(), lang };
}

/** Google News headlines (free RSS). No query = top stories. [{ title, source, url, age }] */
export async function newsHeadlines(settings, query, signal, max = 6) {
  const { hl, gl, lang } = region(settings);
  const q = query ? `/search?q=${encodeURIComponent(query)}&` : '?';
  const xml = await getText(`https://news.google.com/rss${q}hl=${hl}&gl=${gl}&ceid=${gl}:${lang}`, signal);
  const doc = new DOMParser().parseFromString(xml, 'text/xml');
  return [...doc.querySelectorAll('item')].slice(0, max).map(it => {
    const source = it.querySelector('source')?.textContent.trim() || '';
    const title = (it.querySelector('title')?.textContent || '').replace(new RegExp(`\\s+-\\s+${source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`), '').trim();
    const hours = Math.round((Date.now() - Date.parse(it.querySelector('pubDate')?.textContent || '')) / 3600000);
    return { title, source, url: it.querySelector('link')?.textContent.trim() || '', age: Number.isFinite(hours) ? (hours < 1 ? 'just now' : hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`) : '' };
  });
}

/** Wikipedia: best matching articles with a short summary. */
async function wikiSearch(query, signal) {
  const res = await (NATIVE ? nativeFetch : fetch)(`https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&format=json&srlimit=3&origin=*`, { signal });
  const hits = (await res.json())?.query?.search || [];
  const out = [];
  for (const h of hits.slice(0, 2)) {
    try {
      const r = await (NATIVE ? nativeFetch : fetch)(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(h.title.replace(/ /g, '_'))}`, { signal });
      const j = await r.json();
      out.push({ title: j.title, url: j.content_urls?.mobile?.page || `https://en.wikipedia.org/wiki/${encodeURIComponent(h.title)}`, summary: (j.extract || '').slice(0, 600) });
    } catch { }
  }
  return out;
}

/** Tavily web search (optional free key). */
async function tavilySearch(key, query, signal) {
  const body = JSON.stringify({ query, max_results: 5, include_answer: true });
  const opts = { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` }, body, signal };
  const res = await (NATIVE ? nativeFetch(`https://api.tavily.com/search`, opts) : fetch(`https://api.tavily.com/search`, opts));
  if (!res.ok) throw new Error(`Tavily answered ${res.status}`);
  const j = await res.json();
  return { answer: j.answer || '', sources: (j.results || []).map(r => ({ title: r.title, url: r.url, snippet: (r.content || '').slice(0, 300) })) };
}

/** The readable text of a web page (title + main content). */
export async function readPage(url, signal, max = 7000) {
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
  const html = await getText(url, signal);
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.querySelectorAll('script, style, noscript, svg, nav, header, footer, aside, form, iframe, [aria-hidden="true"]').forEach(n => n.remove());
  const main = doc.querySelector('article') || doc.querySelector('main') || doc.body;
  const text = (main?.textContent || '').replace(/\s+/g, ' ').trim();
  return { title: doc.title.trim(), url, text: text.slice(0, max), truncated: text.length > max };
}

function showSources(ctx, sources) {
  if (!sources?.length) return;
  ctx.ui.card('Sources', '', sources.slice(0, 4).map(s => ({ label: (s.title || new URL(s.url).hostname).slice(0, 40), href: s.url })));
}

// ------------------------------------------------------------------ calendar

const CAL_PERMISSION = 'Calendar access isn\'t allowed yet. Open Settings → Phone → Grant permissions and allow Calendar.';

function dayBounds(when = 'today', days = 1) {
  const d = new Date();
  if (/tomorrow/i.test(when)) d.setDate(d.getDate() + 1);
  else if (/^\d{4}-\d\d-\d\d/.test(when)) { const [y, m, dd] = when.slice(0, 10).split('-').map(Number); d.setFullYear(y, m - 1, dd); }
  d.setHours(0, 0, 0, 0);
  const end = new Date(d); end.setDate(end.getDate() + Math.max(1, Math.min(14, days)));
  return [d, end];
}

/** Events between two dates from the phone's calendars, or { error }. */
export function calendarEvents(from, to) {
  const r = nativeSync('calendarEvents', String(from.getTime()), String(to.getTime()));
  if (!r) return { error: 'Calendar needs the Android app.' };
  if (r.error === 'needs_permission') return { error: CAL_PERMISSION, needsPermission: true };
  if (!r.ok) return { error: r.error };
  return {
    events: r.events.map(e => ({
      title: e.title,
      when: e.all_day ? `${new Date(e.start).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })}, all day`
        : `${new Date(e.start).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })} – ${new Date(e.end).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`,
      start: e.start, all_day: e.all_day, location: e.location || undefined,
    })),
  };
}
export { dayBounds };

export const TOOLS = [
  {
    name: 'get_datetime',
    description: 'Get the current local date, time, day of week and timezone.',
    parameters: obj({}),
    run: () => {
      const d = new Date();
      return {
        iso_local: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`,
        readable: d.toLocaleString(undefined, { dateStyle: 'full', timeStyle: 'short' }),
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      };
    },
  },
  {
    name: 'search_web',
    description: 'Look something up on the internet and get the answer with sources: news, scores, prices, weather elsewhere, recent events, opening hours, anything current or that you are unsure about. Prefer this over guessing. Mention the source briefly when you answer.',
    parameters: obj({ query: S('What to look up, as a clear search question') }, ['query']),
    run: async ({ query }, ctx) => {
      // 1. Gemini + Google Search (best), 2. Tavily (optional key), 3. free: Google News + Wikipedia.
      try {
        const g = await groundedSearch(ctx.settings, query, ctx.signal);
        if (g?.answer) { showSources(ctx, g.sources); return { answer: g.answer, sources: g.sources.map(s => s.title) }; }
      } catch (e) { if (e.name === 'AbortError') throw e; }
      if (ctx.settings.tavilyKey) {
        try {
          const t = await tavilySearch(ctx.settings.tavilyKey, query, ctx.signal);
          showSources(ctx, t.sources);
          return { answer: t.answer, results: t.sources };
        } catch (e) { if (e.name === 'AbortError') throw e; }
      }
      const [news, wiki] = await Promise.all([
        newsHeadlines(ctx.settings, query, ctx.signal, 5).catch(() => []),
        wikiSearch(query, ctx.signal).catch(() => []),
      ]);
      if (!news.length && !wiki.length) return { error: 'No results found.' };
      showSources(ctx, [...wiki, ...news].map(r => ({ title: r.title, url: r.url })));
      return { news: news.map(({ title, source, age }) => ({ title, source, age })), encyclopedia: wiki.map(({ title, summary }) => ({ title, summary })), note: 'Answer from these; say if they do not cover the question.' };
    },
  },
  {
    name: 'read_webpage',
    description: 'Fetch a web page or article by URL and return its text, to summarise it or answer questions about it. Use with a URL from search_web results or one the user gives.',
    parameters: obj({ url: S('The page URL') }, ['url']),
    run: ({ url }, ctx) => readPage(url, ctx.signal),
  },
  {
    name: 'open_website',
    description: 'Open a website or web URL in the browser.',
    parameters: obj({ url: S('Full URL, e.g. https://example.com') }, ['url']),
    run: ({ url }, ctx) => {
      if (!/^[a-z]+:/i.test(url)) url = `https://${url}`;
      return { opened: launch(ctx, url, 'Open website', url) };
    },
  },
  {
    name: 'web_search',
    description: 'Open a Google search (or images/news/YouTube search) on the phone screen for the user to browse. To answer a question yourself, use search_web instead.',
    parameters: obj({
      query: S('What to search for'),
      type: S('Kind of search', { enum: ['web', 'images', 'news', 'youtube'] }),
    }, ['query']),
    run: ({ query, type = 'web' }, ctx) => {
      const q = encodeURIComponent(query);
      const url = {
        web: `https://www.google.com/search?q=${q}`,
        images: `https://www.google.com/search?tbm=isch&q=${q}`,
        news: `https://www.google.com/search?tbm=nws&q=${q}`,
        youtube: `https://www.youtube.com/results?search_query=${q}`,
      }[type] || `https://www.google.com/search?q=${q}`;
      return { opened: launch(ctx, url, `Search: ${query}`, type) };
    },
  },
  {
    name: 'open_app',
    description: `Open any installed app on the phone by name. Shortcuts: ${Object.keys(APPS).join(', ')}.`,
    parameters: obj({ app_name: S('Name of the app') }, ['app_name']),
    run: ({ app_name }, ctx) => {
      const key = String(app_name).toLowerCase().trim();
      if (NATIVE) {
        const r = nativeSync('launchApp', app_name);
        if (r?.ok) { screenChanged(); return r; }
      }
      const url = APPS[key] || APPS[key.replace(/^google /, '')] ||
        Object.entries(APPS).find(([k]) => new RegExp(`\\b${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(key))?.[1];
      if (!url) return { error: `I don't have a shortcut for "${app_name}". Try open_website with its site.` };
      return { opened: launch(ctx, url, `Open ${app_name}`) };
    },
  },
  {
    name: 'find_contact',
    description: 'Look up a phone number by name in the phone contacts and the contacts saved in Jarvis settings. Use before calling or messaging someone by name.',
    parameters: obj({ name: S('Contact name') }, ['name']),
    run: ({ name }, ctx) => {
      const all = parseContacts(ctx.settings.contacts);
      const q = name.toLowerCase();
      const hits = all.filter(c => c.name.toLowerCase().includes(q) || q.includes(c.name.toLowerCase()));
      const phone = nativeSync('findContacts', name);
      if (Array.isArray(phone)) hits.push(...phone.filter(p => !hits.some(h => h.number === p.number)));
      if (!hits.length) return { found: false, note: 'Not in saved contacts. Ask the user for the number, or tell them to add it in Jarvis settings > Contacts.' };
      return { found: true, matches: hits };
    },
  },
  {
    name: 'make_call',
    description: 'Start a phone call to a number (opens the dialer).',
    parameters: obj({ phone_number: S('Phone number with country code if known'), name: S('Who is being called') }, ['phone_number']),
    run: ({ phone_number, name }, ctx) => {
      const n = cleanNumber(phone_number);
      if (NATIVE) return nativeSync('call', n) || { error: 'Could not start the call' };
      return { opened: launch(ctx, `tel:${n}`, `Call ${name || n}`, n) };
    },
  },
  {
    name: 'send_sms',
    description: 'Compose a text message (SMS) to a number. The user taps send.',
    parameters: obj({ phone_number: S('Recipient number'), message: S('Message text') }, ['phone_number', 'message']),
    run: ({ phone_number, message }, ctx) => {
      const n = cleanNumber(phone_number);
      return { opened: launch(ctx, `sms:${n}?body=${encodeURIComponent(message)}`, `SMS to ${n}`, message) };
    },
  },
  {
    name: 'send_whatsapp',
    description: 'Open a WhatsApp chat with the message already typed (find the number with find_contact first). If no number is given, WhatsApp asks the user to pick a chat. This is the most reliable way to message someone on WhatsApp.',
    parameters: obj({ phone_number: S('Recipient number with country code, digits only, e.g. 919876543210'), message: S('Message text') }, ['message']),
    run: ({ phone_number, message }, ctx) => {
      const n = phone_number ? withCountryCode(cleanNumber(phone_number), ctx.settings) : '';
      const url = `https://wa.me/${n}?text=${encodeURIComponent(message)}`;
      const opened = launch(ctx, url, `WhatsApp${n ? ' to ' + n : ''}`, message);
      screenChanged();
      const canTap = NATIVE && nativeSync('screenState')?.connected;
      return {
        opened,
        next: canTap ? 'The chat is open with the message typed. Ask the user "Send it?" and only after they say yes call screen_action with action=tap, text="Send".'
          : 'The chat is open with the message typed; the user taps Send.',
      };
    },
  },
  {
    name: 'send_email',
    description: 'Compose an email in the mail app.',
    parameters: obj({ to: S('Recipient email'), subject: S('Subject'), body: S('Body text') }, ['to']),
    run: ({ to, subject = '', body = '' }, ctx) => {
      const url = `mailto:${encodeURIComponent(to)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
      return { opened: launch(ctx, url, `Email ${to}`, subject) };
    },
  },
  {
    name: 'navigate',
    description: 'Start Google Maps directions to a destination, or show a place on the map.',
    parameters: obj({
      destination: S('Place or address'),
      mode: S('Travel mode', { enum: ['driving', 'walking', 'bicycling', 'transit', 'show'] }),
    }, ['destination']),
    run: ({ destination, mode = 'driving' }, ctx) => {
      const d = encodeURIComponent(destination);
      const url = mode === 'show'
        ? `https://www.google.com/maps/search/?api=1&query=${d}`
        : `https://www.google.com/maps/dir/?api=1&destination=${d}&travelmode=${mode}`;
      return { opened: launch(ctx, url, `Directions to ${destination}`, mode) };
    },
  },
  {
    name: 'play_media',
    description: 'Play a song, video, artist or podcast on YouTube, YouTube Music or Spotify.',
    parameters: obj({
      query: S('Song / video / artist'),
      platform: S('Where to play', { enum: ['youtube', 'youtube_music', 'spotify'] }),
    }, ['query']),
    run: ({ query, platform }, ctx) => {
      platform = platform || ctx.settings.musicApp || 'youtube';
      const q = encodeURIComponent(query);
      const url = {
        youtube: `https://www.youtube.com/results?search_query=${q}`,
        youtube_music: `https://music.youtube.com/search?q=${q}`,
        spotify: `https://open.spotify.com/search/${q}`,
      }[platform];
      return { opened: launch(ctx, url, `Play: ${query}`, platform.replace('_', ' ')) };
    },
  },
  {
    name: 'get_weather',
    description: 'Get current weather and a 3-day forecast. Uses the phone location if no place is given.',
    parameters: obj({ location: S('City or place name (optional)') }),
    run: async ({ location }, ctx) => {
      let lat, lon, place = location;
      if (location) {
        const g = await fetch(`https://geocoding-api.open-meteo.com/v1/search?count=1&name=${encodeURIComponent(location)}`, { signal: ctx.signal }).then(r => r.json());
        const hit = g.results?.[0];
        if (!hit) return { error: `Couldn't find a place called ${location}` };
        ({ latitude: lat, longitude: lon } = hit);
        place = [hit.name, hit.admin1, hit.country].filter(Boolean).join(', ');
      } else {
        ({ lat, lon } = await getPosition());
        place = 'your location';
      }
      const w = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
        '&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,precipitation' +
        '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=auto&forecast_days=3',
      { signal: ctx.signal }).then(r => r.json());
      const c = w.current;
      return {
        place,
        now: {
          temp_c: c.temperature_2m, feels_like_c: c.apparent_temperature, humidity_pct: c.relative_humidity_2m,
          wind_kmh: c.wind_speed_10m, conditions: WMO[c.weather_code] || 'unknown',
        },
        forecast: w.daily.time.map((day, i) => ({
          day, conditions: WMO[w.daily.weather_code[i]] || 'unknown',
          max_c: w.daily.temperature_2m_max[i], min_c: w.daily.temperature_2m_min[i],
          rain_chance_pct: w.daily.precipitation_probability_max[i],
        })),
      };
    },
  },
  {
    name: 'get_location',
    description: "Get the phone's current GPS location and the nearest place name.",
    parameters: obj({}),
    run: async (_, ctx) => {
      const p = await getPosition();
      let address;
      try {
        const r = await fetch(`https://nominatim.openstreetmap.org/reverse?format=json&zoom=16&lat=${p.lat}&lon=${p.lon}`, { signal: ctx.signal }).then(r => r.json());
        address = r.display_name;
      } catch { }
      return { ...p, address, map: `https://maps.google.com/?q=${p.lat},${p.lon}` };
    },
  },
  {
    name: 'set_timer',
    description: 'Set a countdown timer. Jarvis announces it when done (the Jarvis app must stay open).',
    parameters: obj({ seconds: N('Duration in seconds'), label: S('What the timer is for') }, ['seconds']),
    run: ({ seconds, label = 'Timer' }, ctx) => {
      if (NATIVE) return nativeSync('setTimer', String(Math.round(seconds)), label) || { error: 'No clock app found' };
      const ms = Math.max(1, Number(seconds)) * 1000;
      const id = Math.random().toString(36).slice(2, 7);
      const handle = setTimeout(() => { timers.delete(id); ctx.alert('Timer done', label); }, ms);
      timers.set(id, { label, due: Date.now() + ms, handle });
      ctx.ui.timersChanged?.();
      return { ok: true, id, label, ends_at: new Date(Date.now() + ms).toLocaleTimeString() };
    },
  },
  {
    name: 'list_or_cancel_timers',
    description: 'List running timers, or cancel one (by id) or all of them.',
    parameters: obj({ cancel: S('Timer id to cancel, or "all". Omit to just list.') }),
    run: ({ cancel }, ctx) => {
      if (cancel) {
        for (const [id, t] of timers) if (cancel === 'all' || cancel === id) { clearTimeout(t.handle); timers.delete(id); }
        ctx.ui.timersChanged?.();
      }
      return { timers: [...timers].map(([id, t]) => ({ id, label: t.label, seconds_left: Math.round((t.due - Date.now()) / 1000) })) };
    },
  },
  {
    name: 'set_reminder',
    description: 'Remind the user about something at a specific local date/time (phone notification in the Android app; in the browser only while open); set add_to_calendar=true for a reliable phone notification via Google Calendar.',
    parameters: obj({
      text: S('What to remind about'),
      when: S('Local date-time in ISO format, e.g. 2026-11-24T09:00'),
      add_to_calendar: B('Also create a Google Calendar event'),
    }, ['text', 'when']),
    run: ({ text, when, add_to_calendar }, ctx) => {
      const d = parseWhen(when);
      const list = store.get('reminders', []);
      const native = NATIVE ? nativeSync('scheduleReminder', String(d.getTime()), text) : null;
      list.push({ text, due: d.getTime(), native: !!native?.ok });
      store.set('reminders', list);
      if (add_to_calendar) {
        const end = new Date(d.getTime() + 15 * 60000);
        launch(ctx, `https://calendar.google.com/calendar/render?action=TEMPLATE&text=${encodeURIComponent(text)}&dates=${gcalStamp(d)}/${gcalStamp(end)}&ctz=${encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone)}`, 'Add reminder to Calendar', text);
      }
      return { ok: true, text, at: d.toLocaleString() };
    },
  },
  {
    name: 'list_reminders',
    description: 'List upcoming reminders, or delete them.',
    parameters: obj({ delete_all: B('Delete all reminders') }),
    run: ({ delete_all }) => {
      if (delete_all) store.set('reminders', []);
      return { reminders: store.get('reminders', []).map(r => ({ text: r.text, at: new Date(r.due).toLocaleString() })) };
    },
  },
  {
    name: 'get_calendar',
    description: "Read the user's calendar (all calendars on the phone, including Google Calendar): today's or tomorrow's schedule, a given date, or the next few days.",
    parameters: obj({ date: S('"today", "tomorrow" or a date YYYY-MM-DD (default today)'), days: N('How many days from that date (default 1, max 14)') }),
    available: nativeOnly,
    run: ({ date = 'today', days = 1 }) => { const [a, b] = dayBounds(date, days); return calendarEvents(a, b); },
  },
  {
    name: 'add_calendar_event',
    description: "Add an event to the user's calendar (saved directly in the Android app, with a 10-minute reminder; a pre-filled Google Calendar page in the browser).",
    parameters: obj({
      title: S('Event title'),
      start: S('Local start date-time ISO, e.g. 2026-11-24T15:00'),
      end: S('Local end date-time ISO (optional, default 1 hour)'),
      location: S('Location'),
      details: S('Description'),
    }, ['title', 'start']),
    run: ({ title, start, end, location = '', details = '' }, ctx) => {
      const s = parseWhen(start);
      const e = end ? parseWhen(end) : new Date(s.getTime() + 3600000);
      if (NATIVE) {
        const allDay = !/T\d/.test(start);
        const r = allDay
          ? nativeSync('calendarAdd', title, String(Date.UTC(s.getFullYear(), s.getMonth(), s.getDate())), String(Date.UTC(s.getFullYear(), s.getMonth(), s.getDate() + 1)), location, 'true')
          : nativeSync('calendarAdd', title, String(s.getTime()), String(e.getTime()), location, 'false');
        if (r?.ok) return { ok: true, saved: `${title}, ${allDay ? s.toDateString() : s.toLocaleString()}` };
        // No calendar permission (or no calendar): fall back to the pre-filled page below.
      }
      const url = `https://calendar.google.com/calendar/render?action=TEMPLATE&text=${encodeURIComponent(title)}` +
        `&dates=${gcalStamp(s)}/${gcalStamp(e)}&location=${encodeURIComponent(location)}&details=${encodeURIComponent(details)}` +
        `&ctz=${encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone)}`;
      return { opened: launch(ctx, url, `Event: ${title}`, s.toLocaleString()) };
    },
  },
  {
    name: 'notes',
    description: 'Save, list, search or delete notes and to-do items kept on the phone.',
    parameters: obj({
      action: S('What to do', { enum: ['add', 'list', 'delete', 'clear'] }),
      text: S('Note text (for add) or search words (for list)'),
      index: N('1-based note number (for delete)'),
    }, ['action']),
    run: ({ action, text, index }, ctx) => {
      let notes = store.get('notes', []);
      if (action === 'add') {
        notes.push({ text, at: new Date().toISOString() });
        store.set('notes', notes);
        ctx.ui.card('Note saved', text, []);
        return { ok: true, count: notes.length };
      }
      if (action === 'delete') {
        const removed = notes.splice(Number(index) - 1, 1);
        store.set('notes', notes);
        return removed.length ? { ok: true, removed: removed[0].text } : { error: 'No such note' };
      }
      if (action === 'clear') { store.set('notes', []); return { ok: true }; }
      const q = (text || '').toLowerCase();
      return { notes: notes.map((n, i) => ({ n: i + 1, text: n.text, saved: n.at.slice(0, 10) })).filter(n => !q || n.text.toLowerCase().includes(q)) };
    },
  },
  {
    name: 'remember',
    description: 'Permanently remember a fact about the user (name, preferences, people, places). Also use action=forget to remove one.',
    parameters: obj({ fact: S('The fact to remember or forget'), action: S('remember or forget', { enum: ['remember', 'forget'] }) }, ['fact']),
    run: ({ fact, action = 'remember' }) => {
      let mem = store.get('memory', []);
      if (action === 'forget') {
        const q = fact.toLowerCase();
        const before = mem.length;
        mem = mem.filter(m => !m.toLowerCase().includes(q) && !q.includes(m.toLowerCase()));
        store.set('memory', mem);
        return { ok: true, removed: before - mem.length };
      }
      if (!mem.includes(fact)) mem.push(fact);
      store.set('memory', mem.slice(-100));
      return { ok: true };
    },
  },
  {
    name: 'device_status',
    description: 'Get phone battery level, charging state and network status.',
    parameters: obj({}),
    run: async () => {
      const nat = nativeSync('deviceStatus');
      if (nat) return nat;
      const out = { online: navigator.onLine };
      try {
        const b = await navigator.getBattery();
        out.battery_pct = Math.round(b.level * 100);
        out.charging = b.charging;
      } catch { out.battery = 'unavailable'; }
      const c = navigator.connection;
      if (c) out.network = { type: c.type || c.effectiveType, downlink_mbps: c.downlink };
      return out;
    },
  },
  {
    name: 'flashlight',
    description: 'Turn the phone flashlight (torch) on or off.',
    parameters: obj({ on: B('true to turn on, false to turn off') }, ['on']),
    run: ({ on }) => (NATIVE ? nativeSync('torch', String(!!on)) : setTorch(!!on)),
  },
  {
    name: 'vibrate',
    description: 'Vibrate the phone, e.g. to help find it.',
    parameters: obj({ seconds: N('How long') }),
    run: ({ seconds = 1 }) => {
      const ms = Math.min(10, seconds) * 1000;
      if (NATIVE) { NATIVE.vibrate(String(ms)); return { ok: true }; }
      return { ok: !!navigator.vibrate?.(ms) };
    },
  },
  {
    name: 'copy_to_clipboard',
    description: 'Copy text to the clipboard.',
    parameters: obj({ text: S('Text to copy') }, ['text']),
    run: async ({ text }, ctx) => {
      if (NATIVE) { NATIVE.copy(text); return { ok: true }; }
      try { await navigator.clipboard.writeText(text); return { ok: true }; } catch {
        ctx.ui.card('Copy text', text, [{ label: 'Copy', onClick: () => navigator.clipboard.writeText(text) }]);
        return { ok: false, note: 'Shown a Copy button for the user to tap' };
      }
    },
  },
  {
    name: 'share_text',
    description: 'Share text or a link to another app via the phone share sheet.',
    parameters: obj({ text: S('Text to share'), url: S('Optional link') }, ['text']),
    run: ({ text, url }, ctx) => {
      if (NATIVE) { NATIVE.share([text, url].filter(Boolean).join('\n')); return { ok: true }; }
      ctx.ui.card('Share', text, [{ label: 'Share', onClick: () => navigator.share?.({ text, url }) }]);
      return { ok: true, note: 'Share button shown; the user taps it to choose an app' };
    },
  },
  {
    name: 'set_alarm',
    description: 'Set an alarm in the phone clock app.',
    parameters: obj({ hour: N('Hour 0-23'), minute: N('Minute 0-59'), label: S('Alarm label'), days: S('Optional repeat days, e.g. "mon,tue,wed,thu,fri"') }, ['hour', 'minute']),
    available: nativeOnly,
    run: ({ hour, minute, label = 'Jarvis alarm', days = '' }) => nativeSync('setAlarm', String(hour), String(minute), label, days) || { error: 'No clock app found' },
  },
  {
    name: 'media_control',
    description: 'Control whatever music/video is playing on the phone (Spotify, YouTube Music, etc.).',
    parameters: obj({ action: S('What to do', { enum: ['play', 'pause', 'toggle', 'next', 'previous', 'stop'] }) }, ['action']),
    available: nativeOnly,
    run: ({ action }) => nativeSync('media', action) || { error: 'Failed' },
  },
  {
    name: 'volume',
    description: 'Change phone volume. Stream: media, ring, alarm, notification.',
    parameters: obj({
      action: S('What to do', { enum: ['set', 'up', 'down', 'mute', 'unmute'] }),
      level: N('Percent 0-100 (for set)'),
      stream: S('Which volume', { enum: ['media', 'ring', 'alarm', 'notification'] }),
    }, ['action']),
    available: nativeOnly,
    run: ({ action, level = 50, stream = 'media' }) => nativeSync('volume', action, String(level), stream) || { error: 'Failed' },
  },
  {
    name: 'open_settings',
    description: 'Open a phone settings page.',
    parameters: obj({ page: S('Which page', { enum: ['main', 'wifi', 'bluetooth', 'mobile_data', 'airplane', 'display', 'sound', 'battery', 'location', 'apps', 'notifications', 'hotspot', 'do_not_disturb', 'date_time', 'accessibility', 'storage'] }) }, ['page']),
    available: nativeOnly,
    run: ({ page }) => nativeSync('openSettings', page) || { error: 'Failed' },
  },
  {
    name: 'take_photo',
    description: 'Open the camera to take a photo or video (selfie camera if requested).',
    parameters: obj({ video: B('Record video instead of photo') }),
    available: nativeOnly,
    run: ({ video }) => nativeSync('camera', String(!!video)) || { error: 'No camera app' },
  },
  {
    name: 'read_notifications',
    description: "Read the phone's current notifications (app, sender/title, text, minutes ago, whether you can reply). Use to summarise notifications, find what's important, or answer questions like 'any messages from Rahul?'.",
    parameters: obj({ max: N('How many, newest first (default 30)') }),
    available: nativeOnly,
    run: ({ max = 30 }) => nativeSync('notifications', String(max)) || { error: 'Not available' },
  },
  {
    name: 'reply_to_message',
    description: 'Reply to a chat message notification (WhatsApp, SMS, Telegram…) by sender name. IMPORTANT: first read the exact reply back to the user and only call this after they say yes.',
    parameters: obj({ to: S('Sender or chat name as shown in the notification'), message: S('The reply text') }, ['to', 'message']),
    available: nativeOnly,
    run: ({ to, message }) => nativeSync('notifyReply', to, message) || { error: 'Not available' },
  },
  {
    name: 'read_screen',
    description: 'Read the text currently shown on the phone screen (the app under Jarvis). Use when the user asks you to read, summarise, explain or answer something about what is on their screen, e.g. a message, article or page.',
    parameters: obj({}),
    available: nativeOnly,
    run: async () => { await settle(); return nativeSync('screenRead', '6000') || { error: 'Screen reading is not available' }; },
  },
  {
    name: 'screen_action',
    description: 'Control the phone screen like Voice Access: go back, go home, recent apps, open notifications or quick settings, lock, screenshot, scroll, tap something by its label (use a label from read_screen "tappable"), or type into the text box. Call read_screen again afterwards to see the result.',
    parameters: obj({
      action: S('What to do', { enum: ['back', 'home', 'recents', 'notifications', 'quick_settings', 'lock', 'screenshot', 'scroll_up', 'scroll_down', 'scroll_left', 'scroll_right', 'tap', 'type'] }),
      text: S('For tap: the visible label to tap. For type: the text to type.'),
    }, ['action']),
    available: nativeOnly,
    run: async ({ action, text = '' }) => {
      await settle(900);
      const r = screenAction(action, text);
      screenChanged();
      return r;
    },
  },
  {
    name: 'ask_openjarvis',
    description: "Send a task to the OpenJarvis agent running on the user's computer (it has its own tools: files, code, web research, scheduled agents, messaging). Use for heavy or computer-side tasks.",
    parameters: obj({ task: S('Full description of the task') }, ['task']),
    available: (s) => openJarvisAvailable(s),
    run: async ({ task }, ctx) => ({ result: await askOpenJarvis(ctx.settings, task, ctx.signal) }),
  },
];

export function screenAction(action, text = '') {
  if (!NATIVE) return { error: 'Screen control needs the Android app' };
  if (action === 'tap') return nativeSync('screenTap', text) || { error: 'Failed' };
  if (action === 'type') return nativeSync('screenType', text) || { error: 'Failed' };
  if (action.startsWith('scroll_')) return nativeSync('screenScroll', action.slice(7)) || { error: 'Failed' };
  return nativeSync('screenGlobal', action) || { error: 'Failed' };
}

export function toolsFor(settings) {
  return TOOLS.filter(t => !t.available || t.available(settings));
}

export async function runTool(name, args, ctx) {
  const tool = TOOLS.find(t => t.name === name);
  if (!tool) return { error: `Unknown tool ${name}` };
  try {
    return (await tool.run(args || {}, ctx)) ?? { ok: true };
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    return { error: String(e.message || e) };
  }
}

export function activeTimers() {
  return [...timers.values()];
}
