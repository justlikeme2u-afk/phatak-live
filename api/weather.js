// Phatak Live - Liaquatpur weather + AQI API (Vercel serverless function)
// Source: Open-Meteo free no-key APIs (forecast + air-quality), verified
// working for Liaquatpur 28.936584,70.946109 on 31 Dec 2026.
// Cached 30 min in memory + CDN headers. On any failure returns
// { ok:false, error:'weather data nahi mila' } - never fake numbers.

const LAT = 28.936584, LON = 70.946109;
const FORECAST_URL = 'https://api.open-meteo.com/v1/forecast?latitude=' + LAT +
  '&longitude=' + LON +
  '&current=temperature_2m,relative_humidity_2m,apparent_temperature,is_day,weather_code,wind_speed_10m,wind_direction_10m' +
  '&hourly=temperature_2m,weather_code,precipitation_probability,visibility' +
  '&daily=weather_code,temperature_2m_max,temperature_2m_min,sunrise,sunset,precipitation_probability_max' +
  '&timezone=Asia%2FKarachi&forecast_days=2';
const AQI_URL = 'https://air-quality-api.open-meteo.com/v1/air-quality?latitude=' + LAT +
  '&longitude=' + LON + '&current=us_aqi,pm2_5,pm10&timezone=Asia%2FKarachi';

// WMO weather codes -> Roman Urdu condition
function wmoLabel(code) {
  if (code === 0) return 'Saaf aasman';
  if (code === 1) return 'Zyada tar saaf';
  if (code === 2) return 'Kuch badal';
  if (code === 3) return 'Badal chhaye hue';
  if (code === 45 || code === 48) return 'Dhund';
  if (code === 51 || code === 53 || code === 55) return 'Halki boonda baandi';
  if (code === 56 || code === 57) return 'Thandi boonda baandi';
  if (code === 61 || code === 63) return 'Barish';
  if (code === 65) return 'Tez barish';
  if (code === 66 || code === 67) return 'Thandi barish';
  if (code === 71 || code === 73 || code === 75 || code === 77) return 'Barf baari';
  if (code === 80 || code === 81) return 'Barish ki bauchhaar';
  if (code === 82) return 'Tez bauchhaar';
  if (code === 85 || code === 86) return 'Barf ki bauchhaar';
  if (code === 95) return 'Garaj chamak ke saath barish';
  if (code === 96 || code === 99) return 'Garaj chamak aur olle';
  return 'Mausam maloom nahi';
}
function isRainCode(code) {
  return [51,53,55,56,57,61,63,65,66,67,80,81,82,95,96,99].includes(code);
}
function windDirLabel(deg) {
  if (deg == null || !isFinite(deg)) return null;
  const dirs = ['Shumal (north)','Shumal-mashriq','Mashriq (east)','Janub-mashriq',
    'Janub (south)','Janub-maghrib','Maghrib (west)','Shumal-maghrib'];
  return dirs[Math.round(((deg % 360) + 360) % 360 / 45) % 8];
}
// US AQI -> Roman Urdu sehat andaaza (sirf andaaza, medical mashwara nahi)
function aqiLabel(aqi) {
  if (aqi == null || !isFinite(aqi)) return null;
  if (aqi <= 50) return 'Acha';
  if (aqi <= 100) return 'Darmiyana';
  if (aqi <= 150) return 'Hassas logon ke liye kharab';
  if (aqi <= 200) return 'Kharab';
  if (aqi <= 300) return 'Bohat kharab';
  return 'Khatarnak';
}
function driverWarningFor(current) {
  if (!current) return null;
  if (current.code === 45 || current.code === 48 ||
      (current.visibilityKm != null && current.visibilityKm < 2)) {
    return 'Dhund hai, ahista chalain, gate dekh kar';
  }
  if (isRainCode(current.code)) {
    return 'Barish hai, ahista chalain, gate dekh kar';
  }
  return null;
}
function fmtTime(iso) { // "2026-12-31T07:12" -> "7:12 AM"
  if (!iso || typeof iso !== 'string') return null;
  const m = iso.match(/T(\d{2}):(\d{2})/);
  if (!m) return null;
  let h = +m[1]; const ap = h >= 12 ? 'PM' : 'AM'; h = h % 12 || 12;
  return h + ':' + m[2] + ' ' + ap;
}
function num(v) { return typeof v === 'number' && isFinite(v) ? v : null; }
function r1(v) { return v == null ? null : Math.round(v * 10) / 10; }

function buildWeather(fc, aq) {
  if (!fc || !fc.current || num(fc.current.temperature_2m) == null) {
    return { ok: false, error: 'weather data nahi mila' };
  }
  const c = fc.current;
  const hourly = fc.hourly || {};
  const times = Array.isArray(hourly.time) ? hourly.time : [];
  const curHour = typeof c.time === 'string' ? c.time.slice(0, 13) : null;
  let hi = curHour ? times.findIndex(t => typeof t === 'string' && t.slice(0, 13) === curHour) : -1;
  const at = (arr, i) => (Array.isArray(arr) && i >= 0 ? num(arr[i]) : null);
  const visM = at(hourly.visibility, hi);
  const current = {
    temp: r1(num(c.temperature_2m)),
    feels: r1(num(c.apparent_temperature)),
    humidity: num(c.relative_humidity_2m),
    windKmh: r1(num(c.wind_speed_10m)),
    windDir: windDirLabel(num(c.wind_direction_10m)),
    code: num(c.weather_code),
    condition: wmoLabel(num(c.weather_code)),
    isDay: c.is_day === 1,
    visibilityKm: visM == null ? null : r1(visM / 1000),
    rainChance: at(hourly.precipitation_probability, hi),
  };
  const next6 = [];
  for (let i = 0; i < times.length && next6.length < 6; i++) {
    if (curHour && typeof times[i] === 'string' && times[i].slice(0, 13) > curHour) {
      const v = at(hourly.visibility, i);
      next6.push({
        time: fmtTime(times[i]),
        temp: r1(at(hourly.temperature_2m, i)),
        code: at(hourly.weather_code, i),
        condition: wmoLabel(at(hourly.weather_code, i)),
        rainChance: at(hourly.precipitation_probability, i),
        visibilityKm: v == null ? null : r1(v / 1000),
      });
    }
  }
  const d = fc.daily || {};
  const day = i => ({
    min: r1(at(d.temperature_2m_min, i)),
    max: r1(at(d.temperature_2m_max, i)),
    code: at(d.weather_code, i),
    condition: wmoLabel(at(d.weather_code, i)),
    sunrise: fmtTime(Array.isArray(d.sunrise) ? d.sunrise[i] : null),
    sunset: fmtTime(Array.isArray(d.sunset) ? d.sunset[i] : null),
    rainChanceMax: at(d.precipitation_probability_max, i),
  });
  let aqi = null;
  if (aq && aq.current && num(aq.current.us_aqi) != null) {
    const us = Math.round(aq.current.us_aqi);
    aqi = { us, pm25: r1(num(aq.current.pm2_5)), pm10: r1(num(aq.current.pm10)), label: aqiLabel(us) };
  }
  return {
    ok: true,
    place: 'Liaquatpur',
    source: 'Open-Meteo',
    current,
    today: day(0),
    tomorrow: day(1),
    hourly: next6,
    aqi,
    driverWarning: driverWarningFor(current),
  };
}

let cache = { at: 0, body: null };
async function fetchJson(url) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch(url, { signal: ctl.signal, headers: { accept: 'application/json' } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally { clearTimeout(timer); }
}

module.exports = async (req, res) => {
  if (cache.body && Date.now() - cache.at < 30 * 60000) {
    res.setHeader('Cache-Control', 's-maxage=1800, stale-while-revalidate=600');
    return res.status(200).json(cache.body);
  }
  let body;
  try {
    const settled = await Promise.allSettled([fetchJson(FORECAST_URL), fetchJson(AQI_URL)]);
    const fc = settled[0].status === 'fulfilled' ? settled[0].value : null;
    const aq = settled[1].status === 'fulfilled' ? settled[1].value : null;
    body = buildWeather(fc, aq);
  } catch (e) {
    body = { ok: false, error: 'weather data nahi mila' };
  }
  if (body.ok) {
    cache = { at: Date.now(), body };
    res.setHeader('Cache-Control', 's-maxage=1800, stale-while-revalidate=600');
  } else {
    // Failure is not cached for 30 min; retry soon, never show fake weather.
    res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=60');
  }
  return res.status(200).json(body);
};

// Exposed for local tests only; Vercel uses the default handler above.
module.exports._test = { wmoLabel, aqiLabel, windDirLabel, driverWarningFor, buildWeather, isRainCode };
