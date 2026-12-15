# Shorts Factory — Backend

Backend API for Shorts Factory: Express + MongoDB (Mongoose), deployed as a
Vercel serverless function.

- Frontend repo: `ahsanpng/ytstudio` — https://ytstudiopng.vercel.app/
- Backend repo: `ahsanpng/ytstudio-indol` — https://ytstudio-indol.vercel.app/
- The frontend proxies `/api/*` to this backend, so the browser only talks to
  the frontend domain (cookies stay same-site).
- Root `/` returns a small JSON identity response; health is `/api/health`.

## Layout

- `api/index.js` — Vercel serverless entry (reuses one app/store per warm instance)
- `server/src/` — API routes, store, models, YouTube OAuth/upload, Source
  Watcher, copyright check, workspace export/import
- `server/tests/` — backend tests (`npm test`)

## Environment

Set these in the Vercel backend project (see `.env.example`). Never commit
real values.

Bootstrap (required before first real use):

- `MONGODB_URI` — MongoDB Atlas connection string (allow `0.0.0.0/0` in Atlas
  Network Access for Vercel)
- `TOKEN_ENCRYPTION_KEY` — 32-byte base64 or 64-char hex
- `CRON_SECRET` — protects `/api/cron/auto-check`
- `APP_URL=https://ytstudiopng.vercel.app`
- `GOOGLE_REDIRECT_URI=https://ytstudiopng.vercel.app/api/youtube/callback`

Optional, managed later in the app's Setup page where supported:
`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `BLOB_READ_WRITE_TOKEN`,
`YOUTUBE_API_KEY`, `META_APP_ID`, `META_APP_SECRET`, `META_ACCESS_TOKEN`,
`TIKTOK_CLIENT_KEY`, `TIKTOK_CLIENT_SECRET`, `TIKTOK_ACCESS_TOKEN`,
`AI_API_KEY`, `RENDER_WORKER_URL`, `RENDER_WORKER_SECRET`,
`COPYRIGHT_PROVIDER_URL`, `COPYRIGHT_PROVIDER_API_KEY`.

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
