import 'dotenv/config';
import { createApp } from './app.js';
import { createStore } from './store.js';

const port = Number(process.env.PORT || 5000);
const store = await createStore();

// Hourly check concept: record an honest per-owner summary. Real due uploads
// run through the gated cron endpoint; this timer never uploads anything.
setInterval(async () => {
  try {
    for (const ownerId of await store.listOwnerIds()) {
      const data = await store.dashboard(ownerId);
      data.settings.lastAutoCheckAt = new Date().toISOString();
      data.settings.lastAutoCheckSummary = data.settings.automationPaused
        ? 'Automation is paused. Nothing was uploaded.'
        : 'Hourly check completed. Upload remains gated until verification passes.';
      await store.saveSettings(ownerId, data.settings);
    }
  } catch (error) {
    console.error('Hourly auto-check failed:', error.message);
  }
}, 60 * 60 * 1000).unref();

createApp(store).listen(port, () => {
  console.log(`YT Studio API listening on http://localhost:${port}`);
});
