# Liaquatpur Phatak Live

Live railway level-crossing (phatak) status for Liaquatpur, Pakistan.
Open / closing soon / closed, calculated from live train GPS, so people can
decide before reaching the crossing: wait, or take the alternate route.

Test version for Salman and team (from 28 Dec 2026). No login, no cost.

## How it works

1. Pakistan Railways trains carry GPS. The public feed is read via
   [PakTrainLive](https://paktrainlive.com/live-map) (credited on the site).
2. `api/status.js` (Vercel serverless) fetches that public page at most
   once per minute (server-side cache), parses live trains, and estimates
   each train's arrival at Liaquatpur:
   - scheduled arrival + live delay, or
   - next-station ETA +/- segment minutes (freight / through trains).
3. Gate window maths: gate closes ~7 min before the train reaches the
   crossing, opens ~5 min after it passes. Status:
   `KHULA HAI` / `BAND HONE WALA HAI` / `BAND HAI`.
4. `index.html` shows the status big, auto-refreshes every 30 seconds,
   lists next trains, and has Sahi tha / Galat tha feedback buttons that
   prepare a copyable message. No database, no authentication.
5. If the feed is down or stale, the API falls back to timetable + typical
   delay (112 min median at Liaquatpur) and labels it ESTIMATE - NOT LIVE.

No AI API is used: prediction is distance/time maths. Learning from team
feedback (real gate offsets per crossing) comes after the test week.

## Limits

- The gate itself has no sensor; close/open times are calculated.
- The GPS feed is unofficial and can stop; fallback is labelled honestly.
- Safety: planning information only. Never cross a closed gate.
  Gate / signal / gatekeeper are final. PR helpline: 117.

## Run locally

Any static server for `index.html`, plus run `api/status.js` as a
serverless function (e.g. `vercel dev`). Deploy: push to GitHub, import
the repo in Vercel (Hobby/free). Future pushes auto-deploy.
