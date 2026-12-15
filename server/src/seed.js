import { DEFAULT_SETTINGS, scoreIdea, videoReference } from './utils.js';

// No starter idea system: topics come from Watch Accounts and the user's own
// input. Only the Day 1 production item is seeded, linked to the Day 1 draft.
const pipelineSeed = [
  ['Why Do We Say OK? It Started as a Joke', 'OK began as a joke abbreviation for “oll korrect” in 1839.', 'approval']
];

function inferCategory(title) {
  const text = title.toLowerCase();
  if (/sun|moon|ozone|space/.test(text)) return 'Space';
  if (/brain|dream|goosebumps|yawn|onion/.test(text)) return 'Human Body';
  if (/sky|ocean|earth|lightning|water|toast/.test(text)) return 'Earth';
  if (/photograph|concrete|roads|gold|library/.test(text)) return 'Inventions';
  if (/roanoke|bermuda|lost|vanished/.test(text)) return 'Mysteries';
  if (/penguin|shark|wall|titanic|roman|cleopatra|war|colony|port royal/.test(text)) return 'History';
  return 'Science';
}

// Seed data is clearly demo data until a real upload is verified.
export function seedData() {
  const dayOne = {
    id: 'day-1',
    fileName: 'day1-ok-visuals-fixed.mp4',
    filePath: '',
    title: 'Why Do We Say OK? It Started as a Joke',
    description: 'OK began as a joke abbreviation for “oll korrect” in 1839 — then it took over the world.\n\nNew History and Science Facts Shorts every day.\n#Shorts #HistoryFacts #ScienceFacts',
    tags: ['history facts', 'science facts', 'why do we say ok', 'shorts'],
    privacy: 'private',
    publishAt: null,
    status: 'draft', // Demo draft only. It is not approved or uploaded.
    youtubeId: null,
    youtubeUrl: null,
    error: null,
    views: null,
    category: 'History', format: 'Why?', thumbnailText: 'A JOKE BECAME OK',
    script: '', source1: '', source2: '', factCheckStatus: 'two_sources',
    scores: scoreIdea({ title: 'Why Do We Say OK? It Started as a Joke', hook: 'OK began as a joke abbreviation for oll korrect in 1839.' }),
    checklist: { script: true, sources: true, visuals: true, voice: true, captions: true, selfCheck: true },
    notes: 'Demo seed draft for the first private test upload after approval.',
    createdAt: new Date().toISOString(),
    approvedAt: null,
    uploadedAt: null
  };
  dayOne.reference = videoReference(dayOne);

  return {
    settings: { id: 'settings', ...DEFAULT_SETTINGS },
    youtubeConnection: null,
    appSecrets: {},
    videos: [dayOne],
    pipeline: pipelineSeed.map(([title, hook, stage], index) => {
      const category = inferCategory(title);
      const format = title.includes(' vs ') ? 'X vs Y' : title.startsWith('Why') ? 'Why?' : /\d/.test(title) ? 'Number shock' : 'What happened?';
      return {
        id: `pipeline-${index + 1}`, dayNumber: index + 1, title, hook, stage, origin: 'starter', hidden: false,
        category, format, script: '', source1: '', source2: '',
        factCheckStatus: index === 0 ? 'two_sources' : 'not_started',
        visualNotes: '10-12 different scenes. No repeated visual. Hook in the first second.',
        thumbnailText: title.replace(/[^A-Za-z0-9 ]/g, '').split(' ').slice(0, 4).join(' ').toUpperCase(),
        targetSeconds: 26, scores: scoreIdea({ title, hook }),
        checklist: index === 0
          ? { script: true, sources: true, visuals: true, voice: true, captions: true, selfCheck: true }
          : { script: false, sources: false, visuals: false, voice: false, captions: false, selfCheck: false },
        notes: 'Demo seed item linked to the Day 1 draft.',
        videoId: index === 0 ? 'day-1' : null, updatedAt: new Date().toISOString()
      };
    }),
    events: [{
      id: 'event-seed',
      videoId: 'day-1',
      event: 'draft_created',
      detail: 'Demo seed draft created. Nothing has been uploaded.',
      createdAt: new Date().toISOString()
    }]
  };
}
