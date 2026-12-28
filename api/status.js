// Phatak Live - Liaquatpur crossing status API (Vercel serverless function)
//
// Data flow:
//   Pakistan Railways GPS feed (publicly accessible; read via PakTrainLive's
//   public live page, credited on the site) -> this function (cached 60s, so
//   at most ~1 upstream request/minute no matter how many visitors) ->
//   status maths (train ETA at Liaquatpur -> gate close/open window) -> JSON.
//
// No AI API and no paid service: prediction is plain maths.
//   ETA at Liaquatpur = scheduled time + live delay reported by the GPS feed
//   (or, for through/freight trains, next-station ETA +/- segment minutes)
//   Gate closes ~7 min before the train reaches the crossing and opens
//   ~5 min after it passes. These offsets are what the test week measures.
//
// If the feed is down or stale, falls back to timetable + typical delay
// (112 min median at Liaquatpur, latetrains.pk) and says so in the payload.

const FEED_URL = 'https://paktrainlive.com/live-map';
const GATE_CLOSE_BEFORE_MIN = 7;
const GATE_OPEN_AFTER_MIN = 5;
const TYPICAL_DELAY_MIN = 112;

// Stations north -> south through Liaquatpur, with rough running minutes
// between that station and Liaquatpur (used for through/freight trains).
const LINE = [
  { name: 'Multan Cantt', seg: 175 },
  { name: 'Lodhran Jn', seg: 130 },
  { name: 'Bahawalpur', seg: 85 },
  { name: 'Samasata Jn', seg: 60 },
  { name: 'Dera Nawab Sahib', seg: 35 },
  { name: 'Liaquatpur', seg: 0 },
  { name: 'Khanpur Jn', seg: 40 },
  { name: 'Rahim Yar Khan', seg: 65 },
  { name: 'Sadiqabad', seg: 95 },
  { name: 'Rohri Jn', seg: 150 },
];
const LIAQ_IDX = 5;
const ALIASES = {
  'Multan': 'Multan Cantt', 'Lodhran': 'Lodhran Jn', 'Samasata': 'Samasata Jn',
  'Khanpur': 'Khanpur Jn', 'Rohri': 'Rohri Jn',
};

// Trains scheduled to call/pass Liaquatpur (arrival time, PKT).
// Source: PakTrainLive Liaquatpur station schedule, checked 28 Dec 2026.
const SCHEDULED = [
  { no: '48DN', name: 'Rehman Baba Express', arr: '03:53', dir: 'DN' },
  { no: '14DN', name: 'Awam Express', arr: '04:10', dir: 'DN' },
  { no: '25UP', name: 'Bahauddin Zikria Express', arr: '07:43', dir: 'UP' },
  { no: '37UP', name: 'Fareed Express', arr: '09:58', dir: 'UP' },
  { no: '12DN', name: 'Hazara Express', arr: '10:05', dir: 'DN' },
  { no: '303DN', name: 'Freight 303DN', arr: '11:01', dir: 'DN', freight: true },
  { no: '1UP', name: 'Khyber Mail', arr: '11:18', dir: 'UP' },
  { no: '305UP', name: 'Freight 305UP', arr: '16:30', dir: 'UP', freight: true },
  { no: '2DN', name: 'Khyber Mail', arr: '16:53', dir: 'DN' },
  { no: '38DN', name: 'Fareed Express', arr: '18:09', dir: 'DN' },
  { no: '307UP', name: 'Freight 307UP', arr: '18:30', dir: 'UP', freight: true },
  { no: '26DN', name: 'Bahauddin Zikria Express', arr: '19:15', dir: 'DN' },
  { no: '13UP', name: 'Awam Express', arr: '21:43', dir: 'UP' },
  { no: '11UP', name: 'Hazara Express', arr: '22:18', dir: 'UP' },
];

function pktNowMinutes() {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Karachi', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date());
  const h = +parts.find(p => p.type === 'hour').value % 24;
  const m = +parts.find(p => p.type === 'minute').value;
  return h * 60 + m;
}
function hmToMin(s) { const [h, m] = s.split(':').map(Number); return h * 60 + m; }
function parseClock(s) { // "8:28 PM" -> minutes
  const m = s.match(/(\d{1,2}):(\d{2})\s*([AP]M)/i);
  if (!m) return null;
  let h = +m[1] % 12; if (/pm/i.test(m[3])) h += 12;
  return h * 60 + (+m[2]);
}
function fmt(mins) {
  mins = ((Math.round(mins) % 1440) + 1440) % 1440;
  let h = Math.floor(mins / 60); const m = mins % 60;
  const ap = h >= 12 ? 'PM' : 'AM'; h = h % 12 || 12;
  return `${h}:${String(m).padStart(2, '0')} ${ap}`;
}
// minutes from now, wrapped to (-720, 720]
function rel(mins, now) {
  let d = mins - now;
  while (d <= -720) d += 1440;
  while (d > 720) d -= 1440;
  return d;
}

function parseFeed(html) {
  const trains = [];
  const cards = html.split('href="/trains/').slice(1);
  for (const card of cards) {
    const nameM = card.match(/text-sm font-bold"[^>]*>([^<]+)</);
    if (!nameM) continue;
    const fullName = nameM[1].trim();
    const noM = fullName.match(/(\d{1,3}(?:UP|DN|up|dn))\s*$/);
    if (!noM) continue;
    const number = noM[1].toUpperCase();
    let delay = null;
    let dm = card.match(/(\d+)h\s*(\d+)m\s*late/);
    if (dm) delay = +dm[1] * 60 + +dm[2];
    else if ((dm = card.match(/(\d+)m\s*late/))) delay = +dm[1];
    else if ((dm = card.match(/(\d+)h\s*(\d+)m\s*early/))) delay = -(+dm[1] * 60 + +dm[2]);
    else if ((dm = card.match(/(\d+)h\s*early/))) delay = -(+dm[1] * 60);
    else if ((dm = card.match(/(\d+)m\s*early/))) delay = -(+dm[1]);
    else if (/On Time/.test(card)) delay = 0;
    const nextM = card.match(/Next:\s*<span[^>]*>([^<]+)<\/span>\s*·\s*ETA\s*(?:<!--\s*-->)?\s*([\d:]+\s*[AP]M)/i);
    const updM = card.match(/dateTime="([^"]+)"/);
    trains.push({
      name: fullName.replace(/\s*\d{1,3}(UP|DN|up|dn)\s*$/, '').trim(),
      number,
      dir: number.endsWith('UP') ? 'UP' : 'DN',
      delayMin: delay,
      nextStation: nextM ? nextM[1].trim() : null,
      etaNextMin: nextM ? parseClock(nextM[2]) : null,
      updatedAt: updM ? updM[1] : null,
      live: />LIVE</.test(card.slice(0, 4000)),
    });
  }
  return trains;
}

function lineIndex(station) {
  if (!station) return -1;
  const clean = station.replace(/\.$/, '');
  const s = ALIASES[clean] || clean;
  return LINE.findIndex(x => x.name === s);
}

// Estimate minutes-from-now when this live train reaches Liaquatpur,
// or null if it does not come through / already passed long ago.
function etaAtLiaquatpur(train, now) {
  const sched = SCHEDULED.find(s => s.no === train.number);
  const idx = lineIndex(train.nextStation);

  // Neighbour-station method (works for freight + through trains too):
  // next station is on our line segment, so ETA = next ETA +/- segment.
  if (idx >= 0 && train.etaNextMin != null) {
    const seg = LINE[idx].seg;
    const before = train.dir === 'DN' ? idx < LIAQ_IDX : idx > LIAQ_IDX;
    const atLiaq = idx === LIAQ_IDX;
    const eta = atLiaq ? train.etaNextMin
      : before ? train.etaNextMin + seg
      : train.etaNextMin - seg; // already passed Liaquatpur
    const d = rel(eta, now);
    if (d < -30) return null; // passed a while ago
    return { inMin: d, method: atLiaq ? 'live-next-station' : 'live-segment' };
  }

  // Scheduled train farther away: scheduled arrival + live delay.
  if (sched && !sched.freight && train.delayMin != null &&
      train.delayMin > -60 && train.delayMin < 900) {
    const d = rel(hmToMin(sched.arr) + train.delayMin, now);
    if (d < -45) return null; // already passed today
    return { inMin: d, method: 'live-delay' };
  }
  return null;
}

function buildStatus(candidates, now, source) {
  // candidates: [{name, number, inMin, delayMin, nextStation, updatedAt, method}]
  const sorted = candidates
    .filter(c => c.inMin > -30 && c.inMin < 720)
    .sort((a, b) => a.inMin - b.inMin);
  const current = sorted.find(c =>
    now + c.inMin - GATE_CLOSE_BEFORE_MIN <= now &&
    now <= now + c.inMin + GATE_OPEN_AFTER_MIN);
  const next = sorted.find(c => c.inMin - GATE_CLOSE_BEFORE_MIN > 0) || null;

  let status = 'KHULA HAI';
  let headlineTrain = next;
  let countdownMin = next ? Math.max(0, Math.round(next.inMin - GATE_CLOSE_BEFORE_MIN)) : null;
  let countdownLabel = next ? 'phatak band honay mein' : null;
  if (current) {
    status = 'BAND HAI';
    headlineTrain = current;
    countdownMin = Math.max(0, Math.round(current.inMin + GATE_OPEN_AFTER_MIN));
    countdownLabel = 'phatak khulnay mein (andaaza)';
  } else if (next && next.inMin - GATE_CLOSE_BEFORE_MIN <= 20) {
    status = 'BAND HONE WALA HAI';
  }
  const decorate = c => c && ({
    name: c.name, number: c.number,
    etaLiaquatpur: fmt(now + c.inMin),
    inMin: Math.round(c.inMin),
    gateClose: fmt(now + c.inMin - GATE_CLOSE_BEFORE_MIN),
    gateOpen: fmt(now + c.inMin + GATE_OPEN_AFTER_MIN),
    delayMin: c.delayMin, nextStation: c.nextStation,
    updatedAt: c.updatedAt, method: c.method,
  });
  return {
    status, source,
    countdownMin, countdownLabel,
    train: decorate(headlineTrain),
    upcoming: sorted.slice(0, 6).map(decorate),
  };
}

let cache = { at: 0, body: null };

module.exports = async (req, res) => {
  const now = pktNowMinutes();
  if (cache.body && Date.now() - cache.at < 60000) {
    res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=120');
    return res.status(200).json(cache.body);
  }
  let body;
  try {
    const r = await fetch(FEED_URL, {
      headers: { 'user-agent': 'PhatakLive/1.0 (non-commercial Liaquatpur crossing test; cached 1 req/min; credit PakTrainLive)' },
    });
    if (!r.ok) throw new Error('feed HTTP ' + r.status);
    const html = await r.text();
    const trains = parseFeed(html);
    if (!trains.length) throw new Error('feed parsed 0 trains');
    const latestUpdate = trains.map(t => t.updatedAt).filter(Boolean).sort().pop();
    const ageMin = latestUpdate ? (Date.now() - Date.parse(latestUpdate)) / 60000 : 999;
    if (ageMin > 20) throw new Error('feed stale ' + Math.round(ageMin) + ' min');

    const candidates = [];
    for (const t of trains) {
      const eta = etaAtLiaquatpur(t, now);
      if (eta) candidates.push({ ...t, inMin: eta.inMin, method: eta.method });
    }
    body = {
      ...buildStatus(candidates, now, 'live'),
      feedUpdatedAt: latestUpdate,
      feedAgeMin: Math.max(0, Math.round(ageMin)),
      liveTrainsInFeed: trains.length,
      serverTimePKT: fmt(now),
      note: 'Live GPS based. Gate has no sensor: close/open times are calculated (close 7 min before train, open 5 min after).',
    };
  } catch (e) {
    // Fallback: timetable + typical delay, clearly labelled.
    const candidates = SCHEDULED.filter(s => !s.freight).map(s => ({
      name: s.name, number: s.no, delayMin: TYPICAL_DELAY_MIN,
      nextStation: null, updatedAt: null, method: 'timetable-estimate',
      inMin: rel(hmToMin(s.arr) + TYPICAL_DELAY_MIN, now),
    })).filter(c => c.inMin > -30);
    body = {
      ...buildStatus(candidates, now, 'fallback-estimate'),
      feedUpdatedAt: null, feedAgeMin: null, liveTrainsInFeed: 0,
      serverTimePKT: fmt(now),
      note: 'Live feed unavailable (' + e.message + '). Showing timetable + typical ' +
        TYPICAL_DELAY_MIN + ' min delay estimate. This is NOT live.',
    };
  }
  cache = { at: Date.now(), body };
  res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=120');
  return res.status(200).json(body);
};
