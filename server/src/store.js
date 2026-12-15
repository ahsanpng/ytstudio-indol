import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { AiJob, AppSecret, Event, ManagementItem, PipelineItem, Session, Settings, SourceAccount, SourcePost, User, Video, YouTubeConnection } from './models.js';
import { seedData } from './seed.js';

const plain = doc => {
  if (!doc) return null;
  const value = typeof doc.toObject === 'function' ? doc.toObject() : { ...doc };
  value.id = value._id || value.id;
  delete value._id;
  delete value.__v;
  // Internal singleton ids (settings:<ownerId>, youtube:<ownerId>,
  // <ownerId>:<SECRET_KEY>) must not leak the owner id to clients.
  if (typeof value.id === 'string') {
    if (value.id.startsWith('settings:')) value.id = 'settings';
    else if (value.id.startsWith('youtube:')) value.id = 'youtube';
    else if (value.key && value.id.endsWith(`:${value.key}`)) value.id = value.key;
  }
  return value;
};
// Seed IDs are namespaced per user so tenants never collide.
const seedFor = ownerId => {
  const seed = seedData();
  const prefix = crypto.createHash('sha256').update(ownerId).digest('hex').slice(0, 8);
  seed.videos = seed.videos.map(v => ({ ...v, id: `${prefix}-${v.id}`, ownerId }));
  seed.pipeline = seed.pipeline.map(p => ({
    ...p, id: `${prefix}-${p.id}`, ownerId,
    videoId: p.videoId ? `${prefix}-${p.videoId}` : null
  }));
  seed.events = seed.events.map(e => ({ ...e, id: `${prefix}-${e.id}`, ownerId, videoId: e.videoId ? `${prefix}-${e.videoId}` : null }));
  seed.settings = { ...seed.settings, ownerId };
  seed.sources = [];
  seed.sourcePosts = [];
  seed.aiJobs = [];
  seed.managementItems = [];
  return seed;
};

// Memory store keeps tests fast and Mongo-free, with per-user tenants.
export class MemoryStore {
  isMongo = false;
  constructor() {
    this.tenants = new Map();
    this.users = new Map();
    this.sessions = new Map();
  }
  tenant(ownerId) {
    if (!this.tenants.has(ownerId)) this.tenants.set(ownerId, seedFor(ownerId));
    return this.tenants.get(ownerId);
  }
  async dashboard(ownerId) {
    const data = this.tenant(ownerId);
    return structuredClone({
      settings: data.settings, videos: data.videos, pipeline: data.pipeline,
      events: [...data.events].reverse(), youtubeConnection: data.youtubeConnection || null,
      sources: data.sources || [], sourcePosts: [...(data.sourcePosts || [])].reverse(),
      aiJobs: [...(data.aiJobs || [])].reverse()
    });
  }
  async saveVideo(ownerId, video) {
    const data = this.tenant(ownerId);
    const record = { ...structuredClone(video), ownerId };
    const index = data.videos.findIndex(item => item.id === record.id);
    if (index >= 0) data.videos[index] = record; else data.videos.push(record);
    return structuredClone(record);
  }
  async deleteVideo(ownerId, id) {
    const data = this.tenant(ownerId);
    data.videos = data.videos.filter(item => item.id !== id);
  }
  async saveSettings(ownerId, settings) {
    const data = this.tenant(ownerId);
    data.settings = { ...structuredClone(settings), ownerId };
    return structuredClone(data.settings);
  }
  async addEvent(ownerId, event) {
    this.tenant(ownerId).events.push({ ...structuredClone(event), ownerId });
  }
  async getYouTubeConnection(ownerId) {
    const value = this.tenant(ownerId).youtubeConnection;
    return value ? structuredClone(value) : null;
  }
  async saveYouTubeConnection(ownerId, connection) {
    const record = { ...structuredClone(connection), ownerId };
    this.tenant(ownerId).youtubeConnection = record;
    return structuredClone(record);
  }
  async deleteYouTubeConnection(ownerId) { this.tenant(ownerId).youtubeConnection = null; }
  async listSecrets(ownerId) { return structuredClone(Object.values(this.tenant(ownerId).appSecrets || {})); }
  async getSecret(ownerId, key) {
    const value = this.tenant(ownerId).appSecrets?.[key];
    return value ? structuredClone(value) : null;
  }
  async saveSecret(ownerId, secret) {
    const data = this.tenant(ownerId);
    data.appSecrets = data.appSecrets || {};
    data.appSecrets[secret.key] = { ...structuredClone(secret), ownerId };
    return structuredClone(data.appSecrets[secret.key]);
  }
  async deleteSecret(ownerId, key) {
    const data = this.tenant(ownerId);
    if (data.appSecrets) delete data.appSecrets[key];
  }
  async saveSource(ownerId, source) {
    const data = this.tenant(ownerId); data.sources = data.sources || [];
    const record = { ...structuredClone(source), ownerId };
    const index = data.sources.findIndex(item => item.id === record.id);
    if (index >= 0) data.sources[index] = record; else data.sources.push(record);
    return structuredClone(record);
  }
  async deleteSource(ownerId, id) {
    const data = this.tenant(ownerId);
    data.sources = (data.sources || []).filter(item => item.id !== id);
  }
  async saveSourcePost(ownerId, post) {
    const data = this.tenant(ownerId); data.sourcePosts = data.sourcePosts || [];
    const record = { ...structuredClone(post), ownerId };
    const index = data.sourcePosts.findIndex(item => item.id === record.id);
    if (index >= 0) data.sourcePosts[index] = record; else data.sourcePosts.push(record);
    return structuredClone(record);
  }
  async deleteSourcePost(ownerId, id) {
    const data = this.tenant(ownerId);
    data.sourcePosts = (data.sourcePosts || []).filter(item => item.id !== id);
  }
  async saveAiJob(ownerId, job) {
    const data = this.tenant(ownerId); data.aiJobs = data.aiJobs || [];
    const record = { ...structuredClone(job), ownerId };
    const index = data.aiJobs.findIndex(item => item.id === record.id);
    if (index >= 0) data.aiJobs[index] = record; else data.aiJobs.push(record);
    return structuredClone(record);
  }
  async deleteAiJob(ownerId, id) {
    const data = this.tenant(ownerId);
    data.aiJobs = (data.aiJobs || []).filter(item => item.id !== id);
  }
  async listManagement(ownerId) {
    return structuredClone(this.tenant(ownerId).managementItems || []);
  }
  async saveManagement(ownerId, item) {
    const data = this.tenant(ownerId); data.managementItems = data.managementItems || [];
    const record = { ...structuredClone(item), ownerId };
    const index = data.managementItems.findIndex(entry => entry.id === record.id);
    if (index >= 0) data.managementItems[index] = record; else data.managementItems.push(record);
    return structuredClone(record);
  }
  async deleteManagement(ownerId, id) {
    const data = this.tenant(ownerId);
    data.managementItems = (data.managementItems || []).filter(item => item.id !== id);
  }
  async replaceWorkspace(ownerId, workspace) {
    const data = this.tenant(ownerId);
    // Keep channel connection and secrets; a backup never replaces them.
    this.tenants.set(ownerId, {
      ...data,
      settings: { ...structuredClone(workspace.settings), ownerId },
      videos: structuredClone(workspace.videos),
      pipeline: structuredClone(workspace.pipeline),
      sources: structuredClone(workspace.sources),
      sourcePosts: structuredClone(workspace.sourcePosts),
      aiJobs: structuredClone(workspace.aiJobs),
      managementItems: [],
      events: structuredClone(workspace.events)
    });
  }
  async claimVideo(ownerId, videoId, claimId) {
    const video = this.tenant(ownerId).videos.find(item => item.id === videoId);
    if (!video || video.youtubeId || !['approved', 'scheduled'].includes(video.status)) return null;
    video.status = 'uploading'; video.claimId = claimId; video.claimedAt = new Date().toISOString();
    return structuredClone(video);
  }
  async createUser(user) { this.users.set(user.email, structuredClone(user)); return structuredClone(user); }
  async findUserByEmail(email) { const u = this.users.get(email); return u ? structuredClone(u) : null; }
  async findUserById(id) { const u = [...this.users.values()].find(x => x.id === id); return u ? structuredClone(u) : null; }
  async updateUser(id, changes) {
    const user = [...this.users.values()].find(x => x.id === id);
    if (!user) return null;
    Object.assign(user, changes);
    return structuredClone(user);
  }
  async deleteUser(id) {
    const user = [...this.users.values()].find(x => x.id === id);
    if (user) this.users.delete(user.email);
    this.tenants.delete(id);
    for (const [hash, session] of this.sessions) if (session.userId === id) this.sessions.delete(hash);
  }
  async createSession(session) { this.sessions.set(session.tokenHash, structuredClone(session)); }
  async findSession(tokenHash) { const s = this.sessions.get(tokenHash); return s ? structuredClone(s) : null; }
  async deleteSession(tokenHash) { this.sessions.delete(tokenHash); }
  async touchSession(tokenHash, expiresAt) {
    const session = this.sessions.get(tokenHash);
    if (session) session.expiresAt = expiresAt;
  }
  async deleteUserSessions(userId) {
    for (const [hash, session] of this.sessions) if (session.userId === userId) this.sessions.delete(hash);
  }
  async listOwnerIds() { return [...this.users.values()].map(u => u.id); }
}

// Mongo store is the production persistence layer, scoped by ownerId.
export class MongoStore {
  isMongo = true;
  async ensureSeed(ownerId) {
    // Seed exactly once per owner, keyed on the settings singleton. Keying on
    // "any videos exist" resurrected the seed (and crashed on duplicate _id)
    // after a user deleted every video, permanently breaking their dashboard.
    if (await Settings.exists({ _id: `settings:${ownerId}` })) return;
    const seed = seedFor(ownerId);
    const insert = async (Model, records) => {
      try {
        await Model.insertMany(records.map(({ id, ...record }) => ({ _id: id, ...record })),
          { ordered: false });
      } catch (error) {
        // Tolerate duplicate _id from a partially completed earlier seed.
        if (error.code !== 11000 && !error.writeErrors?.every(e => e.code === 11000)) throw error;
      }
    };
    await insert(Video, seed.videos);
    await insert(PipelineItem, seed.pipeline);
    await insert(Event, seed.events);
    // Settings last: its presence marks seeding as complete.
    const { id: _seedSettingsId, ...seedSettings } = seed.settings;
    await Settings.findByIdAndUpdate(`settings:${ownerId}`, { ownerId, ...seedSettings },
      { upsert: true, runValidators: true });
  }
  async dashboard(ownerId) {
    await this.ensureSeed(ownerId);
    const [settings, videos, pipeline, events, youtubeConnection, sources, sourcePosts, aiJobs] = await Promise.all([
      Settings.findById(`settings:${ownerId}`),
      Video.find({ ownerId }).sort({ createdAt: 1 }),
      PipelineItem.find({ ownerId }).sort({ dayNumber: 1 }),
      Event.find({ ownerId }).sort({ createdAt: -1 }).limit(100),
      YouTubeConnection.findById(`youtube:${ownerId}`),
      SourceAccount.find({ ownerId }).sort({ createdAt: 1 }),
      SourcePost.find({ ownerId }).sort({ fetchedAt: -1 }).limit(200),
      AiJob.find({ ownerId }).sort({ updatedAt: -1 }).limit(200)
    ]);
    return {
      settings: plain(settings), videos: videos.map(plain), pipeline: pipeline.map(plain),
      events: events.map(plain), youtubeConnection: plain(youtubeConnection),
      sources: sources.map(plain), sourcePosts: sourcePosts.map(plain), aiJobs: aiJobs.map(plain)
    };
  }
  async saveVideo(ownerId, video) {
    const { id, ...data } = video;
    return plain(await Video.findOneAndUpdate({ _id: id, ownerId }, { ...data, ownerId },
      { new: true, upsert: true, runValidators: true }));
  }
  async deleteVideo(ownerId, id) { await Video.deleteOne({ _id: id, ownerId }); }
  async saveSettings(ownerId, settings) {
    const { id, ...data } = settings;
    return plain(await Settings.findByIdAndUpdate(`settings:${ownerId}`, { ...data, ownerId },
      { new: true, upsert: true, runValidators: true }));
  }
  async addEvent(ownerId, event) {
    const { id, ...data } = event;
    await Event.create({ _id: id, ...data, ownerId });
  }
  async getYouTubeConnection(ownerId) { return plain(await YouTubeConnection.findById(`youtube:${ownerId}`)); }
  async saveYouTubeConnection(ownerId, connection) {
    const { id, ...data } = connection;
    return plain(await YouTubeConnection.findByIdAndUpdate(`youtube:${ownerId}`, { ...data, ownerId },
      { new: true, upsert: true, runValidators: true }));
  }
  async deleteYouTubeConnection(ownerId) { await YouTubeConnection.findByIdAndDelete(`youtube:${ownerId}`); }
  async listSecrets(ownerId) { return (await AppSecret.find({ ownerId })).map(plain); }
  async getSecret(ownerId, key) { return plain(await AppSecret.findById(`${ownerId}:${key}`)); }
  async saveSecret(ownerId, secret) {
    const { id, ...data } = secret;
    return plain(await AppSecret.findByIdAndUpdate(`${ownerId}:${secret.key}`, { ...data, ownerId },
      { new: true, upsert: true, runValidators: true }));
  }
  async deleteSecret(ownerId, key) { await AppSecret.findByIdAndDelete(`${ownerId}:${key}`); }
  async saveSource(ownerId, source) {
    const { id, ...data } = source;
    return plain(await SourceAccount.findOneAndUpdate({ _id: id, ownerId }, { ...data, ownerId },
      { new: true, upsert: true, runValidators: true }));
  }
  async deleteSource(ownerId, id) { await SourceAccount.deleteOne({ _id: id, ownerId }); }
  async saveSourcePost(ownerId, post) {
    const { id, ...data } = post;
    return plain(await SourcePost.findOneAndUpdate({ _id: id, ownerId }, { ...data, ownerId },
      { new: true, upsert: true, runValidators: true }));
  }
  async deleteSourcePost(ownerId, id) { await SourcePost.deleteOne({ _id: id, ownerId }); }
  async saveAiJob(ownerId, job) {
    const { id, ...data } = job;
    return plain(await AiJob.findOneAndUpdate({ _id: id, ownerId }, { ...data, ownerId },
      { new: true, upsert: true, runValidators: true }));
  }
  async deleteAiJob(ownerId, id) { await AiJob.deleteOne({ _id: id, ownerId }); }
  async listManagement(ownerId) {
    return (await ManagementItem.find({ ownerId }).sort({ createdAt: 1 })).map(plain);
  }
  async saveManagement(ownerId, item) {
    const { id, ...data } = item;
    return plain(await ManagementItem.findOneAndUpdate({ _id: id, ownerId }, { ...data, ownerId },
      { new: true, upsert: true, runValidators: true }));
  }
  async deleteManagement(ownerId, id) { await ManagementItem.deleteOne({ _id: id, ownerId }); }
  async replaceWorkspace(ownerId, workspace) {
    const insert = async (Model, records) => {
      if (!records.length) return;
      await Model.insertMany(records.map(({ id, ...record }) => ({ _id: id, ...record, ownerId })),
        { ordered: false });
    };
    // Replace only this owner's workspace; connection and secrets are untouched.
    await Promise.all([
      Video.deleteMany({ ownerId }), PipelineItem.deleteMany({ ownerId }),
      Event.deleteMany({ ownerId }), SourceAccount.deleteMany({ ownerId }),
      SourcePost.deleteMany({ ownerId }), AiJob.deleteMany({ ownerId }),
      ManagementItem.deleteMany({ ownerId })
    ]);
    const { id: _settingsId, ...settings } = workspace.settings;
    await Settings.findByIdAndUpdate(`settings:${ownerId}`, { ...settings, ownerId },
      { upsert: true, runValidators: true });
    await insert(Video, workspace.videos);
    await insert(PipelineItem, workspace.pipeline);
    await insert(SourceAccount, workspace.sources);
    await insert(SourcePost, workspace.sourcePosts);
    await insert(AiJob, workspace.aiJobs);
    await insert(Event, workspace.events);
  }
  async claimVideo(ownerId, videoId, claimId) {
    return plain(await Video.findOneAndUpdate(
      // youtubeId: null also matches a missing field (e.g. restored backups).
      { _id: videoId, ownerId, status: { $in: ['approved', 'scheduled'] }, youtubeId: { $in: [null, ''] } },
      { status: 'uploading', claimId, claimedAt: new Date() },
      { new: true }
    ));
  }
  async createUser(user) {
    const { id, ...data } = user;
    return plain(await User.create({ _id: id, ...data }));
  }
  async findUserByEmail(email) { return plain(await User.findOne({ email })); }
  async findUserById(id) { return plain(await User.findById(id)); }
  async updateUser(id, changes) {
    return plain(await User.findByIdAndUpdate(id, changes, { new: true, runValidators: true }));
  }
  async deleteUser(id) {
    await Promise.all([
      User.findByIdAndDelete(id), Session.deleteMany({ userId: id }),
      Video.deleteMany({ ownerId: id }), PipelineItem.deleteMany({ ownerId: id }),
      Settings.deleteMany({ ownerId: id }), Event.deleteMany({ ownerId: id }),
      YouTubeConnection.deleteMany({ ownerId: id }), AppSecret.deleteMany({ ownerId: id }),
      SourceAccount.deleteMany({ ownerId: id }), SourcePost.deleteMany({ ownerId: id }), AiJob.deleteMany({ ownerId: id }),
      ManagementItem.deleteMany({ ownerId: id })
    ]);
  }
  async createSession(session) {
    const { id, ...data } = session;
    await Session.create({ _id: id, ...data });
  }
  async findSession(tokenHash) { return plain(await Session.findOne({ tokenHash })); }
  async deleteSession(tokenHash) { await Session.deleteOne({ tokenHash }); }
  async touchSession(tokenHash, expiresAt) {
    await Session.updateOne({ tokenHash }, { expiresAt: new Date(expiresAt) });
  }
  async deleteUserSessions(userId) { await Session.deleteMany({ userId }); }
  async listOwnerIds() { return (await User.find().select('_id')).map(u => u._id); }
}

export async function createStore() {
  // Without Mongo configured, run with per-user memory tenants for local review.
  if (!process.env.MONGODB_URI) return new MemoryStore();
  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
  // Build indexes (unique reference/dayNumber/dedupeKey, session TTL) before
  // serving. Non-fatal: pre-existing duplicate data must not brick startup;
  // app-level checks still guard those paths and the warning stays visible.
  const models = [AiJob, AppSecret, Event, ManagementItem, PipelineItem, Session, Settings,
    SourceAccount, SourcePost, User, Video, YouTubeConnection];
  const results = await Promise.allSettled(models.map(model => model.init()));
  for (const result of results) {
    if (result.status === 'rejected') console.error('Index build warning:', result.reason.message);
  }
  return new MongoStore();
}
