// Phatak Live - Liaquatpur crossing status API (Vercel serverless function)
//
// Data flow:
//   Pakistan Railways GPS feed (publicly accessible) read via public live
//   tracker pages, credited on the site. Source chain:
//     1. PakTrainLive live-map (one page, all trains)
//     2. Pakistan Live Trains (trains.metro-status.com) live train pages
//        for the few Liaquatpur trains running now - added 28 Dec 2026
//        after PakTrainLive returned HTTP 403 to Vercel's servers while
//        working from a normal connection.
//   -> this function (cached 60s, so upstream load stays gentle no matter
//   how many visitors) -> status maths -> JSON.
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
const METRO_HOME = 'https://trains.metro-status.com';
const BROWSER_HEADERS = {
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
  'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'accept-language': 'en-PK,en;q=0.9',
};
const GATE_CLOSE_BEFORE_MIN = 7;
const GATE_OPEN_AFTER_MIN = 5;
const TYPICAL_DELAY_MIN = 112;
// Station is BETWEEN the two phataks, only ~1 km apart (Salman, 29 Dec
// 2026 20:47): with a long train BOTH can be closed during station stop
// and departure. Safer model: never claim rear open while train is at
// station/near; both BAND until tail clears exit + buffer.
// Confirmed by Salman 29 Dec 2026: Doosra = north (Multan/Bahawalpur)
// side, scene left; Kachari Road = south (Khanpur/Rahim Yar Khan) side,
// scene right. Train from Multan enters Doosra first, exits Kachari;
// train from Khanpur enters Kachari first, exits Doosra.
const PHATAKS = [
  { id: 'doosra', name: 'Doosra Phatak', side: 'north' },
  { id: 'kachari', name: 'Kachari Road Wala Phatak', side: 'south' },
];
const STATION_ZONE_KM = 3;   // GPS this close = train at station/phatak
const NEAR_ZONE_KM = 8;      // just passed: front gate may still be closed

// Stations north -> south through Liaquatpur, with rough running minutes
// between that station and Liaquatpur (used for through/freight trains).
// Station coordinates from PakTrainLive station data, checked 29 Dec 2026.
// Distance shown = straight-line GPS distance to Liaquatpur station
// (rail distance is a little more); labelled andaaza on the site.
const LINE = [
  { name: 'Multan Cantt', seg: 175, lat: 30.180694, lon: 71.446741 },
  { name: 'Lodhran Jn', seg: 130, lat: 29.538817, lon: 71.623284 },
  { name: 'Bahawalpur', seg: 85, lat: 29.402937, lon: 71.65158 },
  { name: 'Samasata Jn', seg: 60, lat: 29.348668, lon: 71.547347 },
  { name: 'Dera Nawab Sahib', seg: 35, lat: 29.152536, lon: 71.255436 },
  { name: 'Liaquatpur', seg: 0, lat: 28.936584, lon: 70.946109 },
  { name: 'Khanpur Jn', seg: 40, lat: 28.640073, lon: 70.649128 },
  { name: 'Rahim Yar Khan', seg: 65, lat: 28.422481, lon: 70.30298 },
  { name: 'Sadiqabad', seg: 95, lat: 28.30212, lon: 70.128168 },
  { name: 'Rohri Jn', seg: 150, lat: 27.685755, lon: 68.896448 },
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

function haversineKm(aLat, aLon, bLat, bLon) {
  const R = 6371, p = Math.PI / 180;
  const dLat = (bLat - aLat) * p, dLon = (bLon - aLon) * p;
  const x = Math.sin(dLat / 2) ** 2 +
    Math.cos(aLat * p) * Math.cos(bLat * p) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}
// Distance/speed for display. Real GPS lat/lon/speed when the source gives
// it (metro-status journey-map-train JSON, verified 29 Dec 2026: e.g.
// Fareed 37UP speed 103). PakTrainLive cards show 0 km/h for every train,
// so there we estimate from time-to-Liaquatpur x typical average speed and
// label it andaaza. Never present an estimate as live.
function gpsSide(train) {
  // Signed position along the line from real GPS: - = north (Multan side),
  // + = south (Rohri side), regardless of travel direction. A train whose
  // GPS is already on the far side has passed Liaquatpur (29 Dec 2026:
  // 313UP GPS was 73.5 km north while stale station data said Khanpur).
  if (train.lat == null || train.lon == null) return null;
  const liaq = LINE[LIAQ_IDX], north = LINE[LIAQ_IDX - 1];
  const dist = haversineKm(train.lat, train.lon, liaq.lat, liaq.lon);
  const dot = (train.lat - liaq.lat) * (north.lat - liaq.lat) +
              (train.lon - liaq.lon) * (north.lon - liaq.lon);
  return { dist, northSide: dot >= 0, signedKm: dot >= 0 ? -dist : dist };
}
function positionInfo(c) {
  const liaq = LINE[LIAQ_IDX];
  let fromSide = c.dir === 'DN'
    ? 'Multan / Bahawalpur side se aa rahi hai'
    : 'Rohri / Rahim Yar Khan side se aa rahi hai';
  if (c.lat != null && c.lon != null) {
    const g = gpsSide(c);
    const dist = g.dist;
    // Side wording follows where the train physically is, not its direction.
    fromSide = g.northSide
      ? 'Multan / Bahawalpur side se aa rahi hai'
      : 'Rohri / Rahim Yar Khan side se aa rahi hai';
    return {
      distanceKm: Math.round(dist * 10) / 10,
      speedKmh: c.speedKmh != null ? Math.round(c.speedKmh) : null,
      speedSource: 'live-gps',
      signedKm: Math.round(g.signedKm * 10) / 10, // - = north side
      fromSide,
      nearestStation: LINE.reduce((best, st) => {
        const d = haversineKm(c.lat, c.lon, st.lat, st.lon);
        return d < best.d ? { name: st.name, d } : best;
      }, { name: null, d: 1e9 }).name,
    };
  }
  const avg = (c.freight || parseInt(c.number) >= 300) ? 45 : 70;
  const dist = Math.max(0, Math.abs(c.inMin)) / 60 * avg;
  return {
    distanceKm: Math.round(dist),
    speedKmh: avg, speedSource: 'estimate',
    signedKm: Math.round((c.dir === 'DN' ? -dist : dist)),
    fromSide, nearestStation: c.nextStation || c.currentStation || null,
  };
}

// Frozen/stuck GPS detection that survives serverless cold starts
// (29 Dec 2026 21:07: 26DN GPS frozen 7.3km speed105, etaNext Khanpur
// 20:00 over an hour past, current Khanpur 40km away vs GPS 7.3km).
// Any of these contradictions => gpsStale, station timing wins.
function detectGpsStale(train, now) {
  const g = gpsSide(train);
  if (!g) return false;
  if (train.etaNextMin != null && rel(train.etaNextMin, now) < -30) return true;
  const curIdx = lineIndex(train.currentStation);
  if (curIdx >= 0 && curIdx !== LIAQ_IDX) {
    const cur = LINE[curIdx];
    const curDist = haversineKm(cur.lat, cur.lon, LINE[LIAQ_IDX].lat, LINE[LIAQ_IDX].lon);
    // Current station far but GPS near Liaquatpur (or vice versa): fields disagree.
    if (curDist > 25 && g.dist < 12) return true;
    if (curDist < 12 && g.dist > 25 && (train.speedKmh || 0) >= 15) return true;
  }
  return !!train.gpsStale;
}

// Estimate minutes-from-now when this live train reaches Liaquatpur,
// or null if it does not come through / already passed long ago.
function etaAtLiaquatpur(train, now) {
  const sched = SCHEDULED.find(s => s.no === train.number);
  const idx = lineIndex(train.nextStation);
  const curIdx = lineIndex(train.currentStation);
  const straddle = curIdx >= 0 && idx >= 0 &&
    ((curIdx < LIAQ_IDX && idx > LIAQ_IDX) ||
     (curIdx > LIAQ_IDX && idx < LIAQ_IDX));

  let base = null;
  if (straddle) {
    // Freight often reports only last despatched + next booked stop, e.g.
    // Khanpur Jn -> Samasata Jn with Liaquatpur between. That section is
    // ~100 km long, so straddle alone does NOT mean "at the phatak now"
    // (29 Dec 2026 false BAND HAI: 315UP 23.7 km away at 63 km/h).
    // Next station is beyond Liaquatpur, so ETA = next ETA - segment.
    if (train.etaNextMin != null) {
      base = { inMin: rel(train.etaNextMin - LINE[idx].seg, now), method: 'live-section' };
    } else {
      base = { inMin: 0, method: 'live-section' };
    }
  } else if (idx >= 0 && train.etaNextMin != null) {
    const seg = LINE[idx].seg;
    const before = train.dir === 'DN' ? idx < LIAQ_IDX : idx > LIAQ_IDX;
    const atLiaq = idx === LIAQ_IDX;
    const eta = atLiaq ? train.etaNextMin
      : before ? train.etaNextMin + seg
      : train.etaNextMin - seg; // already passed Liaquatpur
    base = { inMin: rel(eta, now), method: atLiaq ? 'live-next-station' : 'live-segment' };
  } else if (sched && train.delayMin != null &&
      train.delayMin > -60 && train.delayMin < 900) {
    base = { inMin: rel(hmToMin(sched.arr) + train.delayMin, now), method: 'live-delay' };
  }

  // Station occupancy (29 Dec 2026 miss): Fareed 38DN was stopped AT
  // Liaquatpur station while metro GPS was frozen 22.4 km away and the
  // site said BAND HONE WALA. Metro station ETA said 7:29 PM (arrived),
  // GPS maths overrode it. Rules now: current station = Liaquatpur, or
  // next station = Liaquatpur with ETA imminent/past, or GPS within
  // station zone => train is at the station, headline BAND, never
  // dropped as 'passed', whatever frozen GPS says.
  const g0 = gpsSide(train);
  if (detectGpsStale(train, now)) train.gpsStale = true;
  // Stale 'current station = Liaquatpur' must not resurrect a train GPS
  // shows already passed far on the exit side (303UP, 20 km north).
  const approaching0 = !g0 || (train.dir === 'DN' ? g0.northSide : !g0.northSide);
  const stationPlausible = !g0 || g0.dist <= NEAR_ZONE_KM || approaching0;
  if (curIdx === LIAQ_IDX && stationPlausible) {
    return { inMin: 0, method: 'live-station', inSection: true, atStation: true };
  }
  if (idx === LIAQ_IDX && train.etaNextMin != null && stationPlausible) {
    const relEta = rel(train.etaNextMin, now);
    if (relEta <= 7 && relEta >= -25) {
      return { inMin: Math.max(-5, relEta), method: 'live-station', inSection: true, atStation: true };
    }
  }
  if (g0 && g0.dist <= STATION_ZONE_KM) {
    const spd0 = train.speedKmh;
    const approaching0 = train.dir === 'DN' ? g0.northSide : !g0.northSide;
    const mins0 = (spd0 != null && spd0 >= 15)
      ? g0.dist * 1.1 / Math.min(110, Math.max(25, spd0)) * 60 : 0;
    return { inMin: approaching0 ? mins0 : -mins0, method: 'live-station', inSection: true, atStation: true };
  }

  // GPS correction: real distance/speed overrides station maths whenever
  // they disagree. A train cannot arrive sooner than distance/speed, and
  // one already on the far side has passed, whatever stale station
  // fields say.
  const g = gpsSide(train);
  if (g) {
    const approaching = train.dir === 'DN' ? g.northSide : !g.northSide;
    const freight = train.freight || parseInt(train.number) >= 300;
    const typical = freight ? 45 : 70;
    const spd = train.speedKmh;
    const effSpeed = (spd != null && spd >= 15)
      ? Math.min(110, Math.max(25, spd)) : typical;
    // Straight-line GPS km -> rail km is a little more (~10%).
    const gpsMin = g.dist * 1.1 / effSpeed * 60;
    if (!approaching && g.dist > STATION_ZONE_KM) {
      // Already passed Liaquatpur. Just passed (<=8 km, moving): front
      // phatak may still be closed for the tail, keep it. Far passed or
      // parked beyond: drop.
      if (g.dist <= NEAR_ZONE_KM && ((spd != null && spd >= 15) || train.gpsStale)) {
        // Just passed / tail window: keep BAND until inMin -12 (21:07
        // regression flipped KHULA at -5 while train still passing).
        return { inMin: -Math.min(12, Math.max(1, gpsMin)), method: 'live-gps', inSection: true, atStation: false };
      }
      const passedMin = -Math.max(1, gpsMin);
      return passedMin < -30 ? null
        : { inMin: passedMin, method: 'live-gps', inSection: false };
    }
    const near = g.dist <= 8;
    let inMin, method;
    if (!base || straddle) {
      // Section maths is too coarse; GPS distance/speed is the ETA.
      // Stopped/slow train: typical-speed ETA is optimistic, add buffer.
      inMin = (spd != null && spd >= 15) ? gpsMin : gpsMin + 10;
      method = near && straddle ? 'live-section' : 'live-gps';
    } else if (base.inMin < gpsMin - 10) {
      inMin = gpsMin; method = 'live-gps'; // cannot beat distance/speed
    } else if (base.inMin > gpsMin + 30) {
      inMin = gpsMin + 10; method = 'live-gps'; // station ETA far too late
    } else {
      inMin = base.inMin; method = base.method;
    }
    if (inMin < -30) return null;
    return { inMin, method, inSection: near && (straddle || inMin <= 7) };
  }

  if (!base || base.inMin < -30) return null;
  // No GPS: straddle with no next ETA keeps the cautious "now", otherwise
  // the segment ETA stands; inSection only when that ETA is imminent.
  return { ...base, inSection: straddle && base.inMin <= 7 };
}


// ---- Source 2: Pakistan Live Trains (trains.metro-status.com) ----
// Public server-rendered live pages: next station, ETA, delay, updated-ago.
function metric(html, name) {
  const m = html.match(new RegExp('data-metric="' + name + '"[^>]*>([\\s\\S]{0,80}?)<'));
  return m ? m[1].replace(/\s+/g, ' ').trim() : null;
}
function parseMetroTrainPage(html, sched) {
  const status = metric(html, 'status') || '';
  const nextStation = metric(html, 'next-station');
  const etaTxt = metric(html, 'eta');
  const devTxt = metric(html, 'deviation') || '';
  const agoTxt = metric(html, 'updated-ago') || '';
  let delay = null;
  const dm = devTxt.match(/(?:(\d+)\s*hr)?\s*(\d+)\s*min/);
  if (dm) {
    delay = (+(dm[1] || 0)) * 60 + (+dm[2]);
    if (/early/i.test(status)) delay = -delay;
    else if (!/delay/i.test(status) && delay > 0) delay = delay; // deviation magnitude
  } else if (/on time/i.test(status)) delay = 0;
  let ageMin = null;
  if (/just now/i.test(agoTxt)) ageMin = 0;
  else {
    const am = agoTxt.match(/(\d+)\s*min/);
    const ah = agoTxt.match(/(\d+)\s*(?:hr|hour)/);
    if (am) ageMin = +am[1]; else if (ah) ageMin = +ah[1] * 60;
  }
  if (!nextStation && delay == null) return null;
  let gps = {};
  const gm = html.match(/id="journey-map-train"[^>]*>(\{[^<]*\})<\/script>/);
  if (gm) { try { gps = JSON.parse(gm[1]); } catch (e) { gps = {}; } }
  return {
    lat: typeof gps.lat === 'number' ? gps.lat : null,
    lon: typeof gps.lon === 'number' ? gps.lon : null,
    speedKmh: typeof gps.speed === 'number' ? gps.speed : null,
    name: sched.name, number: sched.no, dir: sched.dir,
    freight: !!sched.freight,
    delayMin: delay,
    currentStation: metric(html, 'current-station') || null,
    nextStation: nextStation || null,
    etaNextMin: etaTxt ? parseClock(etaTxt) : null,
    updatedAt: null, ageMin, live: true,
  };
}

// Through passenger trains that pass Liaquatpur without stopping (they
// close the gate too) plus freight/light ids 300-599 are scanned in rotation:
// a few live pages per minute, results remembered for 12 minutes, so the
// whole pool is covered every few minutes without hammering the source.
// Added 29 Dec 2026 after an unscheduled freight (ZBKH 330DN) closed the
// gate while the site said KHULA HAI.
const THROUGH_IDS = [5, 6, 7, 8, 9, 10, 15, 16, 27, 28, 41, 42, 45, 46];
const extraCache = new Map(); // path -> {train, at}
function extraTrainMeta(card) {
  const id = card.id;
  const dir = id % 2 === 1 ? 'UP' : 'DN';
  const freight = id >= 300 && id < 600;
  let name;
  if (freight) {
    const code = (card.search.match(/^([a-z ]+?)(?:\s*\(|\s+\d)/i) || [])[1];
    name = 'Freight ' + (code ? code.trim().toUpperCase() : '');
  } else {
    name = card.search.replace(new RegExp('\\s*' + id + '(up|dn)\\b.*$', 'i'), '')
      .trim().replace(/\b\w/g, c => c.toUpperCase());
  }
  return { name: name.trim(), no: id + dir, dir, freight };
}
async function fetchMetroTrains(now) {
  const r = await fetch(METRO_HOME + '/', {
    headers: BROWSER_HEADERS, signal: AbortSignal.timeout(10000),
  });
  if (!r.ok) throw new Error('metro HTTP ' + r.status);
  const home = await r.text();
  // Map train number -> live page path from the running-trains list, and
  // collect every running card (id + search text) for the freight scan.
  const byNumber = {};
  const cards = [];
  const seenPath = new Set();
  const cardRe = /href="(\/live\/[^"]+\/)"[^>]*data-status="running"[^>]*data-pakrail-id="(\d+)"[^>]*data-search="([^"]*)"/g;
  let m;
  while ((m = cardRe.exec(home))) {
    const seg = home.slice(m.index, m.index + 1800);
    const num = seg.match(/font-mono[^>]*>([^<]+)<\/span>/);
    if (num) byNumber[num[1].trim().toUpperCase()] = m[1];
    if (!seenPath.has(m[1])) {
      seenPath.add(m[1]);
      cards.push({ path: m[1], id: +m[2], search: m[3] });
    }
  }
  // Only fetch live pages for Liaquatpur trains in a plausible window,
  // nearest first, capped - gentle on the source, cached 60s here.
  const wanted = SCHEDULED
    .filter(s => byNumber[s.no])
    .map(s => ({ s, relArr: rel(hmToMin(s.arr), now) }))
    .filter(x => x.relArr > -420 && x.relArr < 540)
    .sort((a, b) => Math.abs(a.relArr + 60) - Math.abs(b.relArr + 60))
    .slice(0, 6);
  if (!wanted.length) throw new Error('metro: no Liaquatpur trains running');
  const fetchPage = async (path, meta) => {
    try {
      const pr = await fetch(METRO_HOME + path, {
        headers: BROWSER_HEADERS, signal: AbortSignal.timeout(10000),
      });
      if (!pr.ok) return null;
      return parseMetroTrainPage(await pr.text(), meta);
    } catch (e) { return null; }
  };
  const pages = await Promise.all(wanted.map(({ s }) => fetchPage(byNumber[s.no], s)));

  // ALL mainline passenger trains (id<=48, Karachi-Lahore/Peshawar line
  // through Liaquatpur) checked, not only scheduled/through rotation:
  // 29 Dec 2026 station train was missed by rotation + frozen GPS.
  // Far trains rechecked every 5 min, near trains every minute, so
  // upstream load stays gentle after the first sweep.
  const scheduledNos = new Set(SCHEDULED.map(s => s.no));
  const passengerCards = cards.filter(c => c.id <= 48 &&
    !scheduledNos.has(c.id + (c.id % 2 === 1 ? 'UP' : 'DN')));
  const passengerJobs = passengerCards.filter(c => {
    const v = extraCache.get(c.path);
    return !v || v.near || Date.now() - v.at > 5 * 60000;
  }).map(c => ({ path: c.path, meta: extraTrainMeta(c) }));
  const passengerFresh = await Promise.all(passengerJobs.map(async j => {
    const t = await fetchPage(j.path, j.meta);
    if (t) {
      const eta = etaAtLiaquatpur(t, now);
      const g = gpsSide(t);
      extraCache.set(j.path, { train: t, at: Date.now(),
        near: !!((eta && eta.inMin < 180) || (g && g.dist < 150)) });
    }
    return t;
  }));
  const passengerCached = passengerCards
    .map(c => extraCache.get(c.path)).filter(Boolean).map(v => v.train);
  // Freight scan in rotation (see extraTrainMeta note).
  const pool = cards.filter(c =>
    (c.id >= 300 && c.id < 600) &&
    !scheduledNos.has(c.id + (c.id % 2 === 1 ? 'UP' : 'DN')));
  const BATCH = 6;
  const batches = Math.max(1, Math.ceil(pool.length / BATCH));
  const slot = Math.floor(Date.now() / 60000) % batches;
  const batch = pool.slice(slot * BATCH, slot * BATCH + BATCH);
  // Trains already known to be near Liaquatpur get rechecked every minute.
  const nearPaths = [...extraCache.entries()]
    .filter(([, v]) => Date.now() - v.at < 12 * 60000 && v.near)
    .map(([p]) => p).filter(p => !batch.some(c => c.path === p));
  const extraJobs = [
    ...batch.map(c => ({ path: c.path, meta: extraTrainMeta(c) })),
    ...nearPaths.map(p => {
      const c = cards.find(x => x.path === p);
      return c ? { path: p, meta: extraTrainMeta(c) } : null;
    }).filter(Boolean),
  ];
  const extraFresh = await Promise.all(extraJobs.map(async j => {
    const t = await fetchPage(j.path, j.meta);
    if (t) {
      const eta = etaAtLiaquatpur(t, now);
      extraCache.set(j.path, { train: t, at: Date.now(), near: !!(eta && eta.inMin < 180) });
    }
    return t;
  }));
  for (const [p, v] of extraCache) {
    if (Date.now() - v.at > 12 * 60000) extraCache.delete(p);
  }
  const freightPaths = new Set(pool.map(c => c.path));
  const extraTrains = [...extraCache.entries()]
    .filter(([path]) => freightPaths.has(path)).map(([, v]) => v.train);
  const trains = [...pages.filter(Boolean), ...passengerCached, ...extraTrains];
  if (!trains.length) throw new Error('metro: live pages unparsable');
  const ages = trains.map(x => x.ageMin).filter(a => a != null);
  const ageMin = ages.length ? Math.min(...ages) : 999;
  if (ageMin > 20) throw new Error('metro feed stale ' + ageMin + ' min');
  return {
    trains, ageMin,
    feedSource: 'Pakistan Live Trains (trains.metro-status.com)',
    freightScan: { pool: pool.length, batch: batch.length, remembered: extraTrains.length, passengerChecked: passengerCached.length },
  };
}
async function fetchPakTrainLive() {
  const r = await fetch(FEED_URL, {
    headers: BROWSER_HEADERS, signal: AbortSignal.timeout(10000),
  });
  if (!r.ok) throw new Error('feed HTTP ' + r.status);
  const trains = parseFeed(await r.text());
  if (!trains.length) throw new Error('feed parsed 0 trains');
  const latestUpdate = trains.map(x => x.updatedAt).filter(Boolean).sort().pop();
  const ageMin = latestUpdate ? (Date.now() - Date.parse(latestUpdate)) / 60000 : 999;
  if (ageMin > 20) throw new Error('feed stale ' + Math.round(ageMin) + ' min');
  return { trains, ageMin, feedUpdatedAt: latestUpdate, feedSource: 'PakTrainLive' };
}

function buildStatus(candidates, now, source) {
  // candidates: [{name, number, inMin, delayMin, nextStation, updatedAt, method}]
  const sorted = candidates
    .filter(c => c.inMin > -30 && c.inMin < 720)
    .sort((a, b) => a.inMin - b.inMin);
  // BAND HAI only when the train is genuinely at the gate window AND,
  // where GPS distance is known, physically near. A far train must never
  // headline as BAND HAI (false-band destroys trust); it warns instead
  // via BAND HONE WALA HAI below.
  const current = sorted.find(c => {
    const tail = c.inSection && c.inMin >= -12 && c.inMin <= 0 &&
      (!gpsSide(c) || gpsSide(c).dist <= 8);
    if (!tail && !(c.inMin - GATE_CLOSE_BEFORE_MIN <= 0 &&
          c.inMin + GATE_OPEN_AFTER_MIN >= 0)) return false;
    const g = gpsSide(c);
    return !g || g.dist <= 12 || c.inSection;
  });
  const next = sorted.find(c => c.inMin - GATE_CLOSE_BEFORE_MIN > 0) || null;

  let status = 'KHULA HAI';
  let headlineTrain = next;
  let countdownMin = next ? Math.max(0, Math.round(next.inMin - GATE_CLOSE_BEFORE_MIN)) : null;
  let countdownLabel = next ? 'phatak band honay mein' : null;
  if (current) {
    status = 'BAND HAI';
    headlineTrain = current;
    countdownMin = Math.max(0, Math.round(current.inMin + (current.inMin < 0 ? 12 : GATE_OPEN_AFTER_MIN)));
    countdownLabel = 'phatak khulnay mein (andaaza)';
  } else if (next && next.inMin - GATE_CLOSE_BEFORE_MIN <= 20) {
    status = 'BAND HONE WALA HAI';
  }
  const decorate = c => c && ({
    name: c.name, number: c.number, dir: c.dir || null,
    etaLiaquatpur: fmt(now + c.inMin),
    inMin: Math.round(c.inMin),
    gateClose: fmt(now + c.inMin - GATE_CLOSE_BEFORE_MIN),
    gateOpen: fmt(now + c.inMin + GATE_OPEN_AFTER_MIN),
    delayMin: c.delayMin, nextStation: c.nextStation,
    currentStation: c.currentStation || null,
    freight: !!c.freight,
    atStation: !!c.atStation,
    gpsStale: !!c.gpsStale || (!!c.atStation && c.lat != null && gpsSide(c) && gpsSide(c).dist > 8),
    stopping: SCHEDULED.some(x => x.no === c.number),
    inSection: c.inSection != null ? !!c.inSection : c.method === 'live-section',
    updatedAt: c.updatedAt, method: c.method,
    ...positionInfo(c),
  });
  const upcoming = sorted.slice(0, 6).map(decorate);
  return {
    status, source,
    countdownMin, countdownLabel,
    train: decorate(headlineTrain),
    upcoming,
    phataks: computePhataks(upcoming, now),
  };
}

// ---- Per-phatak status (station between phataks, ~1 km apart) ----
// Entry closes ~7 min before station ETA, exit ~5 min before (only
// ~2 min later: 1 km apart). At station stopped/departing: BOTH BAND
// (long train can block both; do not claim rear open). Both stay BAND
// until tail clears exit + buffer; uncertain = keep BAND longer rather
// than false KHULA. Through: entry BAND -> exit BAND -> both open
// after tail, exit last.
function computePhataks(trains, now) {
  const rank = { 'BAND HAI': 3, 'BAND HONE WALA HAI': 2, 'KHULA HAI': 1 };
  return PHATAKS.map(ph => {
    let best = null;
    for (const t of trains || []) {
      if (!t || t.inMin == null || t.inMin < -30 || t.inMin >= 720) continue;
      const entrySide = t.dir === 'UP' ? 'south' : 'north';
      const isEntry = ph.side === entrySide;
      const stopping = t.stopping || SCHEDULED.some(x => x.no === t.number);
      let closeAt = isEntry ? t.inMin - GATE_CLOSE_BEFORE_MIN : t.inMin - 5; // ~1km apart: exit closes ~2 min after entry
      let openAt = isEntry ? t.inMin + (stopping ? 7 : 4) : t.inMin + (stopping ? 9 : 6); // tail clears exit last + buffer
      let status, countdownMin, label;
      const atStation = t.atStation || (t.distanceKm != null && t.distanceKm <= STATION_ZONE_KM);
      const passedFar = t.distanceKm != null && t.distanceKm > 8 &&
        t.signedKm != null && (t.dir === 'UP' ? t.signedKm < -8 : t.signedKm > 8);
      const tailWindow = t.inSection && t.inMin >= -12 && t.inMin <= 0 &&
        (t.distanceKm == null || t.distanceKm <= 8);
      if (atStation) {
        // ~1 km between phataks + long train: BOTH band ho sakte hain.
        // Never claim rear open while train at station/departing.
        status = 'BAND HAI';
        const moving = t.speedKmh != null && t.speedKmh >= 15;
        countdownMin = moving ? (isEntry ? 4 : 5) : Math.max(3, Math.round(openAt));
        label = 'dono phatak band ho sakte hain, fasla sirf ~1 km; khulnay mein (andaaza)';
      } else if (tailWindow) {
        status = 'BAND HAI'; countdownMin = Math.max(0, Math.round(t.inMin + 12));
        label = 'train guzar rahi hai; khulnay mein (andaaza)';
      } else if (passedFar) {
        continue; // tail long clear, this train no longer closes either gate
      } else if (closeAt <= 0 && openAt >= 0 &&
          (t.distanceKm == null || t.distanceKm <= 12 || t.inSection)) {
        status = 'BAND HAI'; countdownMin = Math.max(0, Math.round(openAt));
        label = 'phatak khulnay mein (andaaza)';
      } else if (closeAt > 0 && closeAt <= 20) {
        status = 'BAND HONE WALA HAI'; countdownMin = Math.round(closeAt);
        label = 'phatak band honay mein';
      } else if (closeAt <= 0) {
        // Gate-close time reached but train physically far (stale GPS):
        // warn, never false BAND.
        status = 'BAND HONE WALA HAI'; countdownMin = 0;
        label = 'phatak band honay mein';
      } else {
        status = 'KHULA HAI'; countdownMin = Math.round(closeAt);
        label = 'phatak band honay mein';
      }
      const cand = {
        id: ph.id, name: ph.name, side: ph.side, status,
        countdownMin, countdownLabel: label,
        gateClose: closeAt == null ? null : fmt(now + closeAt),
        gateOpen: openAt == null ? null : fmt(now + openAt),
        trainNumber: t.number, trainName: t.name,
        role: isEntry ? 'entry' : 'exit',
      };
      if (!best || rank[cand.status] > rank[best.status] ||
          (rank[cand.status] === rank[best.status] &&
           (cand.countdownMin ?? 999) < (best.countdownMin ?? 999))) best = cand;
    }
    return best || {
      id: ph.id, name: ph.name, side: ph.side, status: 'KHULA HAI',
      countdownMin: null, countdownLabel: null, gateClose: null,
      gateOpen: null, trainNumber: null, trainName: null, role: null,
    };
  });
}

// ---- Final consistency guard (added 29 Dec 2026, Salman's order: ----
// "ab iss type ka masla nae aana chahea"). Whatever the feed maths above
// produced, the payload that leaves this function must not contradict
// itself: status vs distance/speed/ETA, countdown vs gate times, side
// wording vs GPS side, passed trains, stale data labelled live. If a
// contradiction slips through, the guard corrects it here instead of
// shipping it. False KHULA is the dangerous direction, false BAND
// destroys trust; both are blocked.
function consistencyGuard(body, now) {
  const approaching = t => !t.dir || t.signedKm == null ||
    (t.dir === 'DN' ? t.signedKm <= 3 : t.signedKm >= -3);
  const sanitize = t => {
    if (!t) return t;
    // ETA must be physically possible for GPS distance/speed.
    if (!t.atStation && t.speedSource === 'live-gps' && t.distanceKm != null &&
        t.speedKmh != null && t.speedKmh >= 15 && approaching(t)) {
      const gpsMin = t.distanceKm * 1.1 / Math.min(110, Math.max(25, t.speedKmh)) * 60;
      if (t.inMin < gpsMin - 10) t.inMin = Math.round(gpsMin);
      else if (t.inMin > gpsMin + 45) t.inMin = Math.round(gpsMin + 10);
    }
    // inSection only when genuinely at the crossing (station-ETA
    // occupancy with frozen GPS is the exception: train is there,
    // GPS position is stale).
    if (t.atStation && t.distanceKm != null && t.distanceKm > 8) t.gpsStale = true;
    if (!t.atStation && t.distanceKm != null && t.distanceKm > 8) t.inSection = false;
    // Side wording follows signed GPS position.
    if (t.atStation || (t.distanceKm != null && t.distanceKm <= 1)) {
      t.fromSide = 'Train Liaquatpur station par hai';
    } else if (t.speedSource === 'live-gps' && t.signedKm != null) {
      t.fromSide = t.signedKm < 0
        ? 'Multan / Bahawalpur side se aa rahi hai'
        : 'Rohri / Rahim Yar Khan side se aa rahi hai';
    }
    // Clock strings always recomputed from inMin: never stale/mismatched.
    t.etaLiaquatpur = fmt(now + t.inMin);
    t.gateClose = fmt(now + t.inMin - GATE_CLOSE_BEFORE_MIN);
    t.gateOpen = fmt(now + t.inMin + GATE_OPEN_AFTER_MIN);
    return t;
  };
  // Drop passed/invalid trains, dedupe by number, sort by ETA.
  const seen = new Set();
  body.upcoming = (body.upcoming || []).map(sanitize).filter(t => {
    if (!t || t.inMin < -30 || t.inMin >= 720) return false;
    if (t.inMin < -12 && !t.atStation) return false;
    if (!t.atStation && !(t.inSection && t.distanceKm <= 8) &&
        t.speedSource === 'live-gps' && t.distanceKm > 3 && !approaching(t)) return false;
    if (seen.has(t.number)) return false;
    seen.add(t.number);
    return true;
  }).sort((a, b) => a.inMin - b.inMin).slice(0, 6);

  // Re-derive headline/status/countdown from sanitized trains only.
  const inGateWindow = t => (t.inMin - GATE_CLOSE_BEFORE_MIN <= 0 &&
    t.inMin + GATE_OPEN_AFTER_MIN >= 0) ||
    (t.inSection && t.inMin >= -12 && t.inMin <= 0 &&
     (t.distanceKm == null || t.distanceKm <= 8));
  const nearEnough = t => t.distanceKm == null || t.distanceKm <= 12 || t.inSection;
  const current = body.upcoming.find(t => inGateWindow(t) && nearEnough(t));
  const next = body.upcoming.find(t => t.inMin - GATE_CLOSE_BEFORE_MIN > 0) || null;
  // A close, fast, approaching train can never headline KHULA HAI.
  const imminent = body.upcoming.find(t => approaching(t) &&
    ((t.distanceKm != null && t.distanceKm < 5 && (t.speedKmh || 0) >= 15 && t.inMin >= -12) ||
     (t.inSection && t.inMin >= -12)));
  if (current) {
    body.status = 'BAND HAI';
    body.train = current;
    body.countdownMin = Math.max(0, Math.round(current.inMin + (current.inMin < 0 ? 12 : GATE_OPEN_AFTER_MIN)));
    body.countdownLabel = 'phatak khulnay mein (andaaza)';
  } else if (imminent) {
    body.status = imminent.inMin <= GATE_CLOSE_BEFORE_MIN ? 'BAND HAI' : 'BAND HONE WALA HAI';
    body.train = imminent;
    body.countdownMin = body.status === 'BAND HAI'
      ? Math.max(0, Math.round(imminent.inMin + GATE_OPEN_AFTER_MIN))
      : Math.max(0, Math.round(imminent.inMin - GATE_CLOSE_BEFORE_MIN));
    body.countdownLabel = body.status === 'BAND HAI'
      ? 'phatak khulnay mein (andaaza)' : 'phatak band honay mein';
  } else if (next) {
    body.train = next;
    body.status = next.inMin - GATE_CLOSE_BEFORE_MIN <= 20
      ? 'BAND HONE WALA HAI' : 'KHULA HAI';
    body.countdownMin = Math.max(0, Math.round(next.inMin - GATE_CLOSE_BEFORE_MIN));
    body.countdownLabel = 'phatak band honay mein';
  } else {
    body.status = 'KHULA HAI';
    body.train = body.upcoming[0] || null;
    body.countdownMin = null;
    body.countdownLabel = null;
  }
  // Per-phatak headline: worst phatak wins. Both BAND at station is
  // the safer model (~1 km apart, long train).
  body.phataks = computePhataks(body.upcoming, now);
  if (body.upcoming.length) {
    const rank = { 'BAND HAI': 3, 'BAND HONE WALA HAI': 2, 'KHULA HAI': 1 };
    const worst = [...body.phataks].sort((a, b) =>
      rank[b.status] - rank[a.status] ||
      (a.countdownMin ?? 999) - (b.countdownMin ?? 999))[0];
    const worstTrain = body.upcoming.find(t => t.number === worst.trainNumber);
    if (worstTrain) {
      body.status = worst.status;
      body.train = worstTrain;
      body.countdownMin = worst.countdownMin;
      body.countdownLabel = worst.countdownLabel;
    }
  }
  // Stale data is never labelled live.
  if (body.source === 'live' && body.feedAgeMin != null && body.feedAgeMin > 20) {
    body.source = 'fallback-estimate';
    body.note = (body.note || '') + ' Feed purana hai, ye live nahi, andaaza hai.';
  }
  body.guardChecked = true;
  return body;
}


// ---- Ghost scheduled trains (31 Dec 2026, Salman approved) ----
// Shak ho to KHULA kabhi nahi. 30 Dec 16:25 gate BAND tha, scheduled
// freight 305UP (16:30) live feed mein thi hi nahi (GPS report nahi),
// website ne KHULA keh diya. Rule: scheduled train ka window qareeb ho
// aur live data mein woh train na mile => BAND HO SAKTA HAI warning,
// KHULA nahi. Freight window zyada wide (freight early/late bohat hoti
// hai, aksar GPS report nahi karti); passenger window chhota kyun ke
// passenger aam taur par late hoti hai aur feed mein mil jati hai.
function ghostTrains(now, liveNumbers) {
  const live = new Set(liveNumbers || []);
  const ghosts = [];
  for (const s of SCHEDULED) {
    if (live.has(s.no)) continue;
    const r = rel(hmToMin(s.arr), now); // + = scheduled time abhi aana hai
    const win = s.freight ? { before: 20, after: 60 } : { before: 12, after: 35 };
    if (r <= win.before && r >= -win.after) {
      ghosts.push({
        name: s.name, number: s.no, dir: s.dir, freight: !!s.freight,
        scheduledAt: fmt(hmToMin(s.arr)), relMin: r,
        windowEndsInMin: r + win.after,
        reason: 'scheduled train, live data nahi',
      });
    }
  }
  return ghosts.sort((a,b)=>Math.abs(a.relMin)-Math.abs(b.relMin));
}
function applyWarning(body, now) {
  const ghosts = body.ghosts || [];
  const staleNear = (body.upcoming||[]).some(t=>t.gpsStale && t.distanceKm!=null && t.distanceKm<=25 && t.inMin>=-12 && t.inMin<=30);
  const scan = body.freightScan;
  const scanRecent = !!(scan && scan.batch > 0);
  // Confidence label: pakka live / andaaza / data nahi — ehtiyat
  if (body.source !== 'live' || ghosts.length) body.confidence = 'data nahi — ehtiyat';
  else if ((body.feedAgeMin==null || body.feedAgeMin<=5) && !staleNear && scanRecent && body.sourcesAgree !== false) body.confidence = 'pakka live';
  else body.confidence = 'andaaza';
  body.confidenceNote = body.confidence==='pakka live'
    ? 'Live data fresh hai, koi scheduled train ghayab nahi.'
    : body.confidence==='andaaza'
    ? 'Live data hai lekin kuch cheez pakki nahi (GPS purana / scan / source farq). Gate dekh kar jayein.'
    : 'Scheduled train ka live data nahi mila ya feed band hai. BAND HO SAKTA HAI, ehtiyat karein.';
  if (ghosts.length && body.status === 'KHULA HAI') {
    const g = ghosts[0];
    body.status = 'BAND HO SAKTA HAI';
    body.countdownMin = Math.max(0, Math.round(g.windowEndsInMin));
    body.countdownLabel = 'scheduled train, live data nahi — ehtiyat window baqi (andaaza)';
    body.warning = 'BAND HO SAKTA HAI — ' + g.name + ' ' + g.number +
      ' scheduled ' + g.scheduledAt + ', live data nahi mila. Gate band ho sakta hai, overpass behtar hai.';
    body.train = {
      name: g.name, number: g.number, dir: g.dir, freight: g.freight,
      etaLiaquatpur: g.scheduledAt, inMin: g.relMin,
      gateClose: fmt(now + g.relMin - GATE_CLOSE_BEFORE_MIN),
      gateOpen: fmt(now + g.relMin + GATE_OPEN_AFTER_MIN),
      delayMin: null, nextStation: null, currentStation: null,
      atStation: false, gpsStale: false, stopping: true, inSection: false,
      updatedAt: null, method: 'scheduled-ghost', ghost: true,
      distanceKm: null, speedKmh: null, speedSource: 'none',
      signedKm: null, fromSide: 'Scheduled train hai, live position nahi mili',
      nearestStation: null,
    };
    body.phataks = PHATAKS.map(ph=>({
      id: ph.id, name: ph.name, side: ph.side, status: 'BAND HO SAKTA HAI',
      countdownMin: body.countdownMin, countdownLabel: body.countdownLabel,
      gateClose: body.train.gateClose, gateOpen: body.train.gateOpen,
      trainNumber: g.number, trainName: g.name, role: null, ghost: true,
    }));
  } else if (ghosts.length) {
    body.warning = 'Scheduled train ' + ghosts[0].number + ' ka live data nahi mila — ehtiyat.';
  }
  // Data record (learning): har response apni prediction record karta hai
  // taake feedback se match ho sake. Server par free storage nahi hai,
  // is liye record payload mein aata hai aur feedback message mein jata
  // hai; local log file mein Salman/Muse record karte hain.
  body.record = {
    atPKT: fmt(now), status: body.status, confidence: body.confidence,
    train: body.train ? body.train.number : null,
    ghosts: ghosts.map(g=>g.number),
    feedAgeMin: body.feedAgeMin != null ? body.feedAgeMin : null,
    source: body.source,
  };
  return body;
}

// ---- Aaj ki scheduled trains + busy hours (andaaza) ----
// Sirf timetable hai: asal train late/early ho sakti hai, goods train
// schedule ke baghair bhi aa sakti hai. passed = scheduled time guzar gaya,
// next = agli scheduled train.
function todayTrains(now) {
  const list = SCHEDULED.map(s => {
    const arrMin = hmToMin(s.arr);
    return {
      name: s.name, number: s.no, dir: s.dir, freight: !!s.freight,
      scheduledAt: fmt(arrMin), arrMin,
      state: arrMin < now ? 'passed' : 'upcoming',
    };
  }).sort((a, b) => a.arrMin - b.arrMin);
  const nx = list.find(t => t.state === 'upcoming');
  if (nx) nx.state = 'next';
  return list.map(({ arrMin, ...t }) => t);
}
function busyHours() {
  const counts = new Array(24).fill(0);
  for (const s of SCHEDULED) counts[Math.floor(hmToMin(s.arr) / 60)]++;
  return counts.map((count, hour) => ({ hour, label: fmt(hour * 60), count }));
}

let cache = { at: 0, body: null };
const gpsTrack = new Map(); // number -> {lat, lon, since}
function annotateGpsStaleness(trains) {
  // Frozen GPS (same coords, speed >15, >3 min) is not fresh live data:
  // flag it so UI labels it purana and station ETA can win.
  for (const t of trains) {
    if (detectGpsStale(t, pktNowMinutes())) t.gpsStale = true;
    if (t.lat == null || t.lon == null) continue;
    const prev = gpsTrack.get(t.number);
    if (prev && prev.lat === t.lat && prev.lon === t.lon) {
      if (Date.now() - prev.since > 3 * 60000 && (t.speedKmh || 0) >= 15) t.gpsStale = true;
    } else {
      gpsTrack.set(t.number, { lat: t.lat, lon: t.lon, since: Date.now() });
    }
  }
}

module.exports = async (req, res) => {
  const now = pktNowMinutes();
  if (cache.body && Date.now() - cache.at < 60000) {
    res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=120');
    return res.status(200).json(cache.body);
  }
  let body;
  try {
    let feed, feedErr = '', sourcesAgree = null;
    const settled = await Promise.allSettled([fetchPakTrainLive(), fetchMetroTrains(now)]);
    const pak = settled[0].status === 'fulfilled' ? settled[0].value : null;
    const metro = settled[1].status === 'fulfilled' ? settled[1].value : null;
    if (!pak && !metro) throw new Error(settled.map(x => x.reason && x.reason.message).join('; '));
    // Prefer metro (has GPS); PakTrainLive cross-checks station ETA.
    feed = metro || pak;
    if (pak && metro) {
      const pakByNo = new Map(pak.trains.map(t => [t.number, t]));
      let compared = 0, disagreed = 0;
      for (const t of metro.trains) {
        const q = pakByNo.get(t.number);
        if (q && q.etaNextMin != null && t.etaNextMin != null &&
            q.nextStation && t.nextStation &&
            q.nextStation.replace(/\.$/,'') === t.nextStation.replace(/\.$/,'')) {
          compared++;
          if (Math.abs(rel(q.etaNextMin, now) - rel(t.etaNextMin, now)) > 20) {
            disagreed++; t.gpsStale = true;
          }
        }
      }
      sourcesAgree = compared ? disagreed === 0 : null;
      feed.feedSource = metro.feedSource + ' + PakTrainLive cross-check';
    }
    annotateGpsStaleness(feed.trains);
    const candidates = [];
    for (const t of feed.trains) {
      const eta = etaAtLiaquatpur(t, now);
      if (eta) candidates.push({ ...t, inMin: eta.inMin, method: eta.method, inSection: eta.inSection, atStation: !!eta.atStation });
    }
    if (!candidates.length) throw new Error('live feed ok but no Liaquatpur trains in window');
    body = {
      ...buildStatus(candidates, now, 'live'),
      feedSource: feed.feedSource,
      feedUpdatedAt: feed.feedUpdatedAt || null,
      feedAgeMin: Math.max(0, Math.round(feed.ageMin)),
      liveTrainsInFeed: feed.trains.length,
      freightScan: feed.freightScan || null, sourcesAgree,
      ghosts: ghostTrains(now, feed.trains.map(t=>t.number)),
      serverTimePKT: fmt(now),
      note: 'Live GPS based via ' + feed.feedSource + '. Gate has no sensor: close/open times are calculated andaaza. All mainline passenger trains are checked; freight is scanned in rotation, so a freight train can still be missed for a few minutes. Station dono phatakon ke darmiyan hai, fasla sirf ~1 km: train station par ho to dono band ho sakte hain.',
    };
  } catch (e) {
    // Fallback: timetable + typical delay, clearly labelled.
    const candidates = SCHEDULED.filter(s => !s.freight).map(s => ({
      name: s.name, number: s.no, dir: s.dir, delayMin: TYPICAL_DELAY_MIN,
      nextStation: null, updatedAt: null, method: 'timetable-estimate',
      inMin: rel(hmToMin(s.arr) + TYPICAL_DELAY_MIN, now),
    })).filter(c => c.inMin > -30);
    body = {
      ...buildStatus(candidates, now, 'fallback-estimate'),
      feedUpdatedAt: null, feedAgeMin: null, liveTrainsInFeed: 0,
      ghosts: ghostTrains(now, []), freightScan: null, sourcesAgree: null,
      serverTimePKT: fmt(now),
      note: 'Live feed unavailable (' + e.message + '). Showing timetable + typical ' +
        TYPICAL_DELAY_MIN + ' min delay estimate. This is NOT live.',
    };
  }
  body = consistencyGuard(body, now);
  body = applyWarning(body, now);
  body.todayTrains = todayTrains(now);
  body.busyHours = busyHours();
  cache = { at: Date.now(), body };
  res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=120');
  return res.status(200).json(body);
};

// Exposed for local tests only; Vercel uses the default handler above.
module.exports._test = { etaAtLiaquatpur, buildStatus, extraTrainMeta, parseMetroTrainPage, positionInfo, haversineKm, consistencyGuard, computePhataks, detectGpsStale, ghostTrains, applyWarning, todayTrains, busyHours, SCHEDULED, extraTrainMeta2: extraTrainMeta, PHATAKS, LINE };
