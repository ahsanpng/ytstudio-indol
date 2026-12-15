import { createApp } from '../server/src/app.js';
import { createStore } from '../server/src/store.js';

// Reuse one app/store across warm serverless invocations.
let appPromise;

async function getApp() {
  if (!appPromise) {
    appPromise = createStore().then(store => createApp(store));
    // A transient database failure must not poison every later invocation:
    // drop the cached promise so the next request retries the connection.
    appPromise.catch(() => { appPromise = null; });
  }
  return appPromise;
}

export default async function handler(req, res) {
  try {
    const app = await getApp();
    return app(req, res);
  } catch (error) {
    console.error('API startup failed:', error.message);
    return res.status(500).json({
      ok: false,
      error: 'Server could not start. Check MONGODB_URI in Vercel environment variables, then redeploy.'
    });
  }
}
