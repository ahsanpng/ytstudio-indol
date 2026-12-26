# Shorts Factory — Backend

Backend API for Shorts Factory: Express + MongoDB (Mongoose), deployed as a
Vercel serverless function.

- Frontend repo: `ahsanpng/ytstudio` — https://ytstudiopng.vercel.app/
- Backend repo: `ahsanpng/ytstudio-indol` — https://ytstudio-indol.vercel.app/
- The frontend proxies `/api/*` to this backend, so the browser only talks to
  the frontend domain (cookies stay same-site).
- Root `/` returns a small JSON identity response; health is `/api/health`.

## Architecture: backend owns logic, frontend is interface-only

All business logic lives here: auth/sessions, database, secrets, media
storage, scheduling, metadata scoring, bulk parsing and validation,
settings defaults, Source Watcher, Management System, AI packages, and the
Copyright Testing tool. The frontend renders forms and results from these
endpoints; it must not compute scores, parse bulk files, hold bearer tokens,
keep device backups, or upload to Blob directly.

- **Auth/session**: login/signup set an HttpOnly `ytstudio_session` cookie
  (7 days, sliding renewal). `GET /api/auth/me` returns the user or 401 JSON;
  logout deletes the session and clears the cookie. Cookie mutations need the
  `x-requested-with: ytstudio` header (CSRF defence); login/signup are exempt.
  Bearer tokens still work for API clients, but the frontend is cookie-only.
- **Media**: `POST /api/media/upload?filename=name.mp4&contentType=video/mp4`
  (filename also accepted via URI-encoded `X-File-Name` header; optional
  `&videoId=` to attach) takes the raw file body (MP4/MOV/WebM,
  256 MB cap) and stores it server-side in Cloudinary (Vercel Blob fallback),
  returning `{ok, fileUrl, publicId, storage}`. Without storage it answers
  501 `Storage not connected.` — never a fake success.
- **Workspace backup/restore**: `GET /api/workspace/export` and
  `POST /api/workspace/import` are owner-scoped and secret-free (passwords,
  secrets, API keys, sessions, and YouTube tokens are never exported or
  imported).
- **Source Watcher rule**: watched accounts are topic inspiration only. Every
  package must be original — new angle, script, visuals, voice, music,
  captions, and metadata — with fact-check (two independent sources) and
  copyright gates before approval. Source material is never copied or
  re-uploaded.

## Layout

- `api/index.js` — Vercel serverless entry (reuses one app/store per warm instance)
- `server/src/` — API routes (`app.js`), store, models, YouTube OAuth/upload,
  Source Watcher (`watcher.js`), Copyright Testing (`copyright.js`), creator
  tools (`tools.js`: metadata score, bulk validate), workspace export/import
- `server/tests/` — backend tests (`npm test`)

## Creator tools and Copyright Testing endpoints

All require auth, are owner-scoped, and answer JSON errors.

- `POST /api/tools/metadata-score` `{title, description, tags, coverText, fileUrl?}`
  → `{ok, score, level, checks:[{id, label, passed, fix}]}` (tags: array or string)
- `POST /api/tools/bulk-validate` `{text, format?: csv|json|auto}`
  → `{ok, rows, errors:[{row, message}], count}` — parse, validate, and
  dedupe within the file server-side, capped at 200 rows, nothing saved.
  Row numbers are 1-based data rows (CSV header not counted).
- `GET /api/settings/defaults` → `{ok, defaults}` — canonical defaults from
  `utils.js`; the frontend must not hardcode its own
- `POST /api/copyright/test` — one of `{videoId}`, `{jobId}`, or
  `{adhoc:{title, script, description, sourceTitle, sourceText, sourceUrl,
  thumbnailUrl, mediaUrl, sourceThumbnailUrl?, sourceMediaUrl?, attribution,
  licenceNotes, disclosure, originalAngleConfirmed, factCheckStatus}}`
  → `{ok, report:{id, riskScore, level, findings:[{id, severity, label,
  detail, fix}], similarity:{jaccard, longestPhraseWords, repeatedPhrases},
  checkerVersion, checkedAt, providerConfigured, disclaimer}, gate}`.
  Checks: n-gram/Jaccard/longest copied phrase vs source, repeated phrases,
  source thumbnail/media URL reuse, licence/attribution/disclosure presence,
  trademark and person-likeness manual-review flags (keyword/field based),
  original-angle confirmation, fact-check status. Video/job tests persist
  report + history; ad-hoc tests persist only an audit event (score metadata,
  no text dump). This reduces risk; it is not Content ID clearance.
- `GET /api/copyright/history?videoId=|jobId=` → `{ok, history, override, gate}`
  (400 if neither, JSON 404 if not owned/found)
- `POST /api/copyright/override` `{videoId|jobId, acknowledged:true}` — 400
  unless `acknowledged` is exactly `true`; records the override + audit event
  and returns the updated gate state. Approve/upload gates respect the
  settings max risk (`copyrightMaxAllowedRisk`) and a recorded override while
  the package is unchanged.
- `POST /api/videos/schedule-preview` `{ids, rules}` → `{ok, preview, slots}`
  where each slot is `{id, title, status, publishAt (ISO UTC), label}` with
  the label in the slot timezone.
- `POST /api/videos/:id/reschedule` accepts `{publishAtLocal:
  "YYYY-MM-DDTHH:MM", timezone: "Area/City"}` (converted server-side, stored
  as UTC) and legacy `{publishAt}` ISO.
- `POST /api/videos/import` accepts `{rows:[...]}` (e.g. bulk-validate output)
  or `{text, format}` parsed server-side; returns honest `created`/`skipped`
  counts (`saved`/`errors` kept as aliases).
- `POST /api/copyright/test` also accepts `{sourcePostId, title, sourceTitle,
  sourceUrl, ...}` to run against a stored source post.

## Channel loading and Full Auto

Paste a channel link; the backend loads that account's videos inside the app.

- `POST /api/channels/load` `{url, limit?}` — detects platform from the URL
  (YouTube channel/@handle/video, TikTok profile/video, Instagram
  profile/post/reel, Facebook Page/video). YouTube handles resolve to channel
  IDs server-side via the Data API (`channels?forHandle`) when
  `YOUTUBE_API_KEY` is set; without a key a handle/video link returns a clear
  423 when yt-dlp is unavailable (paste the channel ID URL or add the key —
  never fake data). With a key,
  uploads load via playlistItems pagination (up to 200 per request,
  `nextPageToken` stored on the source); without one, channel RSS loads the
  latest ~15 and the response `note` labels it limited. TikTok/Instagram/
  Facebook public profile links are listed by the system itself with yt-dlp
  (see below), falling back to the public profile page; if nothing loads,
  the account is saved (`note: "Account saved."`,
  `needsVideoLinks: true`) with no fake posts, and pasted video/post links
  load into the grid. Source accounts dedupe per owner + platform +
  external ID/handle/URL; posts dedupe by platform + external ID, refreshing
  title/thumbnail/views without resetting processing markers.
  → `{ok, source, posts, count, total, added, duplicates, hasMore, note}`
- `GET /api/source-posts?sourceId=&search=&sort=newest|oldest|views&limit=&offset=`
  → `{ok, posts, total}` owner-scoped (404 JSON for another owner's source).
- `POST /api/sources/:id/load-more` `{limit?}` — next YouTube API page via the
  stored token, or an RSS/official-API re-check → `{ok, added, total, hasMore,
  note}`. Refresh (`POST /api/sources/:id/check`) also stores only new posts.

**Full Auto per watched account** (one press, system does everything):

- `POST /api/full-auto/start` `{url|sourceId, perDay=1, time='19:00',
  timezone, route='extension'|'ai_api', watchNew=true}` — loads ALL account
  videos, saves them, queues ALL oldest-first with schedule slots assigned
  up front (continuing after the account's last slot, idempotent — restart
  never duplicates), then the pipeline makes each video, copyright tests
  it, and uploads at its slot. Config is stored per account
  (`fullAutoConfig`) and mirrored into settings route/cadence.
- `GET /api/full-auto` / `GET /api/sources/:id/full-auto` — live summary:
  total videos, done, in queue, next upload, watching/paused, config.
- `POST /api/sources/:id/full-auto/pause|resume` — pause stops new queueing
  and advancing; resume queues anything waiting after the last slot.
- `POST /api/sources/:id/full-auto/watch` `{watchNew}` — when watching,
  account checks/cron append new videos to the queue end with next slots.
- `PUT /api/sources/:id/full-auto` `{enabled}` — legacy toggle; enabling
  loads ALL account videos and queues them oldest-first. Disabling keeps
  loaded videos and markers; nothing auto-posts.
- `GET /api/sources/:id/queue` → `{ok, source, counts, total, posted, held,
  nextVideo, blockers, hasMore, note}`
- `POST /api/sources/:id/queue/run` — manually advance the oldest queued item
  one step, same gates. Cron (`/api/cron/auto-check`) and `POST /api/auto-check`
  advance every Full Auto queue respecting cadence (`postsPerDay`, daily time,
  spacing, timezone from settings) before uploading due videos.
- State machine per SourcePost (persisted `processingState`/`processingReason`
  /`checkedAt`/`processedAt`): `loaded → queued → ai_done →
  copyright_checked → scheduled → posted`, plus `held` (copyright/fact-check
  gate, with reason; queue moves on), `failed`, and `needs_check` (uncertain
  upload — never blind-retried). Dedupe + checked markers mean nothing posts
  twice; source re-check appends only new videos to the queue end.
- Advance flow: AI original package from the topic/details (template-labelled
  draft and wait when no AI key/provider/model) → copyright test + fact-check
  gates → render worker (wait with status when none) → copyright automatic
  gate → draft, auto-approve, schedule at cadence, upload at the slot to the
  linked channel without per-video permission. High copyright risk or fact
  failure is `held`, not posted.
- Honest blockers (also returned as queue `blockers`): YouTube channel OAuth
  connected once + confirmed + private test passed, `AI_API_KEY` with provider/
  model, render worker (`RENDER_WORKER_URL`/`RENDER_WORKER_SECRET`), and
  fact-check sources recorded per job when that gate is on. Jobs wait with a
  clear status; nothing is ever fake-posted.

## Environment

Set these in the **backend** Vercel project (never the frontend). Never commit
real values.

Bootstrap (required before first real use):

- `MONGODB_URI` — MongoDB Atlas connection string (allow `0.0.0.0/0` in Atlas
  Network Access for Vercel)
- `TOKEN_ENCRYPTION_KEY` — 32-byte base64 or 64-char hex
- `CRON_SECRET` — protects `/api/cron/auto-check`
- `APP_URL=https://ytstudiopng.vercel.app`
- `GOOGLE_REDIRECT_URI=https://ytstudiopng.vercel.app/api/youtube/callback`

Optional, managed later in the app's Setup page where supported:
`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `CLOUDINARY_CLOUD_NAME`,
`CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` (primary video storage;
videos live in Cloudinary), `BLOB_READ_WRITE_TOKEN` (optional fallback), `YOUTUBE_API_KEY`, `META_APP_ID`,
`META_APP_SECRET`, `META_ACCESS_TOKEN`, `TIKTOK_CLIENT_KEY`,
`TIKTOK_CLIENT_SECRET`, `TIKTOK_ACCESS_TOKEN`, `AI_API_KEY`,
`RENDER_WORKER_URL`, `RENDER_WORKER_SECRET`, `COPYRIGHT_PROVIDER_URL`,
`COPYRIGHT_PROVIDER_API_KEY` (optional external copyright fingerprint check;
without it the local checker still runs and `providerConfigured` is false).

## ffmpeg media tool

Backend-owned media processing (`server/src/media.js`), using the
`ffmpeg-static` binary (override with `FFMPEG_PATH`; `FFPROBE_PATH` optional,
probe falls back to parsing `ffmpeg -i`). Endpoints (auth, owner-scoped):
`GET /api/media/tools/status`, `POST /api/media/download` (HTTPS file URL →
Cloudinary/Blob storage), `POST /api/media/tools/probe`, `.../thumbnail`,
`.../extract-audio`, `.../convert` (1080×1920 9:16 H.264/AAC Shorts MP4).
Inputs are a pasted HTTPS file URL or `mediaId` of an owner's video.
Limits, honestly: 100 MB max input/output, 55 s tool timeout, temp files
deleted after each job. On Vercel the ffmpeg binary adds ~77 MB to the
function bundle and Hobby functions have short execution limits, so long
conversions can time out there; outputs need Cloudinary (or Blob) storage
(thumbnail returns an inline image without it). Downloaded source media is
never posted as-is — AI transformation and copyright/fact-check gates still
apply before any upload.

## yt-dlp account extraction

The system itself extracts an account's videos (`server/src/ytdlp.js`;
override with `YTDLP_PATH`, disable with `YTDLP_ENABLED=false`). The binary
is the standalone yt-dlp Linux build (no Python needed): `postinstall`
runs `scripts/fetch-ytdlp.mjs`, which downloads `yt-dlp_linux` from GitHub
releases into `server/bin/yt-dlp` (gitignored, ~41 MB), and `vercel.json`
includes `server/bin/**` in the `api/index.js` function bundle. Resolution
order: `YTDLP_PATH` → `server/bin/yt-dlp` → `youtube-dl-exec` package →
system PATH. If the build-time download fails it logs an error and the app
still boots with `system.ytdlp.available=false`. Pasting a TikTok/Instagram/Facebook
profile link (or a YouTube channel/@handle without an API key) runs
`yt-dlp --flat-playlist --dump-json` bounded to 1000 items and a 120 s
timeout, saving id/title/caption/views/duration/date/thumbnail for every
video with dedupe and oldest-first queueing. Load-more and check re-run the
listing and append only new videos. Any yt-dlp failure falls back to the
existing public-page/official-API routes with short copy only. The
management download stage uses yt-dlp to download a source video (≤1080p,
100 MB cap, 180 s timeout) into Cloudinary for reference/processing; it is
never posted as-is. `GET /api/health` reports `system.ytdlp
{available, version}` (verified by running the binary `--version`).
Vercel function time limits can cut long listings/downloads
(`maxDuration` is set to 300 s in `vercel.json`).

## Cron

`vercel.json` calls `/api/cron/auto-check` daily at 13:00 UTC on this backend
project only. Vercel Hobby cron is daily; hourly checks need Pro or an
external scheduler. Cron uploads only when the channel is connected, the
private test passed, a durable file exists, and approval/copyright gates pass.

## Run locally

```bash
npm install
npm test
npm start   # listens on PORT (default 5000)
```

## Video storage (Cloudinary)

Videos are stored in Cloudinary. Set `CLOUDINARY_CLOUD_NAME`,
`CLOUDINARY_API_KEY`, and `CLOUDINARY_API_SECRET` in the backend Vercel
environment or in the app's Setup Secrets (write-only, masked; Test pings
Cloudinary). Uploads use signed REST calls
(`api.cloudinary.com/v1_1/<cloud>/video/upload`, SHA1 signature) from
`server/src/storage.js`; the returned `secure_url` and `public_id` are saved
on media/video records. Fallback order: Cloudinary, then Vercel Blob
(`BLOB_READ_WRITE_TOKEN`), else honest 501 `Storage not connected.`
`GET /api/health` reports `system.storage` provider + configured booleans only.

## New system: reference video, bulk schedule, Muse extension

Three flows on top of the existing pipeline:

1. **Reference video** — `POST /api/reference` `{url, publishAt}` or
   `POST /api/reference/upload?filename=name.mp4&publishAt=now` (raw file).
   The reference enters the management pipeline with a planned publish time;
   AI recreates an original package, the video is generated, copyright/fact
   gates run, then it schedules/posts.
2. **Bulk schedule plan** — `POST /api/sources/:id/schedule-plan`
   `{postIds?, perDay, startDate, times, timezone}`. Fetched account videos
   (selected or all) get oldest-first slots; each recreates and posts at its
   slot. `GET /api/queue` lists queue/schedule with stage and reason;
   `POST /api/queue/run-now`, pause/resume, and retry drive it.
3. **AI video generation** — provider key (`AI_VIDEO_API_KEY`, optional
   `AI_VIDEO_BASE_URL`; settings `aiVideoProvider` runway/luma/kling/custom,
   `aiVideoModel`) submits/polls generation and stores the file in
   Cloudinary. **Without a provider key, jobs go to the Muse extension
   queue** instead of waiting forever.

### Muse extension queue (token auth)

- Session: `GET /api/extension/status`, `POST /api/extension/token`
  (token shown once, only its SHA-256 hash is stored),
  `DELETE /api/extension/token` (revoke).
- Extension/agent (`Authorization: Bearer ext_…`, separate from session):
  `GET /api/extension/jobs?state=waiting`, `GET /api/extension/jobs/:id`,
  `POST /api/extension/jobs/:id/claim`, `.../heartbeat`,
  `POST .../submit` `{fileUrl, title?, description?, tags?}`,
  `POST .../upload?filename=name.mp4` (raw file → Cloudinary),
  `POST .../fail` `{error}`.
- Job states: waiting → claimed → generating → done/failed. On submit the
  pipeline continues automatically: copyright gate → schedule → post.
- The Chrome MV3 extension lives in the frontend repo under `extension/`.

## Six-step endpoints

Load `POST /api/channels/load` · Save `GET /api/source-posts`
(`sort=all|newest|oldest|views|least_views|most_liked|longest|shortest`,
`search`, `state=all|new|queued|done`, returns `counts`) ·
Generate route setting `generationRoute=extension|ai_api`
(`PUT /api/settings`; extension jobs under `/api/extension/*`, AI API via
`aiVideoProvider` + write-only `AI_VIDEO_API_KEY`) ·
Copyright gate inside the pipeline, result on `GET /api/queue` items ·
Schedule `POST /api/sources/:id/schedule-plan` ·
Upload at slot via `GET /api/cron/auto-check` and `POST /api/queue/run-now`
(also processes due uploads). Home summary: `GET /api/home`.
Selected-only schedule plans queue only the selected videos.
