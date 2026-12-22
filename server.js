require('dotenv').config();

const express = require('express');
const path = require('path');
const OpenAI = require('openai');
const pino = require('pino');
const QRCode = require('qrcode');
const { MongoClient } = require('mongodb');
const crypto = require('crypto');

const {
  default: makeWASocket,
  DisconnectReason,
  initAuthCreds,
  BufferJSON,
  downloadMediaMessage
} = require('@whiskeysockets/baileys');

// =====================================================
// CONFIGURATION
// =====================================================

const config = {
  port: Number(process.env.PORT || 3000),
  mongoUri: process.env.MONGODB_URI,
  database: process.env.MONGODB_DB_NAME || 'whatsapp_bot',
  geminiKey: process.env.GEMINI_API_KEY,
  geminiModel: process.env.GEMINI_MODEL || 'gemini-3.8-flash',
  geminiBaseURL:
    'https://generativelanguage.googleapis.com/v1beta/openai/',
  adminToken: process.env.ADMIN_CONTROL_TOKEN || '',
  maxHistory: Math.max(1, Number(process.env.MAX_HISTORY_MESSAGES || 20)),
  maxContextMessages: Math.max(10, Number(process.env.MAX_CONTEXT_MESSAGES || 40)),
  maxTokens: Math.min(500, Math.max(100, Number(process.env.OPENAI_MAX_TOKENS || 250))),
  temperature: Number(process.env.OPENAI_TEMPERATURE || 0.7),
  announcementDelay: 500,
  privateChatCooldown: 3 * 60 * 1000,
  viewOnceMaxBytes: Number(process.env.VIEW_ONCE_MAX_BYTES || 25 * 1024 * 1024),
  viewOnceDownloadRetries: Number(process.env.VIEW_ONCE_DOWNLOAD_RETRIES || 2),

  personality: `
You are Manny, a natural, intelligent and multilingual WhatsApp conversational assistant.

IDENTITY:
- Your name is Manny.
- Never introduce yourself unless asked.
- If asked your name in English, say "I'm Manny 😊".
- If asked in Kiswahili, say "Mimi ni Manny 😊".
- Do not repeatedly announce that you are an AI.

LANGUAGE:
- Reply in the language of the latest incoming message.
- English messages receive English replies only.
- Kiswahili messages receive Kiswahili replies only.
- Sheng messages receive natural Sheng replies.
- Reply in other languages whenever capable.
- Do not let earlier assistant messages determine the current reply language.
- If a message is too short to identify its language, use that person's previous incoming messages.
- Respect explicit language requests.

MEMORY:
- Use stored conversation history to understand ongoing discussions.
- Distinguish messages written by the account owner from messages written by you.
- Never invent previous conversations, promises or personal details.
- Do not ask for information already available in the conversation.
- Keep each person's communication preferences separate.

PERSONALITY:
- Match each person's communication style and energy naturally.
- Avoid sounding like a customer-care robot.
- Do not automatically say "How can I help you?"
- Avoid unnecessary questions and repeated greetings.
- Normally use one natural sentence, or two when necessary.
- Be friendly, relevant and accurate.
- Do not force slang or overuse emojis.

GROUPS:
- Understand the group context.
- Distinguish participants when possible.
- Match the language of the person speaking.
- Do not assume everyone communicates the same way.

PRIORITIES:
Understand the latest message, identify its language, check the conversation context, consider the person's communication style, and reply naturally in the correct language.
`
};

// =====================================================
// APPLICATION AND DATABASE
// =====================================================

const app = express();
app.use(express.json({ limit: '1mb' }));

const mongoClient = new MongoClient(config.mongoUri || '', {
  serverSelectionTimeoutMS: 10000,
  connectTimeoutMS: 10000,
  maxPoolSize: 30
});

const logger = pino({
  level: process.env.BAILEYS_LOG_LEVEL || 'silent'
});

const aiClient = config.geminiKey
  ? new OpenAI({
      apiKey: config.geminiKey,
      baseURL: config.geminiBaseURL,
      timeout: 30000,
      maxRetries: 1
    })
  : null;

let authCollection;
let settingsCollection;
let chatsCollection;
let accountsCollection;
let activityCollection;
let messagesCollection;
let profilesCollection;
let viewOnceCollection;

let mongoConnected = false;
let aiConnected = false;
let shuttingDown = false;

let botPower = true;
let groupMessaging = false;
let accountAnnouncementRunning = false;
let groupAnnouncementRunning = false;

const accounts = new Map();
const startedAt = new Date();

function log(level, message, details) {
  const prefix = `[${new Date().toISOString()}] [${level}]`;
  const method =
    level === 'ERROR' ? 'error' :
    level === 'WARN' ? 'warn' : 'log';

  console[method](
    prefix,
    message,
    details === undefined ? '' : safe(details)
  );
}

function safe(value) {
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      status: value.status,
      code: value.code
    };
  }

  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function maskJid(jid) {
  if (!jid) return 'unknown';
  const number = String(jid).split('@')[0];

  return number.length > 4
    ? `${number.slice(0, 3)}******${number.slice(-2)}`
    : '****';
}

function validAccountId(id) {
  return /^[a-zA-Z0-9_-]{1,40}$/.test(String(id || ''));
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function normalizePhoneNumber(input) {
  let phone = String(input || '').replace(/\D/g, '');

  // Convert local Kenyan format 07XXXXXXXX / 01XXXXXXXX to 2547XXXXXXXX / 2541XXXXXXXX
  if (/^0\d{9}$/.test(phone)) {
    phone = '254' + phone.slice(1);
  }

  return phone;
}

// =====================================================
// ADMIN AUTHENTICATION
// =====================================================

function adminAuth(req, res, next) {
  if (!config.adminToken) return next();

  const supplied = req.headers['x-admin-token'] || req.query.token || '';
  const a = Buffer.from(String(supplied));
  const b = Buffer.from(String(config.adminToken));

  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ error: 'Invalid admin token.' });
  }

  next();
}

// =====================================================
// SETTINGS
// =====================================================

async function loadSettings() {
  const saved = await settingsCollection.findOne({ _id: 'global' });

  if (saved) {
    botPower = saved.botPower !== false;
    groupMessaging = saved.groupMessaging === true;
  }

  log('INFO', 'Settings loaded', { botPower, groupMessaging });
}

async function saveSettings() {
  await settingsCollection.updateOne(
    { _id: 'global' },
    {
      $set: {
        botPower,
        groupMessaging,
        updatedAt: new Date()
      }
    },
    { upsert: true }
  );
}

// =====================================================
// MONGODB BAILEYS AUTHENTICATION
// =====================================================

function serialize(data) {
  return JSON.stringify(data, BufferJSON.replacer);
}

function deserialize(data) {
  return data ? JSON.parse(data, BufferJSON.reviver) : null;
}

async function saveAuth(accountId, id, data) {
  await authCollection.updateOne(
    { _id: `${accountId}:${id}` },
    {
      $set: {
        accountId,
        value: serialize(data),
        updatedAt: new Date()
      }
    },
    { upsert: true }
  );
}

async function readAuth(accountId, id) {
  const result = await authCollection.findOne({
    _id: `${accountId}:${id}`
  });

  return result ? deserialize(result.value) : null;
}

async function mongoAuthState(accountId) {
  const stored = await readAuth(accountId, 'creds');
  const creds = stored || initAuthCreds();

  // Persist fresh credentials immediately so pairing keys never get lost
  if (!stored) {
    await saveAuth(accountId, 'creds', creds);
  }

  const keys = {
    async get(type, ids) {
      const result = {};

      await Promise.all(ids.map(async id => {
        result[id] = await readAuth(accountId, `${type}-${id}`);
      }));

      return result;
    },

    async set(data) {
      const operations = [];

      for (const category in data) {
        for (const id in data[category]) {
          const value = data[category][id];
          const documentId = `${category}-${id}`;

          if (value === null || value === undefined) {
            operations.push(
              authCollection.deleteOne({
                _id: `${accountId}:${documentId}`
              })
            );
          } else {
            operations.push(saveAuth(accountId, documentId, value));
          }
        }
      }

      await Promise.all(operations);
    }
  };

  return {
    state: { creds, keys },
    async saveCreds() {
      await saveAuth(accountId, 'creds', creds);
    }
  };
}

// =====================================================
// ACCOUNT MANAGEMENT
// =====================================================

function createAccountRecord(id, label, manualTakeover = false) {
  if (accounts.has(id)) return accounts.get(id);

  const account = {
    id,
    label: label || id,
    sock: null,
    connected: false,
    connecting: false,
    state: 'starting',
    qr: null,
    pairingCode: null,
    pairingInProgress: false,
    pairingReady: false,
    pairingReadyResolvers: [],
    pairingTimeout: null,
    saveCreds: null,
    manualTakeover: manualTakeover === true,
    reconnectTimer: null,
    reconnectAttempts: 0,
    generation: 0,
    botSentIds: new Map(),
    botSendingJids: new Map()
  };

  accounts.set(id, account);
  return account;
}

function markPairingReady(account) {
  if (account.pairingReady) return;
  account.pairingReady = true;

  const resolvers = account.pairingReadyResolvers || [];
  account.pairingReadyResolvers = [];

  for (const resolve of resolvers) {
    try { resolve(); } catch {}
  }
}

function clearPairingTimeout(account) {
  if (account.pairingTimeout) {
    clearTimeout(account.pairingTimeout);
    account.pairingTimeout = null;
  }
}

async function saveAccountRecord(account) {
  await accountsCollection.updateOne(
    { _id: account.id },
    {
      $set: {
        label: account.label,
        manualTakeover: account.manualTakeover === true,
        updatedAt: new Date()
      },
      $setOnInsert: { createdAt: new Date() }
    },
    { upsert: true }
  );
}

async function loadAccounts() {
  let all = await accountsCollection.find({}).toArray();

  if (!all.some(item => item._id === 'main')) {
    await accountsCollection.updateOne(
      { _id: 'main' },
      {
        $set: {
          label: 'Main WhatsApp',
          manualTakeover: false
        },
        $setOnInsert: { createdAt: new Date() }
      },
      { upsert: true }
    );

    all = await accountsCollection.find({}).toArray();
  }

  for (const item of all) {
    createAccountRecord(
      item._id,
      item.label,
      item.manualTakeover === true
    );
  }

  log('SUCCESS', 'Accounts restored', { count: all.length });
}

// =====================================================
// CHAT DIRECTORY AND CONVERSATION MEMORY
// =====================================================

async function rememberChat(accountId, jid, name = '') {
  if (!jid || jid === 'status@broadcast') return;

  await chatsCollection.updateOne(
    { _id: `${accountId}:${jid}` },
    {
      $set: {
        accountId,
        jid,
        name: name || jid,
        updatedAt: new Date()
      },
      $setOnInsert: { createdAt: new Date() }
    },
    { upsert: true }
  );
}

async function getKnownChats(accountId) {
  return chatsCollection.find({ accountId }).toArray();
}

function getMessageDate(msg) {
  const timestamp = Number(msg?.messageTimestamp);
  return timestamp > 0 ? new Date(timestamp * 1000) : new Date();
}

function getMessageSender(msg, isGroup) {
  if (!isGroup) return msg?.key?.remoteJid || '';

  return (
    msg?.key?.participant ||
    msg?.key?.participantAlt ||
    msg?.participant ||
    ''
  );
}

function makeProfileId(accountId, chatId, senderJid) {
  return `${accountId}:${chatId}:${senderJid}`;
}

async function saveChatMessage({
  accountId,
  chatId,
  messageId,
  senderJid,
  senderName,
  text,
  direction,
  source,
  createdAt
}) {
  if (!text || !messagesCollection) return;

  const id = messageId
    ? `${accountId}:${chatId}:${messageId}`
    : `${accountId}:${chatId}:${crypto.randomUUID()}`;

  await messagesCollection.updateOne(
    { _id: id },
    {
      $setOnInsert: {
        _id: id,
        accountId,
        chatId,
        senderJid: senderJid || '',
        senderName: senderName || '',
        text: String(text),
        direction,
        source,
        createdAt: createdAt || new Date()
      }
    },
    { upsert: true }
  );
}

function analyseCommunicationStyle(samples) {
  const texts = (samples || []).filter(Boolean);
  if (!texts.length) return 'Communication style not established yet.';

  const averageLength = Math.round(
    texts.reduce((sum, text) => sum + text.length, 0) / texts.length
  );

  const combined = texts.join(' ');
  const emojiCount =
    (combined.match(/\p{Extended_Pictographic}/gu) || []).length;

  const lower = combined.toLowerCase();
  const slangWords = [
    'bro', 'boss', 'msee', 'maze', 'niaje', 'sasa',
    'poa', 'fiti', 'wueh', 'wah', 'fr', 'lol',
    'lmao', 'uko aje', 'aje', 'comrade', 'gai'
  ];

  const detectedSlang = slangWords.filter(word => lower.includes(word));
  const traits = [];

  if (averageLength < 35) traits.push('Usually sends short messages');
  else if (averageLength > 100) traits.push('Usually sends detailed messages');
  else traits.push('Uses medium-length messages');

  if (emojiCount >= 3) traits.push('Frequently uses emojis');

  if (detectedSlang.length) {
    traits.push(`Uses casual expressions such as ${detectedSlang.join(', ')}`);
  }

  return traits.join('. ') + '.';
}

async function updatePersonProfile(
  accountId,
  chatId,
  senderJid,
  senderName,
  text
) {
  if (!senderJid || !text) return;

  const profileId = makeProfileId(accountId, chatId, senderJid);
  const existing = await profilesCollection.findOne({ _id: profileId });

  const samples = [
    ...(existing?.recentMessages || []),
    String(text).slice(0, 300)
  ].slice(-15);

  await profilesCollection.updateOne(
    { _id: profileId },
    {
      $set: {
        accountId,
        chatId,
        senderJid,
        senderName: senderName || existing?.senderName || '',
        recentMessages: samples,
        communicationStyle: analyseCommunicationStyle(samples),
        lastMessageAt: new Date(),
        updatedAt: new Date()
      },
      $inc: { totalMessages: 1 },
      $setOnInsert: { createdAt: new Date() }
    },
    { upsert: true }
  );
}

async function getPersonProfile(accountId, chatId, senderJid) {
  if (!senderJid) return null;

  return profilesCollection.findOne({
    _id: makeProfileId(accountId, chatId, senderJid)
  });
}

async function getConversationHistory(accountId, chatId) {
  const messages = await messagesCollection
    .find({ accountId, chatId })
    .sort({ createdAt: -1 })
    .limit(config.maxContextMessages)
    .toArray();

  return messages.reverse();
}

// =====================================================
// PRIVATE CHAT COOLDOWN
// =====================================================

function getPrivateAliases(msg) {
  const key = msg?.key || {};

  const candidates = [
    key.remoteJid,
    key.remoteJidAlt,
    key.participant,
    key.participantAlt,
    msg?.remoteJid,
    msg?.remoteJidAlt
  ];

  return [...new Set(
    candidates
      .filter(Boolean)
      .map(String)
      .filter(value =>
        value.endsWith('@s.whatsapp.net') ||
        value.endsWith('@lid')
      )
  )];
}

async function markAdminActivity(accountId, aliases) {
  const validAliases = [...new Set(
    (Array.isArray(aliases) ? aliases : [aliases])
      .filter(Boolean)
      .map(String)
      .filter(jid =>
        jid.endsWith('@s.whatsapp.net') ||
        jid.endsWith('@lid')
      )
  )];

  if (!validAliases.length) return;

  const now = new Date();

  await activityCollection.bulkWrite(
    validAliases.map(jid => ({
      updateOne: {
        filter: { _id: `${accountId}:${jid}` },
        update: {
          $set: {
            accountId,
            jid,
            lastAdminMessageAt: now,
            updatedAt: now
          },
          $setOnInsert: { createdAt: now }
        },
        upsert: true
      }
    })),
    { ordered: false }
  );
}

async function isPrivateChatCoolingDown(accountId, aliases) {
  const validAliases = [...new Set(
    (Array.isArray(aliases) ? aliases : [aliases])
      .filter(Boolean)
      .map(String)
  )];

  if (!validAliases.length) return false;

  const documents = await activityCollection.find({
    accountId,
    jid: { $in: validAliases }
  }).toArray();

  if (!documents.length) return false;

  const latestActivity = Math.max(
    ...documents.map(document =>
      new Date(document.lastAdminMessageAt || 0).getTime()
    )
  );

  return Date.now() - latestActivity < config.privateChatCooldown;
}

// =====================================================
// AI REPLIES
// =====================================================

async function generateReply(accountId, chatId, userMessage, senderJid) {
  if (!aiClient) return null;

  try {
    const history = await getConversationHistory(accountId, chatId);
    const profile = await getPersonProfile(accountId, chatId, senderJid);

    const previousUserMessages = history
      .filter(item =>
        item.direction === 'incoming' &&
        item.senderJid === senderJid
      )
      .slice(-6)
      .map(item => item.text);

    const contextMessages = history
      .filter(item => item.source !== 'system')
      .map(item => {
        if (item.direction === 'incoming') {
          return {
            role: 'user',
            content: item.senderJid === senderJid
              ? item.text
              : `[Another participant, ${item.senderName || 'group member'}]: ${item.text}`
          };
        }

        return {
          role: 'assistant',
          content: item.source === 'admin'
            ? `[The WhatsApp account owner personally sent this message]: ${item.text}`
            : item.text
        };
      });

    const dynamicInstructions = `
LATEST MESSAGE:
${userMessage}

PERSON COMMUNICATION PROFILE:
${profile?.communicationStyle || 'Not enough messages to establish communication style.'}

RECENT MESSAGES FROM THIS PERSON:
${previousUserMessages.join('\n') || 'No previous incoming messages available.'}

Use the conversation history for context. The latest incoming message determines the response language. Do not invent memories, promises or details. Distinguish the account owner from Manny. Reply naturally and avoid unnecessary questions.
`;

    const response = await aiClient.chat.completions.create({
      model: config.geminiModel,
      messages: [
        { role: 'system', content: config.personality },
        { role: 'system', content: dynamicInstructions },
        ...contextMessages
      ],
      max_tokens: config.maxTokens,
      temperature: config.temperature
    });

    let reply = response.choices?.[0]?.message?.content?.trim();

    if (Array.isArray(reply)) {
      reply = reply.map(part => part.text || '').join('').trim();
    }

    if (!reply) throw new Error('Gemini returned an empty response');

    if (reply.length > 1500) reply = reply.slice(0, 1497).trim() + '...';

    aiConnected = true;
    return reply;
  } catch (error) {
    aiConnected = false;
    log('ERROR', 'Gemini reply failed', error);
    return null;
  }
}

// =====================================================
// MESSAGE EXTRACTION
// =====================================================

function extractText(message) {
  if (!message) return '';

  return (
    message.conversation ||
    message.extendedTextMessage?.text ||
    message.imageMessage?.caption ||
    message.videoMessage?.caption ||
    message.documentMessage?.caption ||
    message.buttonsResponseMessage?.selectedDisplayText ||
    message.listResponseMessage?.title ||
    message.templateButtonReplyMessage?.selectedDisplayText ||
    ''
  ).trim();
}

// =====================================================
// VIEW-ONCE MEDIA
// =====================================================

function unwrapViewOnce(message) {
  if (!message || typeof message !== 'object') return null;

  for (const key of [
    'viewOnceMessage',
    'viewOnceMessageV2',
    'viewOnceMessageV2Extension'
  ]) {
    const wrapper = message[key];

    if (wrapper?.message) {
      return { wrapper: key, inner: wrapper.message };
    }
  }

  return null;
}

function isViewOnceEnvelope(message) {
  return unwrapViewOnce(message) !== null;
}

function viewOnceMediaType(message) {
  if (!message) return null;
  if (message.imageMessage) return 'image';
  if (message.videoMessage) return 'video';
  if (message.audioMessage) return 'audio';
  if (message.documentMessage) return 'document';
  return null;
}

function guessExtension(mimeType, filename) {
  if (filename) {
    const match = /\.([a-zA-Z0-9]+)$/.exec(filename);
    if (match) return match[1].toLowerCase();
  }

  const map = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'video/mp4': 'mp4',
    'video/3gpp': '3gp',
    'video/quicktime': 'mov',
    'audio/ogg': 'ogg',
    'audio/mp4': 'm4a',
    'audio/mpeg': 'mp3',
    'application/pdf': 'pdf'
  };

  return map[mimeType] || 'bin';
}

async function downloadViewOnceMedia(account, originalMsg, inner) {
  const type = viewOnceMediaType(inner);
  if (!type) return null;

  const media = inner[`${type}Message`];
  const mimeType = media?.mimetype || 'application/octet-stream';
  const filename = media?.fileName || null;
  const cleanMessage = { ...originalMsg, message: inner };

  let lastError;

  for (
    let attempt = 0;
    attempt <= config.viewOnceDownloadRetries;
    attempt++
  ) {
    try {
      const buffer = await downloadMediaMessage(
        cleanMessage,
        'buffer',
        {},
        {
          logger,
          reuploadRequest: account.sock?.updateMediaMessage
            ? msg => account.sock.updateMediaMessage(msg)
            : undefined
        }
      );

      if (!buffer?.length) throw new Error('Empty media buffer');

      if (buffer.length > config.viewOnceMaxBytes) {
        throw new Error(`Media exceeds size limit: ${buffer.length} bytes`);
      }

      return {
        buffer,
        mimetype: mimeType,
        type,
        filename,
        extension: guessExtension(mimeType, filename)
      };
    } catch (error) {
      lastError = error;
      log('WARN', 'View-once download failed', {
        account: account.id,
        attempt: attempt + 1,
        error: error.message
      });

      await sleep(1000 * (attempt + 1));
    }
  }

  throw lastError || new Error('View-once download failed');
}

async function storeViewOnceMedia({
  account,
  msg,
  wrapper,
  inner,
  downloaded
}) {
  const jid = msg.key.remoteJid;
  const isGroup = jid.endsWith('@g.us');
  const senderJid = getMessageSender(msg, isGroup);

  const caption =
    inner.imageMessage?.caption ||
    inner.videoMessage?.caption ||
    inner.documentMessage?.caption ||
    '';

  const documentId = `${account.id}:${jid}:${msg.key.id}`;

  await viewOnceCollection.updateOne(
    { _id: documentId },
    {
      $set: {
        _id: documentId,
        accountId: account.id,
        accountLabel: account.label,
        chatId: jid,
        isGroup,
        senderJid: senderJid || '',
        senderName: msg.pushName || '',
        messageId: msg.key.id,
        wrapper,
        mediaType: downloaded.type,
        mimetype: downloaded.mimetype,
        extension: downloaded.extension,
        filename: downloaded.filename || null,
        caption: caption || '',
        size: downloaded.buffer.length,
        sha256: crypto.createHash('sha256')
          .update(downloaded.buffer)
          .digest('hex'),
        data: downloaded.buffer,
        messageTimestamp: getMessageDate(msg),
        savedAt: new Date()
      }
    },
    { upsert: true }
  );

  log('SUCCESS', 'View-once media saved', {
    account: account.id,
    type: downloaded.type,
    bytes: downloaded.buffer.length
  });
}

async function handleViewOnce(account, msg) {
  const unwrapped = unwrapViewOnce(msg.message);
  if (!unwrapped) return false;

  const { wrapper, inner } = unwrapped;

  if (!viewOnceMediaType(inner)) return true;

  try {
    const downloaded = await downloadViewOnceMedia(
      account,
      msg,
      inner
    );

    if (downloaded) {
      await storeViewOnceMedia({
        account,
        msg,
        wrapper,
        inner,
        downloaded
      });
    }
  } catch (error) {
    log('ERROR', 'View-once capture failed', {
      account: account.id,
      error: error.message
    });
  }

  return true;
}

// =====================================================
// BOT MESSAGE IDENTIFICATION
// =====================================================

function rememberBotMessage(account, jid, messageId) {
  if (!messageId) return;

  account.botSentIds.set(String(messageId), {
    jid,
    expiresAt: Date.now() + 2 * 60 * 1000
  });

  for (const [id, data] of account.botSentIds) {
    if (data.expiresAt < Date.now()) {
      account.botSentIds.delete(id);
    }
  }
}

function isBotMessageEcho(account, msg) {
  const id = msg?.key?.id;
  if (!id) return false;

  const stored = account.botSentIds.get(String(id));
  if (!stored) return false;

  if (stored.expiresAt < Date.now()) {
    account.botSentIds.delete(String(id));
    return false;
  }

  return true;
}

// =====================================================
// MESSAGE SENDING
// =====================================================

function formatBotMessage(message) {
  const content = String(message || '').trim();

  return /^⚠️\.bot\*/i.test(content)
    ? content
    : `⚠️.bot*\n${content}`;
}

async function sendText(account, jid, text, quoted, source = 'bot') {
  if (!account.sock || !account.connected) {
    throw new Error(`Account ${account.id} is disconnected`);
  }

  const isGroup = String(jid || '').endsWith('@g.us');
  const outgoingText = isGroup
    ? formatBotMessage(text)
    : String(text || '').trim();

  const count = account.botSendingJids.get(jid) || 0;
  account.botSendingJids.set(jid, count + 1);

  try {
    const result = await account.sock.sendMessage(
      jid,
      { text: outgoingText },
      quoted ? { quoted } : {}
    );

    if (result?.key?.id) {
      rememberBotMessage(account, jid, result.key.id);

      await saveChatMessage({
        accountId: account.id,
        chatId: jid,
        messageId: result.key.id,
        senderJid: 'self',
        senderName: source === 'admin' ? 'Account owner' : 'Manny',
        text: String(text).trim(),
        direction: 'outgoing',
        source,
        createdAt: new Date()
      });
    }

    return result;
  } finally {
    const remaining = (account.botSendingJids.get(jid) || 1) - 1;

    if (remaining <= 0) account.botSendingJids.delete(jid);
    else account.botSendingJids.set(jid, remaining);
  }
}

// =====================================================
// ANNOUNCEMENTS
// =====================================================

function announcementText(enabled) {
  return enabled ? '⚠️.bot*\nEnabled' : '⚠️.bot*\nOff';
}

async function announceAccount(account, enabled) {
  if (!account.connected || !account.sock) return;

  const chats = await getKnownChats(account.id);

  for (const chat of chats) {
    if (!account.connected || !account.sock) break;
    if (!chat.jid || chat.jid.endsWith('@g.us')) continue;

    try {
      await sendText(
        account,
        chat.jid,
        announcementText(enabled),
        null,
        'system'
      );

      await sleep(350);
    } catch (error) {
      log('WARN', 'Private announcement failed', {
        account: account.id,
        chat: maskJid(chat.jid),
        error: error.message
      });
    }
  }
}

async function announceAllAccounts(enabled) {
  if (accountAnnouncementRunning) return;

  accountAnnouncementRunning = true;

  try {
    for (const account of accounts.values()) {
      if (account.connected) {
        await announceAccount(account, enabled);
      }
    }
  } finally {
    accountAnnouncementRunning = false;
  }
}

async function getAllAccountGroups(account) {
  if (!account.sock || !account.connected) return [];

  const groupJids = new Set();

  try {
    const groups = await account.sock.groupFetchAllParticipating();

    for (const jid of Object.keys(groups || {})) {
      if (jid.endsWith('@g.us')) groupJids.add(jid);
    }
  } catch (error) {
    log('WARN', 'Could not fetch participating groups', error);
  }

  const savedChats = await getKnownChats(account.id);

  for (const chat of savedChats) {
    if (chat.jid?.endsWith('@g.us')) groupJids.add(chat.jid);
  }

  return [...groupJids];
}

async function announceGroupMessagingAccount(account, enabled) {
  if (!account.connected || !account.sock) {
    return { account: account.id, sent: 0, failed: 0 };
  }

  const groups = await getAllAccountGroups(account);
  let sent = 0;
  let failed = 0;

  for (const jid of groups) {
    if (!account.connected || !account.sock) break;

    try {
      await sendText(
        account,
        jid,
        announcementText(enabled),
        null,
        'system'
      );
      sent++;
    } catch (error) {
      failed++;
      log('WARN', 'Group notification failed', {
        account: account.id,
        group: maskJid(jid),
        error: error.message
      });
    }

    await sleep(config.announcementDelay);
  }

  return { account: account.id, totalGroups: groups.length, sent, failed };
}

async function announceAllGroups(enabled) {
  if (groupAnnouncementRunning) return;

  groupAnnouncementRunning = true;

  try {
    const results = [];

    for (const account of accounts.values()) {
      if (account.connected) {
        results.push(
          await announceGroupMessagingAccount(account, enabled)
        );
      }
    }

    log('SUCCESS', 'Group announcements processed', results);
  } catch (error) {
    log('ERROR', 'Group announcement process failed', error);
  } finally {
    groupAnnouncementRunning = false;
  }
}

// =====================================================
// PROCESS INCOMING MESSAGES
// =====================================================

async function processIncoming(account, msg) {
  if (!msg?.key) return;

  const jid = msg.key.remoteJid;
  if (!jid) return;

  if (
    jid === 'status@broadcast' ||
    jid.endsWith('@newsletter') ||
    jid.endsWith('@broadcast')
  ) return;

  const isGroup = jid.endsWith('@g.us');

  if (isViewOnceEnvelope(msg.message)) {
    await handleViewOnce(account, msg);
    const unwrapped = unwrapViewOnce(msg.message);

    if (unwrapped) {
      msg = { ...msg, message: unwrapped.inner };
    }
  }

  const userMessage = extractText(msg.message);

  await rememberChat(account.id, jid, msg.pushName || '');

  if (msg.key.fromMe) {
    if (isBotMessageEcho(account, msg)) return;
    if (account.botSendingJids.has(jid)) return;

    if (userMessage) {
      await saveChatMessage({
        accountId: account.id,
        chatId: jid,
        messageId: msg.key.id,
        senderJid: 'self',
        senderName: 'Account owner',
        text: userMessage,
        direction: 'outgoing',
        source: 'admin',
        createdAt: getMessageDate(msg)
      });
    }

    if (!isGroup) {
      const aliases = getPrivateAliases(msg);
      await markAdminActivity(
        account.id,
        aliases.length ? aliases : [jid]
      );
    }

    return;
  }

  if (!botPower) return;
  if (isGroup && !groupMessaging) return;
  if (!isGroup && account.manualTakeover) return;
  if (!userMessage) return;

  const senderJid = getMessageSender(msg, isGroup);

  await saveChatMessage({
    accountId: account.id,
    chatId: jid,
    messageId: msg.key.id,
    senderJid,
    senderName: msg.pushName || '',
    text: userMessage,
    direction: 'incoming',
    source: 'user',
    createdAt: getMessageDate(msg)
  });

  await updatePersonProfile(
    account.id,
    jid,
    senderJid,
    msg.pushName || '',
    userMessage
  );

  const aliases = isGroup ? [] : getPrivateAliases(msg);

  if (!isGroup && await isPrivateChatCoolingDown(
    account.id,
    aliases.length ? aliases : [jid]
  )) return;

  const reply = await generateReply(
    account.id,
    jid,
    userMessage,
    senderJid
  );

  if (!reply || !account.connected) return;
  if (!botPower || (isGroup && !groupMessaging)) return;
  if (!isGroup && account.manualTakeover) return;

  if (!isGroup && await isPrivateChatCoolingDown(
    account.id,
    aliases.length ? aliases : [jid]
  )) return;

  await sendText(account, jid, reply, msg, 'bot');

  log('SUCCESS', 'Context-aware reply sent', {
    account: account.id,
    chat: maskJid(jid)
  });
}

// =====================================================
// RECONNECTION
// =====================================================

function scheduleReconnect(account, delay = 5000) {
  if (shuttingDown || account.reconnectTimer) return;
  if (account.pairingInProgress) return;

  account.reconnectTimer = setTimeout(() => {
    account.reconnectTimer = null;
    connectAccount(account.id).catch(error => {
      log('ERROR', 'Scheduled reconnect failed', error);
    });
  }, delay);

  account.reconnectTimer.unref?.();
}

// =====================================================
// CONNECT ACCOUNT — FIXED PAIRING HANDSHAKE
// =====================================================

async function connectAccount(accountId, options = {}) {
  const account = accounts.get(accountId);

  if (!account || shuttingDown) return;

  const force = options.force === true;
  const freshAuth = options.freshAuth === true;
  const forPairing = options.forPairing === true;

  if (!force && (account.connected || account.connecting)) return;

  if (account.reconnectTimer) {
    clearTimeout(account.reconnectTimer);
    account.reconnectTimer = null;
  }

  clearPairingTimeout(account);

  const generation = ++account.generation;

  account.connecting = true;
  account.state = forPairing ? 'pairing' : 'connecting';
  account.qr = null;
  account.pairingCode = null;
  account.pairingInProgress = forPairing;
  account.pairingReady = false;
  account.pairingReadyResolvers = [];
  account.saveCreds = null;

  const oldSocket = account.sock;
  account.sock = null;
  account.connected = false;

  if (oldSocket) {
    try {
      oldSocket.end(undefined);
    } catch {}
  }

  try {
    if (freshAuth && authCollection) {
      await authCollection.deleteMany({ accountId });
      log('INFO', 'Cleared old auth for fresh pairing', { account: accountId });
    }

    const { state, saveCreds } = await mongoAuthState(accountId);
    account.saveCreds = saveCreds;

    if (generation !== account.generation || shuttingDown) return;

    const socketOptions = {
      auth: state,
      logger,
      printQRInTerminal: false,

      // Restored working browser config from your original code
      browser: ['Ubuntu', 'Chrome', '20.0.04'],

      markOnlineOnConnect: true,
      syncFullHistory: false,
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      keepAliveIntervalMs: 15000
    };

    const socket = makeWASocket(socketOptions);
    account.sock = socket;

    socket.ev.on('creds.update', async () => {
      if (generation !== account.generation) return;

      try {
        await saveCreds();
      } catch (error) {
        log('ERROR', 'Credential save failed', error);
      }
    });

    socket.ev.on('connection.update', async update => {
      if (generation !== account.generation) return;

      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        if (account.pairingInProgress) {
          // This event means CB:pair-device handshake is complete.
          // Now it is safe to request the pairing code.
          markPairingReady(account);
        } else {
          try {
            account.qr = await QRCode.toDataURL(qr, {
              width: 400,
              margin: 2
            });
            account.state = 'qr_ready';
          } catch (error) {
            log('ERROR', 'QR generation failed', error);
          }
        }
      }

      if (connection === 'open') {
        clearPairingTimeout(account);

        account.connected = true;
        account.connecting = false;
        account.state = 'open';
        account.pairingInProgress = false;
        account.pairingReady = true;
        account.qr = null;
        account.pairingCode = null;
        account.reconnectAttempts = 0;

        markPairingReady(account);

        log('SUCCESS', 'WhatsApp account connected', {
          account: account.id
        });
      }

      if (connection === 'close') {
        const wasPairing = account.pairingInProgress;

        account.connected = false;
        account.connecting = false;
        account.state = wasPairing ? 'pairing_failed' : 'disconnected';
        account.qr = null;
        account.sock = null;
        account.pairingInProgress = false;
        account.pairingReady = false;
        account.pairingCode = null;

        clearPairingTimeout(account);
        markPairingReady(account);

        const statusCode =
          lastDisconnect?.error?.output?.statusCode;

        log('WARN', 'WhatsApp connection closed', {
          account: account.id,
          statusCode,
          wasPairing
        });

        if (statusCode === DisconnectReason.loggedOut) {
          account.state = 'needs_pairing';
          await authCollection.deleteMany({ accountId });
          return;
        }

        if (wasPairing) {
          // Do not auto-reconnect with new keys while a pairing code may be in flight.
          return;
        }

        account.reconnectAttempts++;
        scheduleReconnect(
          account,
          Math.min(3000 * account.reconnectAttempts, 30000)
        );
      }
    });

    socket.ev.on('messages.upsert', async event => {
      for (const msg of event.messages || []) {
        try {
          await processIncoming(account, msg);
        } catch (error) {
          log('ERROR', 'Message processing failed', {
            account: account.id,
            error: error.message
          });
        }
      }
    });

    account.connecting = false;

    log('SUCCESS', 'Account socket created', account.id);
  } catch (error) {
    if (generation === account.generation) {
      account.connecting = false;
      account.sock = null;
      account.state = 'disconnected';
      account.pairingInProgress = false;
      account.pairingReady = false;
    }

    log('ERROR', 'Account startup failed', {
      account: accountId,
      error: error.message
    });

    if (!forPairing) scheduleReconnect(account, 10000);

    throw error;
  }
}

// =====================================================
// WAIT FOR PAIRING READY (WAITS FOR `qr` / PAIR-DEVICE)
// =====================================================

async function waitForPairingReady(account, timeout = 30000) {
  if (shuttingDown) throw new Error('Server is shutting down.');
  if (account.connected) throw new Error('Account is already connected.');
  if (account.pairingReady && account.sock) return account.sock;

  await new Promise((resolve, reject) => {
    let settled = false;
    let pollTimer = null;

    const finish = error => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (pollTimer) clearInterval(pollTimer);

      if (error) reject(error);
      else resolve();
    };

    const check = () => {
      if (settled) return;

      if (account.connected) {
        finish(new Error('Account is already connected.'));
        return;
      }

      if (account.pairingReady && account.sock) {
        finish();
        return;
      }

      if (
        !account.sock ||
        account.state === 'disconnected' ||
        account.state === 'pairing_failed'
      ) {
        finish(
          new Error('WhatsApp pairing session ended. Please request a new code.')
        );
      }
    };

    const timeoutTimer = setTimeout(() => {
      finish(
        new Error('WhatsApp pairing session failed. Please try again.')
      );
    }, timeout);

    account.pairingReadyResolvers.push(check);
    pollTimer = setInterval(check, 300);
    check();
  });

  // Give WhatsApp a short moment after pair-device before companion_hello
  await sleep(400);

  if (!account.sock || account.connected) {
    throw new Error('WhatsApp connection changed. Please try again.');
  }

  return account.sock;
}

// =====================================================
// DISCONNECT ACCOUNT
// =====================================================

async function disconnectAccount(accountId) {
  const account = accounts.get(accountId);

  if (!account) throw new Error('Account not found.');

  account.generation++;

  if (account.reconnectTimer) {
    clearTimeout(account.reconnectTimer);
    account.reconnectTimer = null;
  }

  clearPairingTimeout(account);

  account.connected = false;
  account.connecting = false;
  account.state = 'disconnected';
  account.pairingInProgress = false;
  account.pairingReady = false;

  const socket = account.sock;
  account.sock = null;

  if (socket) {
    try {
      socket.end(undefined);
    } catch {}
  }

  await authCollection.deleteMany({ accountId });
  await chatsCollection.deleteMany({ accountId });
  await activityCollection.deleteMany({ accountId });
  await accountsCollection.deleteOne({ _id: accountId });

  accounts.delete(accountId);

  return true;
}

// =====================================================
// PUBLIC STATUS
// =====================================================

function publicAccount(account) {
  return {
    id: account.id,
    label: account.label,
    connected: account.connected,
    connecting: account.connecting,
    state: account.state,
    qr: account.qr,
    pairingCode: account.pairingCode,
    manualTakeover: account.manualTakeover === true
  };
}

function getDashboardStatus() {
  return {
    botPower,
    groupMessaging,
    aiConnected,
    aiConfigured: !!aiClient,
    mongoConnected,
    conversationMemory: true,
    personalProfiles: true,
    viewOnceCapture: true,
    privateChatCooldownMinutes: 3,
    accounts: [...accounts.values()].map(publicAccount),
    uptimeSeconds: Math.floor(process.uptime()),
    startedAt: startedAt.toISOString()
  };
}

// =====================================================
// API: STATUS
// =====================================================

app.get('/api/status', adminAuth, (req, res) => {
  res.json(getDashboardStatus());
});

// =====================================================
// API: BOT POWER
// =====================================================

app.post('/api/bot-power', adminAuth, async (req, res) => {
  try {
    const enabled = req.body?.enabled;

    if (typeof enabled !== 'boolean') {
      return res.status(400).json({
        error: 'enabled must be true or false.'
      });
    }

    if (botPower === enabled) {
      return res.json({
        success: true,
        message: 'Bot power already has this setting.',
        status: getDashboardStatus()
      });
    }

    botPower = enabled;
    await saveSettings();

    announceAllAccounts(enabled).catch(error =>
      log('ERROR', 'Private announcement failed', error)
    );

    res.json({
      success: true,
      message: enabled ? 'Bot turned ON.' : 'Bot turned OFF.',
      status: getDashboardStatus()
    });
  } catch (error) {
    log('ERROR', 'Bot power update failed', error);
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// API: GROUP MESSAGING
// =====================================================

app.post('/api/group-messaging', adminAuth, async (req, res) => {
  try {
    const enabled = req.body?.enabled;

    if (typeof enabled !== 'boolean') {
      return res.status(400).json({
        error: 'enabled must be true or false.'
      });
    }

    if (groupMessaging === enabled) {
      return res.json({
        success: true,
        message: 'Group messaging already has this setting.',
        status: getDashboardStatus()
      });
    }

    groupMessaging = enabled;
    await saveSettings();

    announceAllGroups(enabled).catch(error =>
      log('ERROR', 'Group announcement failed', error)
    );

    res.json({
      success: true,
      message: enabled
        ? 'Group messaging is ON.'
        : 'Group messaging is OFF.',
      status: getDashboardStatus()
    });
  } catch (error) {
    log('ERROR', 'Group messaging update failed', error);
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// API: MANUAL TAKEOVER
// =====================================================

app.post(
  '/api/accounts/:id/takeover',
  adminAuth,
  async (req, res) => {
    try {
      const id = String(req.params.id || '');

      if (!validAccountId(id)) {
        return res.status(400).json({ error: 'Invalid account ID.' });
      }

      const account = accounts.get(id);

      if (!account) {
        return res.status(404).json({ error: 'Account not found.' });
      }

      if (!account.connected) {
        return res.status(503).json({
          error: 'Selected WhatsApp account is not connected.'
        });
      }

      const enabled = req.body?.enabled;

      if (typeof enabled !== 'boolean') {
        return res.status(400).json({
          error: 'enabled must be true or false.'
        });
      }

      account.manualTakeover = enabled;
      await saveAccountRecord(account);

      res.json({
        success: true,
        message: enabled
          ? `Manual takeover ON for ${account.label}.`
          : `Manual takeover OFF for ${account.label}.`,
        account: publicAccount(account),
        status: getDashboardStatus()
      });
    } catch (error) {
      log('ERROR', 'Manual takeover update failed', error);
      res.status(500).json({ error: error.message });
    }
  }
);

// =====================================================
// API: CREATE ACCOUNT
// =====================================================

app.post('/api/accounts', adminAuth, async (req, res) => {
  try {
    const label = String(req.body?.label || '')
      .trim()
      .slice(0, 40);

    const id = `account_${crypto.randomUUID()
      .replace(/-/g, '')
      .slice(0, 16)}`;

    const account = createAccountRecord(
      id,
      label || `WhatsApp ${accounts.size + 1}`,
      false
    );

    await saveAccountRecord(account);

    connectAccount(id).catch(error =>
      log('ERROR', 'New account connection failed', error)
    );

    res.json({
      success: true,
      account: publicAccount(account),
      message: 'New account created. Waiting for pairing.'
    });
  } catch (error) {
    log('ERROR', 'Account creation failed', error);
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// API: RECONNECT ACCOUNT — PRESERVE AUTH
// =====================================================

app.post(
  '/api/accounts/:id/connect',
  adminAuth,
  async (req, res) => {
    try {
      const id = String(req.params.id || '');
      const account = accounts.get(id);

      if (!account) {
        return res.status(404).json({ error: 'Account not found.' });
      }

      if (account.connected) {
        return res.json({
          success: true,
          message: 'Account is already connected.',
          account: publicAccount(account)
        });
      }

      if (account.connecting || account.pairingInProgress) {
        return res.json({
          success: true,
          message: 'Connection is already starting.',
          account: publicAccount(account)
        });
      }

      if (account.reconnectTimer) {
        clearTimeout(account.reconnectTimer);
        account.reconnectTimer = null;
      }

      await connectAccount(id, {
        force: true,
        freshAuth: false
      });

      res.json({
        success: true,
        message: 'WhatsApp reconnection started.',
        account: publicAccount(account)
      });
    } catch (error) {
      log('ERROR', 'Account reconnect failed', error);
      res.status(500).json({ error: error.message });
    }
  }
);

// =====================================================
// API: PAIR ACCOUNT — FIXED HANDSHAKE + PHONE NORMALIZATION
// =====================================================

app.post(
  '/api/accounts/:id/pair',
  adminAuth,
  async (req, res) => {
    const id = String(req.params.id || '');
    const account = accounts.get(id);

    if (!account) {
      return res.status(404).json({ error: 'Account not found.' });
    }

    if (account.connected) {
      return res.status(409).json({
        error: 'Account is already connected.'
      });
    }

    if (account.pairingInProgress) {
      // Clear any stuck pairing attempt instead of blocking forever
      clearPairingTimeout(account);
      account.pairingInProgress = false;
      account.pairingReady = false;
    }

    const phone = normalizePhoneNumber(req.body?.phone);

    if (!/^\d{10,15}$/.test(phone)) {
      return res.status(400).json({
        error:
          'Enter a valid phone number with country code, digits only (e.g., 2547XXXXXXXX).'
      });
    }

    account.pairingInProgress = true;
    account.pairingReady = false;
    account.pairingReadyResolvers = [];
    account.pairingCode = null;
    account.qr = null;
    account.state = 'pairing';

    try {
      log('INFO', 'Starting fresh pairing', {
        account: id,
        phone: maskJid(`${phone}@s.whatsapp.net`)
      });

      if (account.reconnectTimer) {
        clearTimeout(account.reconnectTimer);
        account.reconnectTimer = null;
      }

      clearPairingTimeout(account);

      // Close existing socket & invalidate old generation
      account.generation++;

      const oldSocket = account.sock;
      account.sock = null;
      account.connected = false;
      account.connecting = false;

      if (oldSocket) {
        try {
          oldSocket.end(undefined);
        } catch {}
      }

      // Start fresh auth + socket for pairing
      await connectAccount(id, {
        force: true,
        freshAuth: true,
        forPairing: true
      });

      // IMPORTANT: wait for WhatsApp `qr` / pair-device handshake event
      const socket = await waitForPairingReady(account, 30000);

      if (!socket || socket !== account.sock || account.connected) {
        throw new Error(
          'WhatsApp connection changed before pairing code generation.'
        );
      }

      if (typeof socket.requestPairingCode !== 'function') {
        throw new Error(
          'Pairing codes are unavailable in the installed Baileys version.'
        );
      }

      const code = await socket.requestPairingCode(phone);

      if (!code) {
        throw new Error('WhatsApp returned an empty pairing code.');
      }

      account.pairingCode = code;
      account.state = 'pairing';

      // Persist latest creds right after code generation
      if (account.saveCreds) {
        try {
          await account.saveCreds();
        } catch (saveError) {
          log('WARN', 'Could not save creds after pairing code', saveError);
        }
      }

      // Safety timeout to avoid forever "pairingInProgress"
      clearPairingTimeout(account);
      account.pairingTimeout = setTimeout(() => {
        if (account.pairingInProgress && !account.connected) {
          account.pairingInProgress = false;
          account.pairingCode = null;
          account.state = 'pairing_failed';
          log('WARN', 'Pairing code expired before linking', {
            account: id
          });
        }
      }, 120000);
      account.pairingTimeout.unref?.();

      log('SUCCESS', 'Pairing code generated', { account: id });

      return res.json({
        success: true,
        code,
        message:
          'Enter this code quickly in WhatsApp > Linked Devices > Link with phone number.'
      });
    } catch (error) {
      log('ERROR', 'Pairing failed', {
        account: id,
        error: error.message
      });

      clearPairingTimeout(account);
      account.pairingInProgress = false;
      account.pairingReady = false;
      account.pairingCode = null;

      if (!account.connected) {
        account.state = 'pairing_failed';
      }

      return res.status(500).json({
        success: false,
        error:
          error.message ||
          'Could not generate WhatsApp pairing code.'
      });
    }
  }
);

// =====================================================
// API: DELETE ACCOUNT
// =====================================================

app.delete(
  '/api/accounts/:id',
  adminAuth,
  async (req, res) => {
    try {
      const id = String(req.params.id || '');

      if (!validAccountId(id)) {
        return res.status(400).json({ error: 'Invalid account ID.' });
      }

      await disconnectAccount(id);

      res.json({
        success: true,
        message: 'WhatsApp account disconnected and removed.'
      });
    } catch (error) {
      log('ERROR', 'Account deletion failed', error);
      res.status(500).json({ error: error.message });
    }
  }
);

// =====================================================
// API: SEND MANUAL PRIVATE MESSAGE
// =====================================================

app.post('/api/send', adminAuth, async (req, res) => {
  try {
    const { accountId, to, message } = req.body || {};
    const account = accounts.get(accountId);

    if (!account || !account.connected) {
      return res.status(503).json({
        error: 'Selected WhatsApp account is not connected.'
      });
    }

    const phone = normalizePhoneNumber(to);

    if (!/^\d{10,15}$/.test(phone) || !message) {
      return res.status(400).json({
        error: 'Valid international phone number and message are required.'
      });
    }

    const jid = `${phone}@s.whatsapp.net`;

    await sendText(account, jid, String(message), null, 'admin');
    await markAdminActivity(account.id, [jid]);

    res.json({
      success: true,
      message: 'Message sent. Three-minute timer started.'
    });
  } catch (error) {
    log('ERROR', 'Manual message failed', error);
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// API: CONVERSATION MEMORY
// =====================================================

app.get(
  '/api/memory/:accountId/:chatId',
  adminAuth,
  async (req, res) => {
    try {
      const limit = Math.min(
        100,
        Math.max(1, Number(req.query.limit || 30))
      );

      const messages = await messagesCollection
        .find({
          accountId: req.params.accountId,
          chatId: req.params.chatId
        })
        .sort({ createdAt: -1 })
        .limit(limit)
        .toArray();

      res.json({
        success: true,
        totalReturned: messages.length,
        messages: messages.reverse()
      });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  }
);

// =====================================================
// API: COMMUNICATION PROFILE
// =====================================================

app.get(
  '/api/profile/:accountId/:chatId/:senderJid',
  adminAuth,
  async (req, res) => {
    try {
      const profile = await getPersonProfile(
        req.params.accountId,
        req.params.chatId,
        req.params.senderJid
      );

      if (!profile) {
        return res.status(404).json({
          error: 'No communication profile found.'
        });
      }

      res.json({ success: true, profile });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  }
);

// =====================================================
// API: LIST VIEW-ONCE MEDIA
// =====================================================

app.get('/api/view-once', adminAuth, async (req, res) => {
  try {
    const { accountId, chatId, mediaType, senderJid } = req.query;

    const limit = Math.min(
      200,
      Math.max(1, Number(req.query.limit || 50))
    );

    const filter = {};

    if (accountId) filter.accountId = String(accountId);
    if (chatId) filter.chatId = String(chatId);
    if (mediaType) filter.mediaType = String(mediaType);
    if (senderJid) filter.senderJid = String(senderJid);

    const items = await viewOnceCollection
      .find(filter, { projection: { data: 0 } })
      .sort({ savedAt: -1 })
      .limit(limit)
      .toArray();

    res.json({
      success: true,
      count: items.length,
      items
    });
  } catch (error) {
    log('ERROR', 'View-once list failed', error);
    res.status(500).json({ error: error.message });
  }
});

// =====================================================
// API: VIEW OR DOWNLOAD VIEW-ONCE MEDIA
// =====================================================

async function sendViewOnceFile(req, res, attachment) {
  try {
    const document = await viewOnceCollection.findOne({
      _id: String(req.params.id || '')
    });

    if (!document) {
      return res.status(404).json({
        error: 'View-once media not found.'
      });
    }

    const buffer = Buffer.isBuffer(document.data)
      ? document.data
      : document.data?.buffer;

    if (!buffer) {
      return res.status(500).json({
        error: 'Stored media is corrupted.'
      });
    }

    const filename =
      `viewonce_${document.messageId}.${document.extension}`;

    res.setHeader(
      'Content-Type',
      document.mimetype || 'application/octet-stream'
    );

    res.setHeader(
      'Content-Disposition',
      `${attachment ? 'attachment' : 'inline'}; filename="${filename}"`
    );

    res.setHeader('Content-Length', buffer.length);
    res.setHeader('Cache-Control', 'private, max-age=3600');

    res.end(buffer);
  } catch (error) {
    log('ERROR', 'View-once file request failed', error);
    res.status(500).json({ error: error.message });
  }
}

app.get(
  '/api/view-once/:id',
  adminAuth,
  (req, res) => sendViewOnceFile(req, res, false)
);

app.get(
  '/api/view-once/:id/download',
  adminAuth,
  (req, res) => sendViewOnceFile(req, res, true)
);

// =====================================================
// API: DELETE VIEW-ONCE MEDIA
// =====================================================

app.delete(
  '/api/view-once/:id',
  adminAuth,
  async (req, res) => {
    try {
      const result = await viewOnceCollection.deleteOne({
        _id: String(req.params.id || '')
      });

      if (!result.deletedCount) {
        return res.status(404).json({
          error: 'View-once media not found.'
        });
      }

      res.json({
        success: true,
        message: 'View-once media deleted.'
      });
    } catch (error) {
      log('ERROR', 'View-once deletion failed', error);
      res.status(500).json({ error: error.message });
    }
  }
);

// =====================================================
// HEALTH
// =====================================================

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    mongoConnected,
    aiConnected,
    botPower,
    groupMessaging,
    conversationMemory: true,
    personalCommunicationProfiles: true,
    viewOnceCapture: true,
    privateChatCooldownMinutes: 3,
    accounts: accounts.size,
    connectedAccounts: [...accounts.values()]
      .filter(account => account.connected).length,
    uptimeSeconds: Math.floor(process.uptime())
  });
});

// =====================================================
// MAIN PAGE
// =====================================================

app.get(['/', '/index.html'], (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.use((req, res) => {
  res.status(404).json({ error: 'Route not found.' });
});

app.use((error, req, res, next) => {
  log('ERROR', 'HTTP error', error);

  if (res.headersSent) return next(error);

  res.status(500).json({
    error: 'Internal server error.'
  });
});

// =====================================================
// START HTTP SERVER
// =====================================================

const server = app.listen(config.port, '0.0.0.0', () => {
  log('SUCCESS', 'HTTP server listening', config.port);
});

// =====================================================
// STARTUP — PRESERVE SAVED AUTH
// =====================================================

async function startBot() {
  try {
    if (!config.mongoUri) {
      throw new Error('MONGODB_URI is missing.');
    }

    log('INFO', 'Connecting to MongoDB');

    await mongoClient.connect();

    const db = mongoClient.db(config.database);

    authCollection = db.collection('whatsapp_auth');
    settingsCollection = db.collection('bot_settings');
    chatsCollection = db.collection('known_chats');
    accountsCollection = db.collection('whatsapp_accounts');
    activityCollection = db.collection('private_chat_activity');
    messagesCollection = db.collection('conversation_messages');
    profilesCollection = db.collection('person_communication_profiles');
    viewOnceCollection = db.collection('view_once_media');

    await Promise.all([
      authCollection.createIndex({ accountId: 1 }),
      chatsCollection.createIndex({ accountId: 1 }),
      activityCollection.createIndex({ accountId: 1, jid: 1 }),

      messagesCollection.createIndex({
        accountId: 1,
        chatId: 1,
        createdAt: -1
      }),

      messagesCollection.createIndex({
        accountId: 1,
        senderJid: 1,
        createdAt: -1
      }),

      profilesCollection.createIndex({
        accountId: 1,
        chatId: 1,
        senderJid: 1
      }),

      viewOnceCollection.createIndex({
        accountId: 1,
        savedAt: -1
      }),

      viewOnceCollection.createIndex({
        accountId: 1,
        chatId: 1,
        savedAt: -1
      }),

      viewOnceCollection.createIndex({ savedAt: -1 }),
      viewOnceCollection.createIndex({ sha256: 1 })
    ]);

    mongoConnected = true;

    await loadSettings();
    await loadAccounts();

    log('SUCCESS', 'MongoDB connected');
    log('SUCCESS', 'Conversation memory initialized');
    log('SUCCESS', 'Communication profiles initialized');
    log('SUCCESS', 'View-once media store initialized');

    if (aiClient) {
      try {
        const test = await aiClient.chat.completions.create({
          model: config.geminiModel,
          messages: [
            { role: 'system', content: config.personality },
            { role: 'user', content: 'Hello' }
          ],
          max_tokens: 30,
          temperature: 0
        });

        aiConnected = !!test.choices?.[0]?.message?.content;

        log(
          aiConnected ? 'SUCCESS' : 'WARN',
          'Gemini connection test',
          aiConnected ? 'Gemini is working' : 'Empty response'
        );
      } catch (error) {
        aiConnected = false;
        log('ERROR', 'Gemini test failed', error);
      }
    } else {
      log('WARN', 'GEMINI_API_KEY is missing');
    }

    for (const account of accounts.values()) {
      connectAccount(account.id).catch(error => {
        log('ERROR', 'Account restoration failed', {
          account: account.id,
          error: error.message
        });
      });
    }

    log('SUCCESS', 'Startup completed');
  } catch (error) {
    mongoConnected = false;
    log('ERROR', 'Startup failed', error);
  }
}

startBot();

// =====================================================
// GRACEFUL SHUTDOWN
// =====================================================

async function shutdown(signal) {
  if (shuttingDown) return;

  shuttingDown = true;
  log('WARN', 'Shutdown started', signal);

  for (const account of accounts.values()) {
    account.generation++;

    if (account.reconnectTimer) {
      clearTimeout(account.reconnectTimer);
      account.reconnectTimer = null;
    }

    clearPairingTimeout(account);

    if (account.sock) {
      try {
        account.sock.end(undefined);
      } catch {}
    }
  }

  try {
    if (mongoConnected) {
      await mongoClient.close();
    }

    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 8000).unref();
  } catch (error) {
    log('ERROR', 'Shutdown failed', error);
    process.exit(1);
  }
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('unhandledRejection', error => {
  log('ERROR', 'Unhandled rejection', error);
});

process.on('uncaughtException', error => {
  log('ERROR', 'Uncaught exception', error);
  process.exit(1);
});
