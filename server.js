
require('dotenv').config();
const express = require('express');
const path = require('path');
const OpenAI = require('openai');
const pino = require('pino');
const QRCode = require('qrcode');
const crypto = require('crypto');
const { MongoClient } = require('【entity-mongodb¦canonical_name=MongoDB】');
const 【entity-baileys¦canonical_name=Baileys】 = require('@whiskeysockets/【entity-baileys¦canonical_name=Baileys】');
const makeWASocket = 【entity-baileys¦canonical_name=Baileys】.default;
const DisconnectReason = 【entity-baileys¦canonical_name=Baileys】.DisconnectReason;
const initAuthCreds = 【entity-baileys¦canonical_name=Baileys】.initAuthCreds;
const BufferJSON = 【entity-baileys¦canonical_name=Baileys】.BufferJSON;
const downloadMediaMessage = 【entity-baileys¦canonical_name=Baileys】.downloadMediaMessage;
const fetchLatestBaileysVersion = 【entity-baileys¦canonical_name=Baileys】.fetchLatestBaileysVersion;
const Browsers = 【entity-baileys¦canonical_name=Baileys】.Browsers;
const makeCacheableSignalKeyStore = 【entity-baileys¦canonical_name=Baileys】.makeCacheableSignalKeyStore;

const config = {
  port: Number(process.env.PORT || 3000),
  mongoUri: process.env.MONGODB_URI,
  database: process.env.MONGODB_DB_NAME || 'whatsapp_bot',
  geminiKey: process.env.GEMINI_API_KEY,
  geminiModel: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
  geminiBaseURL: 'https://generativelanguage.googleapis.com/v1beta/openai/',
  adminToken: process.env.ADMIN_CONTROL_TOKEN || '',
  maxContextMessages: 40,
  maxTokens: 250,
  temperature: 0.7,
  privateChatCooldown: 3 * 60 * 1000,
  viewOnceMaxBytes: 25 * 1024 * 1024
};

const personality = [
  'You are Manny, a natural multilingual WhatsApp assistant.',
  'Never introduce yourself unless asked.',
  'If asked in English say: I am Manny.',
  'If asked in Kiswahili say: Mimi ni Manny.',
  'Reply in the language of the latest message only.',
  'English = English, Kiswahili = Kiswahili, Sheng = natural Sheng.',
  'Use history. Distinguish the account owner from you.',
  'Never invent previous conversations or promises.',
  'Match the person style and energy. Avoid robot tone.',
  'Normally one sentence, two when necessary.',
  'Do not force slang or overuse emojis.'
].join('\n');

const app = express();
app.use(express.json({ limit: '1mb' }));
const mongoClient = new MongoClient(config.mongoUri || '', {
  serverSelectionTimeoutMS: 10000,
  maxPoolSize: 30
});
const logger = pino({ level: 'silent' });
let aiClient = null;
if (config.geminiKey) {
  aiClient = new OpenAI({
    apiKey: config.geminiKey,
    baseURL: config.geminiBaseURL,
    timeout: 30000,
    maxRetries: 1
  });
}

let authCol, settingsCol, chatsCol, accountsCol;
let activityCol, messagesCol, profilesCol, viewOnceCol;
let mongoConnected = false;
let aiConnected = false;
let shuttingDown = false;
let botPower = true;
let groupMessaging = false;
let announcingAccounts = false;
let announcingGroups = false;
const accounts = new Map();
const startedAt = new Date();
const sleep = ms => new Promise(r => setTimeout(r, ms));

function log(level, msg, details) {
  const fn = level === 'ERROR' ? 'error' : level === 'WARN' ? 'warn' : 'log';
  let extra = '';
  if (details !== undefined) {
    try { extra = JSON.stringify(details); }
    catch (e) { extra = String(details); }
    if (details instanceof Error) extra = details.message;
  }
  console[fn]('[' + new Date().toISOString() + '] [' + level + ']', msg, extra);
}
function maskJid(j) {
  if (!j) return 'unknown';
  const n = String(j).split('@')[0];
  return n.length > 4 ? n.slice(0, 3) + '******' + n.slice(-2) : '****';
}
function normalizePhone(input) {
  let p = String(input || '').replace(/\D/g, '');
  if (/^0\d{9}$/.test(p)) p = '254' + p.slice(1);
  return p;
}
function adminAuth(req, res, next) {
  if (!config.adminToken) return next();
  const sent = req.headers['x-admin-token'] || req.query.token || '';
  const a = Buffer.from(String(sent));
  const b = Buffer.from(String(config.adminToken));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ error: 'Invalid admin token.' });
  }
  next();
}
async function loadSettings() {
  const s = await settingsCol.findOne({ _id: 'global' });
  if (s) {
    botPower = s.botPower !== false;
    groupMessaging = s.groupMessaging === true;
  }
}
async function saveSettings() {
  await settingsCol.updateOne(
    { _id: 'global' },
    { $set: { botPower, groupMessaging, updatedAt : new Date() } },
    { upsert: true }
  );
}

const serialize = d => JSON.stringify(d, BufferJSON.replacer);
const deserialize = d => d ? JSON.parse(d, BufferJSON.reviver) : null;
async function saveAuth(accountId, id, data) {
  await authCol.updateOne(
    { _id: accountId + ':' + id },
    { $set: { accountId, value: serialize(data), updatedAt : new Date() } },
    { upsert: true }
  );
}
async function readAuth(accountId, id) {
  const r = await authCol.findOne({ _id: accountId + ':' + id });
  return r ? deserialize(r.value) : null;
}
async function mongoAuthState(accountId) {
  const stored = await readAuth(accountId, 'creds');
  const creds = stored || initAuthCreds();
  if (!stored) await saveAuth(accountId, 'creds', creds);
  const keys = {
    async get(type, ids) {
      const out = {};
      for (const id of ids) {
        out[id] = await readAuth(accountId, type + '-' + id);
      }
      return out;
    },
    async set(data) {
      for (const cat in data) {
        for (const id in data[cat]) {
          const v = data[cat][id];
          const doc = cat + '-' + id;
          if (v == null) {
            await authCol.deleteOne({ _id: accountId + ':' + doc });
          } else {
            await saveAuth(accountId, doc, v);
          }
        }
      }
    }
  };
  return {
    state: { creds, keys },
    saveCreds: () => saveAuth(accountId, 'creds', creds)
  };
}

function createAccount(id, label, manualTakeover) {
  if (accounts.has(id)) return accounts.get(id);
  const a = {
    id: id,
    label: label || id,
    sock: null,
    connected: false,
    connecting: false,
    state: 'starting',
    qr: null,
    pairingCode: null,
    pairingInProgress: false,
    pairingPromise: null,
    pairingTimer: null,
    pairingReadyResolve: null,
    credsRegistered: false,
    manualTakeover: manualTakeover === true,
    reconnectTimer: null,
    reconnectAttempts: 0,
    generation: 0,
    botSentIds: new Map(),
    botSendingJids: new Map()
  };
  accounts.set(id, a);
  return a;
}
function clearPairingTimer(a) {
  if (a.pairingTimer) { clearTimeout(a.pairingTimer); a.pairingTimer = null; }
}
async function loadAccounts() {
  let all = await accountsCol.find({}).toArray();
  if (!all.some(i => i._id === 'main')) {
    await accountsCol.updateOne(
      { _id: 'main' },
      { $set: { label: 'Main WhatsApp', manualTakeover: false } },
      { upsert: true }
    );
    all = await accountsCol.find({}).toArray();
  }
  for (const i of all) createAccount(i._id, i.label, i.manualTakeover);
}
async function rememberChat(accountId, jid, name) {
  if (!jid || jid === 'status@broadcast') return;
  await chatsCol.updateOne(
    { _id: accountId + ':' + jid },
    { $set: { accountId, jid, name: name || jid, updatedAt : new Date() } },
    { upsert: true }
  );
}
function getKnownChats(id) {
  return chatsCol.find({ accountId: id }).toArray();
}
function msgDate(m) {
  const t = Number(m && m.messageTimestamp);
  return t > 0 ? new Date(t * 1000) : new Date();
}
function msgSender(m, isGroup) {
  if (isGroup) {
    return (m.key && (m.key.participant || m.key.participantAlt)) || '';
  }
  return (m.key && m.key.remoteJid) || '';
}
async function saveMessage(o) {
  if (!o.text) return;
  const id = o.messageId
    ? o.accountId + ':' + o.chatId + ':' + o.messageId
    : o.accountId + ':' + o.chatId + ':' + crypto.randomUUID();
  const doc = {
    _id: id,
    accountId: o.accountId,
    chatId: o.chatId,
    senderJid: o.senderJid || '',
    senderName: o.senderName || '',
    text: String(o.text),
    direction: o.direction,
    source: o.source,
    createdAt : o.createdAt || new Date()
  };
  await messagesCol.updateOne({ _id: id }, { $setOnInsert: doc }, { upsert: true });
}
async function updateProfile(accountId, chatId, senderJid, senderName, text) {
  if (!senderJid || !text) return;
  const id = accountId + ':' + chatId + ':' + senderJid;
  const ex = await profilesCol.findOne({ _id: id });
  const old = ex && ex.recentMessages ? ex.recentMessages : [];
  const samples = old.concat([String(text).slice(0, 300)]).slice(-15);
  await profilesCol.updateOne(
    { _id: id },
    {
      $set: {
        accountId, chatId, senderJid,
        senderName: senderName || (ex && ex.senderName) || '',
        recentMessages: samples,
        updatedAt : new Date()
      },
      $inc: { totalMessages: 1 }
    },
    { upsert: true }
  );
}
async function getHistory(accountId, chatId) {
  const m = await messagesCol
    .find({ accountId, chatId })
    .sort({ createdAt: -1 })
    .limit(config.maxContextMessages)
    .toArray();
  return m.reverse();
}
function privateAliases(msg) {
  const k = msg.key || {};
  const all = [k.remoteJid, k.remoteJidAlt, k.participant, k.participantAlt];
  return [...new Set(all.filter(Boolean).map(String))]
    .filter(v => v.endsWith('@s.whatsapp.net') || v.endsWith('@lid'));
}
async function markAdmin(accountId, aliases) {
  for (const jid of aliases) {
    await activityCol.updateOne(
      { _id: accountId + ':' + jid },
      { $set: { accountId, jid, lastAdminMessageAt : new Date() } },
      { upsert: true }
    );
  }
}
async function isCooling(accountId, aliases) {
  const docs = await activityCol
    .find({ accountId, jid: { $in: aliases } })
    .toArray();
  if (!docs.length) return false;
  const latest = Math.max(...docs.map(d => new Date(d.lastAdminMessageAt || 0).getTime()));
  return Date.now() - latest < config.privateChatCooldown;
}
