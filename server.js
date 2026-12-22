require('dotenv').config();
const express=require('express');const path=require('path');const OpenAI=require('openai');const pino=require('pino');const QRCode=require('qrcode');const {MongoClient}=require('mongodb');const crypto=require('crypto');
const {default:makeWASocket,DisconnectReason,initAuthCreds,BufferJSON,downloadMediaMessage,fetchLatestBaileysVersion,Browsers,makeCacheableSignalKeyStore}=require('@whiskeysockets/baileys');
const config={port:Number(process.env.PORT||3000),mongoUri:process.env.MONGODB_URI,database:process.env.MONGODB_DB_NAME||'whatsapp_bot',geminiKey:process.env.GEMINI_API_KEY,geminiModel:process.env.GEMINI_MODEL||'gemini-2.5-flash',geminiBaseURL:'https://generativelanguage.googleapis.com/v1beta/openai/',adminToken:process.env.ADMIN_CONTROL_TOKEN||'',maxContextMessages:Math.max(10,Number(process.env.MAX_CONTEXT_MESSAGES||40)),maxTokens:Math.min(500,Math.max(100,Number(process.env.OPENAI_MAX_TOKENS||250))),temperature:Number(process.env.OPENAI_TEMPERATURE||0.7),announcementDelay:500,privateChatCooldown:3*60*1000,viewOnceMaxBytes:Number(process.env.VIEW_ONCE_MAX_BYTES||25*1024*1024),viewOnceDownloadRetries:Number(process.env.VIEW_ONCE_DOWNLOAD_RETRIES||2),
personality:`You are Manny, a natural, intelligent and multilingual WhatsApp conversational assistant.
IDENTITY: Your name is Manny. Never introduce yourself unless asked. If asked in English say "I'm Manny 😊". If asked in Kiswahili say "Mimi ni Manny 😊". Do not repeatedly announce you are an AI.
LANGUAGE: Reply in language of latest incoming message only. English=English, Kiswahili=Kiswahili, Sheng=natural Sheng. Do not let earlier messages determine language. Respect explicit language requests.
MEMORY: Use history. Distinguish account owner from you. Never invent previous conversations or promises. Keep each person's preferences separate.
PERSONALITY: Match person's style and energy. Avoid customer-care robot tone. Do not automatically say "How can I help you?" Avoid unnecessary questions/repeated greetings. Normally one sentence, two when necessary. Friendly, relevant, accurate. Do not force slang or overuse emojis.
GROUPS: Understand group context, distinguish participants, match speaker's language.`};
const app=express();app.use(express.json({limit:'1mb'}));
const mongoClient=new MongoClient(config.mongoUri||'',{serverSelectionTimeoutMS:10000,connectTimeoutMS:10000,maxPoolSize:30});
const logger=pino({level:process.env.BAILEYS_LOG_LEVEL||'silent'});
const aiClient=config.geminiKey?new OpenAI({apiKey:config.geminiKey,baseURL:config.geminiBaseURL,timeout:30000,maxRetries:1}):null;
let authCollection,settingsCollection,chatsCollection,accountsCollection,activityCollection,messagesCollection,profilesCollection,viewOnceCollection;
let mongoConnected=false,aiConnected=false,shuttingDown=false,botPower=true,groupMessaging=false,accountAnnouncementRunning=false,groupAnnouncementRunning=false;
const accounts=new Map(),startedAt=new Date();
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function safe(v){if(v instanceof Error)return{name:v.name,message:v.message,status:v.status,code:v.code};try{return JSON.stringify(v)}catch{return String(v)}}
function log(level,msg,details){console[level==='ERROR'?'error':level==='WARN'?'warn':'log'](`[${new Date().toISOString()}] [${level}]`,msg,details===undefined?'':safe(details))}
function maskJid(j){if(!j)return'unknown';const n=String(j).split('@')[0];return n.length>4?`${n.slice(0,3)}******${n.slice(-2)}`:'****'}
const validAccountId=id=>/^[a-zA-Z0-9_-]{1,40}$/.test(String(id||''));
function normalizePhoneNumber(input){let p=String(input||'').replace(/\D/g,'');if(/^0\d{9}$/.test(p))p='254'+p.slice(1);return p}
function adminAuth(req,res,next){if(!config.adminToken)return next();const s=req.headers['x-admin-token']||req.query.token||'';const a=Buffer.from(String(s)),b=Buffer.from(String(config.adminToken));if(a.length!==b.length||!crypto.timingSafeEqual(a,b))return res.status(401).json({error:'Invalid admin token.'});next()}
async function loadSettings(){const s=await settingsCollection.findOne({_id:'global'});if(s){botPower=s.botPower!==false;groupMessaging=s.groupMessaging===true}log('INFO','Settings loaded',{botPower,groupMessaging})}
async function saveSettings(){await settingsCollection.updateOne({_id:'global'},{$set:{botPower,groupMessaging,updatedAt:new Date()}},{upsert:true})}
const serialize=d=>JSON.stringify(d,BufferJSON.replacer),deserialize=d=>d?JSON.parse(d,BufferJSON.reviver):null;
async function saveAuth(accountId,id,data){await authCollection.updateOne({_id:`${accountId}:${id}`},{$set:{accountId,value:serialize(data),updatedAt:new Date()}},{upsert:true})}
async function readAuth(accountId,id){const r=await authCollection.findOne({_id:`${accountId}:${id}`});return r?deserialize(r.value):null}
async function mongoAuthState(accountId){const stored=await readAuth(accountId,'creds');const creds=stored||initAuthCreds();if(!stored)await saveAuth(accountId,'creds',creds);
const keys={async get(type,ids){const r={};await Promise.all(ids.map(async id=>{r[id]=await readAuth(accountId,`${type}-${id}`)}));return r},
async set(data){const ops=[];for(const cat in data)for(const id in data[cat]){const v=data[cat][id],doc=`${cat}-${id}`;ops.push(v==null?authCollection.deleteOne({_id:`${accountId}:${doc}`}):saveAuth(accountId,doc,v))}await Promise.all(ops)}};
return{state:{creds,keys},saveCreds:()=>saveAuth(accountId,'creds',creds)}}
function createAccountRecord(id,label,manualTakeover=false){if(accounts.has(id))return accounts.get(id);const a={id,label:label||id,sock:null,connected:false,connecting:false,state:'starting',qr:null,pairingCode:null,pairingInProgress:false,pairingPromise:null,pairingCodeAt:0,pairingTimer:null,pairingReadyResolve:null,credsRegistered:false,manualTakeover:manualTakeover===true,reconnectTimer:null,reconnectAttempts:0,generation:0,botSentIds:new Map(),botSendingJids:new Map()};accounts.set(id,a);return a}
function clearPairingTimer(a){if(a.pairingTimer){clearTimeout(a.pairingTimer);a.pairingTimer=null}}
async function saveAccountRecord(a){await accountsCollection.updateOne({_id:a.id},{$set:{label:a.label,manualTakeover:a.manualTakeover===true,updatedAt:new Date()},$setOnInsert:{createdAt:new Date()}},{upsert:true})}
async function loadAccounts(){let all=await accountsCollection.find({}).toArray();if(!all.some(i=>i._id==='main')){await accountsCollection.updateOne({_id:'main'},{$set:{label:'Main WhatsApp',manualTakeover:false},$setOnInsert:{createdAt:new Date()}},{upsert:true});all=await accountsCollection.find({}).toArray()}for(const i of all)createAccountRecord(i._id,i.label,i.manualTakeover===true);log('SUCCESS','Accounts restored',{count:all.length})}
async function rememberChat(accountId,jid,name=''){if(!jid||jid==='status@broadcast')return;await chatsCollection.updateOne({_id:`${accountId}:${jid}`},{$set:{accountId,jid,name:name||jid,updatedAt:new Date()},$setOnInsert:{createdAt:new Date()}},{upsert:true})}
const getKnownChats=id=>chatsCollection.find({accountId:id}).toArray();
const getMessageDate=m=>Number(m?.messageTimestamp)>0?new Date(Number(m.messageTimestamp)*1000):new Date();
const getMessageSender=(m,g)=>g?(m?.key?.participant||m?.key?.participantAlt||m?.participant||''):(m?.key?.remoteJid||'');
async function saveChatMessage(o){if(!o.text||!messagesCollection)return;const id=o.messageId?`${o.accountId}:${o.chatId}:${o.messageId}`:`${o.accountId}:${o.chatId}:${crypto.randomUUID()}`;await messagesCollection.updateOne({_id:id},{$setOnInsert:{_id:id,accountId:o.accountId,chatId:o.chatId,senderJid:o.senderJid||'',senderName:o.senderName||'',text:String(o.text),direction:o.direction,source:o.source,createdAt:o.createdAt||new Date()}},{upsert:true})}
function analyseStyle(samples){const t=(samples||[]).filter(Boolean);if(!t.length)return'Communication style not established yet.';const avg=Math.round(t.reduce((s,x)=>s+x.length,0)/t.length),comb=t.join(' '),em=(comb.match(/\p{Extended_Pictographic}/gu)||[]).length,low=comb.toLowerCase(),slang=['bro','boss','msee','maze','niaje','sasa','poa','fiti','wueh','wah','fr','lol','lmao','aje','comrade'].filter(w=>low.includes(w)),tr=[];tr.push(avg<35?'Usually sends short messages':avg>100?'Usually sends detailed messages':'Uses medium-length messages');if(em>=3)tr.push('Frequently uses emojis');if(slang.length)tr.push(`Uses casual expressions such as ${slang.join(', ')}`);return tr.join('. ')+'.'}
async function updatePersonProfile(accountId,chatId,senderJid,senderName,text){if(!senderJid||!text)return;const id=`${accountId}:${chatId}:${senderJid}`,ex=await profilesCollection.findOne({_id:id}),samples=[...(ex?.recentMessages||[]),String(text).slice(0,300)].slice(-15);await profilesCollection.updateOne({_id:id},{$set:{accountId,chatId,senderJid,senderName:senderName||ex?.senderName||'',recentMessages:samples,communicationStyle:analyseStyle(samples),lastMessageAt:new Date(),updatedAt:new Date()},$inc:{totalMessages:1},$setOnInsert:{createdAt:new Date()}},{upsert:true})}
const getPersonProfile=(a,c,s)=>s?profilesCollection.findOne({_id:`${a}:${c}:${s}`}):null;
async function getHistory(a,c){const m=await messagesCollection.find({accountId:a,chatId:c}).sort({createdAt:-1}).limit(config.maxContextMessages).toArray();return m.reverse()}
function getPrivateAliases(msg){const k=msg?.key||{};return[...new Set([k.remoteJid,k.remoteJidAlt,k.participant,k.participantAlt].filter(Boolean).map(String).filter(v=>v.endsWith('@s.whatsapp.net')||v.endsWith('@lid')))]}
async function markAdminActivity(accountId,aliases){const v=[...new Set((Array.isArray(aliases)?aliases:[aliases]).filter(Boolean).map(String).filter(j=>j.endsWith('@s.whatsapp.net')||j.endsWith('@lid')))];if(!v.length)return;const now=new Date();await activityCollection.bulkWrite(v.map(jid=>({updateOne:{filter:{_id:`${accountId}:${jid}`},update:{$set:{accountId,jid,lastAdminMessageAt:now,updatedAt:now},$setOnInsert:{createdAt:now}},upsert:true}})),{ordered:false})}
async function isCooling(accountId,aliases){const v=[...new Set((Array.isArray(aliases)?aliases:[aliases]).filter(Boolean).map(String))];if(!v.length)return false;const docs=await activityCollection.find({accountId,jid:{$in:v}}).toArray();if(!docs.length)return false;return Date.now()-Math.max(...docs.map(d=>new Date(d.lastAdminMessageAt||0).getTime()))<config.privateChatCooldown}
async function generateReply(accountId,chatId,userMessage,senderJid){if(!aiClient)return null;try{const history=await getHistory(accountId,chatId),profile=await getPersonProfile(accountId,chatId,senderJid);
const prev=history.filter(i=>i.direction==='incoming'&&i.senderJid===senderJid).slice(-6).map(i=>i.text);
const ctx=history.filter(i=>i.source!=='system').map(i=>i.direction==='incoming'?{role:'user',content:i.senderJid===senderJid?i.text:`[Another participant, ${i.senderName||'group member'}]: ${i.text}`}:{role:'assistant',content:i.source==='admin'?`[The WhatsApp account owner personally sent this]: ${i.text}`:i.text});
const dyn=`LATEST MESSAGE:\n${userMessage}\n\nPROFILE:\n${profile?.communicationStyle||'Not established'}\n\nRECENT FROM THIS PERSON:\n${prev.join('\n')||'None'}\n\nLatest message determines reply language. Do not invent memories. Distinguish owner from Manny. Reply naturally.`;
const r=await aiClient.chat.completions.create({model:config.geminiModel,messages:[{role:'system',content:config.personality},{role:'system',content:dyn},...ctx],max_tokens:config.maxTokens,temperature:config.temperature});
let reply=r.choices?.[0]?.message?.content;if(Array.isArray(reply))reply=reply.map(p=>p.text||'').join('');reply=String(reply||'').trim();if(!reply)throw new Error('Gemini empty response');if(reply.length>1500)reply=reply.slice(0,1497)+'...';aiConnected=true;return reply}catch(e){aiConnected=false;log('ERROR','Gemini reply failed',e);return null}}
function extractText(m){if(!m)return'';return(m.conversation||m.extendedTextMessage?.text||m.imageMessage?.caption||m.videoMessage?.caption||m.documentMessage?.caption||m.buttonsResponseMessage?.selectedDisplayText||m.listResponseMessage?.title||m.templateButtonReplyMessage?.selectedDisplayText||'').trim()}
function unwrapViewOnce(m){if(!m||typeof m!=='object')return null;for(const k of['viewOnceMessage','viewOnceMessageV2','viewOnceMessageV2Extension'])if(m[k]?.message)return{wrapper:k,inner:m[k].message};return null}
const voType=m=>!m?null:m.imageMessage?'image':m.videoMessage?'video':m.audioMessage?'audio':m.documentMessage?'document':null;
function guessExt(mime,fn){if(fn){const x=/\.([a-zA-Z0-9]+)$/.exec(fn);if(x)return x[1].toLowerCase()}return{'image/jpeg':'jpg','image/png':'png','image/webp':'webp','video/mp4':'mp4','audio/ogg':'ogg','audio/mp4':'m4a','audio/mpeg':'mp3','application/pdf':'pdf'}[mime]||'bin'}
async function handleViewOnce(account,msg){
const u=unwrapViewOnce(msg.message);if(!u)return false;
const wrapper=u.wrapper,inner=u.inner,type=voType(inner);if(!type)return true;
try{
const media=inner[type+'Message'],mime=media?.mimetype||'application/octet-stream',fn=media?.fileName||null;
let buf,err;
for(let a=0;a<=config.viewOnceDownloadRetries;a++){
try{buf=await downloadMediaMessage({...msg,message:inner},'buffer',{},{logger,reuploadRequest:account.sock?.updateMediaMessage?m=>account.sock.updateMediaMessage(m):undefined});
if(!buf?.length)throw new Error('Empty buffer');
if(buf.length>config.viewOnceMaxBytes)throw new Error('Media too large');
break}catch(e){err=e;await sleep(1000*(a+1))}}
if(!buf)throw err;
const jid=msg.key.remoteJid,isGroup=jid.endsWith('@g.us');
const doc={accountId:account.id,accountLabel:account.label,chatId:jid,isGroup:isGroup,
senderJid:getMessageSender(msg,isGroup)||'',senderName:msg.pushName||'',
messageId:msg.key.id,wrapper:wrapper,mediaType:type,mimetype:mime,
extension:guessExt(mime,fn),filename:fn,
caption:inner.imageMessage?.caption||inner.videoMessage?.caption||'',
size:buf.length,sha256:crypto.createHash('sha256').update(buf).digest('hex'),
data:buf,[STRIPPED] Date()};
await viewOnceCollection.updateOne({_id:`${account.id}:${jid}:${msg.key.id}`},{$set:doc},{upsert:true});
log('SUCCESS','View-once saved',{account:account.id,type:type,bytes:buf.length});
}catch(e){log('ERROR','View-once failed',{account:account.id,error:e.message})}
return true}
function rememberBot(a,jid,id){if(!id)return;a.botSentIds.set(String(id),{jid,expiresAt:Date.now()+120000});for(const[k,v]of a.botSentIds)if(v.expiresAt<Date.now())a.botSentIds.delete(k)}
function isBotEcho(a,msg){const s=a.botSentIds.get(String(msg?.key?.id||''));return!!s&&s.expiresAt>Date.now()}
const formatBot=m=>/^⚠️\.bot\*/i.test(String(m).trim())?String(m).trim():`⚠️.bot*\n${String(m).trim()}`;
async function sendText(account,jid,text,quoted,source='bot'){if(!account.sock||!account.connected)throw new Error(`Account ${account.id} disconnected`);const out=String(jid).endsWith('@g.us')?formatBot(text):String(text).trim();account.botSendingJids.set(jid,(account.botSendingJids.get(jid)||0)+1);try{const r=await account.sock.sendMessage(jid,{text:out},quoted?{quoted}:{});if(r?.key?.id){rememberBot(account,jid,r.key.id);await saveChatMessage({accountId:account.id,chatId:jid,messageId:r.key.id,senderJid:'self',senderName:source==='admin'?'Account owner':'Manny',text:String(text).trim(),direction:'outgoing',source,createdAt:new Date()})}return r}finally{const n=(account.botSendingJids.get(jid)||1)-1;n<=0?account.botSendingJids.delete(jid):account.botSendingJids.set(jid,n)}}
const announceText=e=>e?'⚠️.bot*\nEnabled':'⚠️.bot*\nOff';
async function announceAllAccounts(enabled){if(accountAnnouncementRunning)return;accountAnnouncementRunning=true;try{for(const a of accounts.values()){if(!a.connected)continue;for(const c of await getKnownChats(a.id)){if(!a.connected)break;if(!c.jid||c.jid.endsWith('@g.us'))continue;try{await sendText(a,c.jid,announceText(enabled),null,'system');await sleep(350)}catch(e){log('WARN','Announce failed',e.message)}}}}finally{accountAnnouncementRunning=false}}
async function announceAllGroups(enabled){if(groupAnnouncementRunning)return;groupAnnouncementRunning=true;try{for(const a of accounts.values()){if(!a.connected||!a.sock)continue;const set=new Set();try{Object.keys(await a.sock.groupFetchAllParticipating()||{}).forEach(j=>j.endsWith('@g.us')&&set.add(j))}catch{}for(const c of await getKnownChats(a.id))if(c.jid?.endsWith('@g.us'))set.add(c.jid);for(const jid of set){if(!a.connected)break;try{await sendText(a,jid,announceText(enabled),null,'system')}catch(e){log('WARN','Group announce failed',e.message)}await sleep(config.announcementDelay)}}}finally{groupAnnouncementRunning=false}}
async function processIncoming(account,msg){if(!msg?.key?.remoteJid)return;const jid=msg.key.remoteJid;if(jid==='status@broadcast'||jid.endsWith('@newsletter')||jid.endsWith('@broadcast'))return;const isGroup=jid.endsWith('@g.us');
if(unwrapViewOnce(msg.message)){await handleViewOnce(account,msg);msg={...msg,message:unwrapViewOnce(msg.message).inner}}
const userMessage=extractText(msg.message);await rememberChat(account.id,jid,msg.pushName||'');
if(msg.key.fromMe){if(isBotEcho(account,msg)||account.botSendingJids.has(jid))return;if(userMessage)await saveChatMessage({accountId:account.id,chatId:jid,messageId:msg.key.id,senderJid:'self',senderName:'Account owner',text:userMessage,direction:'outgoing',source:'admin',createdAt:getMessageDate(msg)});if(!isGroup){const al=getPrivateAliases(msg);await markAdminActivity(account.id,al.length?al:[jid])}return}
if(!botPower||(isGroup&&!groupMessaging)||(!isGroup&&account.manualTakeover)||!userMessage)return;
const senderJid=getMessageSender(msg,isGroup);await saveChatMessage({accountId:account.id,chatId:jid,messageId:msg.key.id,senderJid,senderName:msg.pushName||'',text:userMessage,direction:'incoming',source:'user',createdAt:getMessageDate(msg)});await updatePersonProfile(account.id,jid,senderJid,msg.pushName||'',userMessage);
const aliases=isGroup?[]:getPrivateAliases(msg);if(!isGroup&&await isCooling(account.id,aliases.length?aliases:[jid]))return;
const reply=await generateReply(account.id,jid,userMessage,senderJid);if(!reply||!account.connected||!botPower||(isGroup&&!groupMessaging)||(!isGroup&&account.manualTakeover))return;if(!isGroup&&await isCooling(account.id,aliases.length?aliases:[jid]))return;
await sendText(account,jid,reply,msg,'bot');log('SUCCESS','Reply sent',{account:account.id,chat:maskJid(jid)})}
function scheduleReconnect(a,delay=5000){if(shuttingDown||a.reconnectTimer)return;a.reconnectTimer=setTimeout(()=>{a.reconnectTimer=null;connectAccount(a.id).catch(e=>log('ERROR','Reconnect failed',e))},delay);a.reconnectTimer.unref?.()}
async function connectAccount(accountId,options={}){const account=accounts.get(accountId);if(!account||shuttingDown)return;const force=options.force===true,freshAuth=options.freshAuth===true,forPairing=options.forPairing===true;
if(!force&&(account.connected||account.connecting))return;
if(account.reconnectTimer){clearTimeout(account.reconnectTimer);account.reconnectTimer=null}
const generation=++account.generation;account.connecting=true;account.state=forPairing?'pairing':'connecting';account.qr=null;if(freshAuth)account.pairingCode=null;account.pairingInProgress=forPairing||account.pairingInProgress;
const old=account.sock;account.sock=null;account.connected=false;if(old)try{old.end(undefined)}catch{}
try{if(freshAuth&&authCollection){await authCollection.deleteMany({accountId});log('INFO','Cleared auth for fresh pairing',{account:accountId})}
const{state,saveCreds}=await mongoAuthState(accountId);account.credsRegistered=!!state.creds.registered;if(generation!==account.generation||shuttingDown)return;
const{version}=await fetchLatestBaileysVersion();
const socket=makeWASocket({version,auth:{creds:state.creds,keys:makeCacheableSignalKeyStore(state.keys,logger)},logger,printQRInTerminal:false,browser:Browsers.macOS('Chrome'),qrTimeout:120000,markOnlineOnConnect:false,syncFullHistory:false,connectTimeoutMs:60000,defaultQueryTimeoutMs:60000,keepAliveIntervalMs:25000,generateHighQualityLinkPreview:false});
account.sock=socket;
socket.ev.on('creds.update',async()=>{if(generation!==account.generation)return;try{await saveCreds()}catch(e){log('ERROR','Creds save failed',e)}});
socket.ev.on('connection.update',async update=>{if(generation!==account.generation)return;const{connection,lastDisconnect,qr}=update;
if(qr){if(account.pairingReadyResolve){account.pairingReadyResolve(socket);account.pairingReadyResolve=null}try{account.qr=await QRCode.toDataURL(qr,{width:400,margin:2});if(!account.pairingInProgress)account.state='qr_ready'}catch(e){log('ERROR','QR failed',e)}}
if(connection==='open'){clearPairingTimer(account);account.connected=true;account.connecting=false;account.state='open';account.pairingInProgress=false;account.pairingCode=null;account.pairingCodeAt=0;account.qr=null;account.reconnectAttempts=0;account.credsRegistered=true;log('SUCCESS','WhatsApp connected',{account:account.id,manualTakeover:account.manualTakeover})}
if(connection==='close'){const statusCode=lastDisconnect?.error?.output?.statusCode,wasPairing=account.pairingInProgress;account.connected=false;account.connecting=false;account.sock=null;account.qr=null;log('WARN','Connection closed',{account:account.id,statusCode,wasPairing});
if(statusCode===DisconnectReason.loggedOut){clearPairingTimer(account);account.pairingInProgress=false;account.pairingCode=null;account.state='needs_pairing';await authCollection.deleteMany({accountId});return}
if(statusCode===DisconnectReason.restartRequired||statusCode===515){account.state='connecting';setTimeout(()=>connectAccount(account.id,{force:true,forPairing:wasPairing}).catch(e=>log('ERROR','515 reconnect failed',e)),1000);return}
if(wasPairing){clearPairingTimer(account);account.pairingInProgress=false;account.pairingCode=null;account.state='pairing_failed';return}
account.state='disconnected';account.reconnectAttempts++;scheduleReconnect(account,Math.min(3000*account.reconnectAttempts,30000))}});
socket.ev.on('messages.upsert',async ev=>{for(const msg of ev.messages||[])try{await processIncoming(account,msg)}catch(e){log('ERROR','Message failed',{account:account.id,error:e.message})}});
log('SUCCESS','Socket created',account.id)}catch(error){if(generation===account.generation){account.connecting=false;account.sock=null;account.state=forPairing?'pairing_failed':'reconnecting';if(forPairing)account.pairingInProgress=false}log('ERROR','Startup failed',{account:accountId,error:error.message});if(!forPairing)scheduleReconnect(account,10000);throw error}}
function waitForPairingReady(account,timeout=30000){return new Promise((resolve,reject)=>{if(account.connected)return reject(new Error('Account is already connected.'));const t=setTimeout(()=>{account.pairingReadyResolve=null;reject(new Error('WhatsApp did not become ready. Try again.'))},timeout);account.pairingReadyResolve=sock=>{clearTimeout(t);resolve(sock)}})}
async function disconnectAccount(id){const a=accounts.get(id);if(!a)throw new Error('Account not found.');a.generation++;if(a.reconnectTimer)clearTimeout(a.reconnectTimer);clearPairingTimer(a);const s=a.sock;a.sock=null;a.connected=false;if(s)try{s.end(undefined)}catch{}await authCollection.deleteMany({accountId:id});await chatsCollection.deleteMany({accountId:id});await activityCollection.deleteMany({accountId:id});await accountsCollection.deleteOne({_id:id});accounts.delete(id);return true}
const publicAccount=a=>({id:a.id,label:a.label,connected:a.connected,connecting:a.connecting,state:a.state,qr:a.qr,pairingCode:a.pairingCode,manualTakeover:a.manualTakeover===true});
const getStatus=()=>({botPower,groupMessaging,aiConnected,aiConfigured:!!aiClient,mongoConnected,conversationMemory:true,personalProfiles:true,viewOnceCapture:true,privateChatCooldownMinutes:3,accounts:[...accounts.values()].map(publicAccount),uptimeSeconds:Math.floor(process.uptime()),startedAt:startedAt.toISOString()});
app.get('/api/status',adminAuth,(req,res)=>res.json(getStatus()));
app.post('/api/bot-power',adminAuth,async(req,res)=>{try{if(typeof req.body?.enabled!=='boolean')return res.status(400).json({error:'enabled must be true or false.'});if(botPower===req.body.enabled)return res.json({success:true,message:'Already set.',status:getStatus()});botPower=req.body.enabled;await saveSettings();announceAllAccounts(botPower).catch(e=>log('ERROR','Announce failed',e));res.json({success:true,message:botPower?'Bot turned ON.':'Bot turned OFF.',status:getStatus()})}catch(e){res.status(500).json({error:e.message})}});
app.post('/api/group-messaging',adminAuth,async(req,res)=>{try{if(typeof req.body?.enabled!=='boolean')return res.status(400).json({error:'enabled must be true or false.'});if(groupMessaging===req.body.enabled)return res.json({success:true,message:'Already set.',status:getStatus()});groupMessaging=req.body.enabled;await saveSettings();announceAllGroups(groupMessaging).catch(e=>log('ERROR','Group announce failed',e));res.json({success:true,message:groupMessaging?'Group messaging is ON.':'Group messaging is OFF.',status:getStatus()})}catch(e){res.status(500).json({error:e.message})}});
app.post('/api/accounts/:id/takeover',adminAuth,async(req,res)=>{try{const a=accounts.get(req.params.id);if(!a)return res.status(404).json({error:'Account not found.'});if(!a.connected)return res.status(503).json({error:'Account not connected.'});if(typeof req.body?.enabled!=='boolean')return res.status(400).json({error:'enabled must be boolean.'});await accountsCollection.updateOne({_id:a.id},{$set:{manualTakeover:req.body.enabled,label:a.label,updatedAt:new Date()}},{upsert:true});a.manualTakeover=req.body.enabled;res.json({success:true,message:`Manual takeover ${a.manualTakeover?'ON':'OFF'} for ${a.label}.`,account:publicAccount(a),status:getStatus()})}catch(e){res.status(500).json({error:e.message})}});
app.post('/api/accounts',adminAuth,async(req,res)=>{try{const label=String(req.body?.label||'').trim().slice(0,40),id=`account_${crypto.randomUUID().replace(/-/g,'').slice(0,16)}`,a=createAccountRecord(id,label||`WhatsApp ${accounts.size+1}`,false);await saveAccountRecord(a);connectAccount(id).catch(e=>log('ERROR','New account failed',e));res.json({success:true,account:publicAccount(a),message:'New account created.'})}catch(e){res.status(500).json({error:e.message})}});
app.post('/api/accounts/:id/connect',adminAuth,async(req,res)=>{try{const a=accounts.get(req.params.id);if(!a)return res.status(404).json({error:'Account not found.'});if(a.connected)return res.json({success:true,message:'Already connected.'});if(a.reconnectTimer){clearTimeout(a.reconnectTimer);a.reconnectTimer=null}if(!a.connecting)await connectAccount(a.id);res.json({success:true,message:'Connection started.',account:publicAccount(a)})}catch(e){res.status(500).json({error:e.message})}});
app.post('/api/accounts/:id/pair',adminAuth,async(req,res)=>{const id=String(req.params.id||''),account=accounts.get(id);if(!account)return res.status(404).json({error:'Account not found.'});if(account.connected)return res.status(409).json({error:'Account is already connected.'});
const phone=normalizePhoneNumber(req.body?.phone);if(!/^\d{10,15}$/.test(phone))return res.status(400).json({error:'Enter valid phone with country code e.g. 2547XXXXXXXX.'});
if(account.pairingPromise){try{return res.json({success:true,code:await account.pairingPromise,message:'Enter code in WhatsApp Linked Devices.'})}catch(e){return res.status(500).json({success:false,error:e.message})}}
account.pairingInProgress=true;account.state='pairing';account.pairingCode=null;account.pairingCodeAt=0;account.qr=null;
const work=(async()=>{try{log('INFO','Starting fresh pairing',{account:id,phone:maskJid(phone+'@s.whatsapp.net')});if(account.reconnectTimer){clearTimeout(account.reconnectTimer);account.reconnectTimer=null}clearPairingTimer(account);
const ready=waitForPairingReady(account,30000);await connectAccount(id,{force:true,freshAuth:true,forPairing:true});const socket=await ready;
if(account.credsRegistered)throw new Error('Already registered. Disconnect first.');
if(typeof socket.requestPairingCode!=='function')throw new Error('Update Baileys in package.json');
const code=await socket.requestPairingCode(phone);if(!code)throw new Error('Empty pairing code.');
account.pairingCode=code;account.pairingCodeAt=Date.now();account.state='pairing';
clearPairingTimer(account);account.pairingTimer=setTimeout(()=>{if(!account.connected){account.pairingInProgress=false;account.pairingCode=null;account.state='pairing_failed'}},180000);account.pairingTimer.unref?.();
log('SUCCESS','Pairing code generated',{account:id});return code}catch(e){clearPairingTimer(account);account.pairingInProgress=false;account.pairingCode=null;if(!account.connected)account.state='pairing_failed';log('ERROR','Pairing failed',{account:id,error:e.message});throw e}finally{account.pairingPromise=null}})();
account.pairingPromise=work;try{res.json({success:true,code:await work,message:'Enter the code in WhatsApp Linked Devices within 60 seconds.'})}catch(e){res.status(500).json({success:false,error:e.message||'Could not generate pairing code.'})}});
app.delete('/api/accounts/:id',adminAuth,async(req,res)=>{try{if(!validAccountId(req.params.id))return res.status(400).json({error:'Invalid account ID.'});await disconnectAccount(req.params.id);res.json({success:true,message:'Disconnected and removed.'})}catch(e){res.status(500).json({error:e.message})}});
app.post('/api/send',adminAuth,async(req,res)=>{try{const{accountId,to,message}=req.body||{},a=accounts.get(accountId);if(!a||!a.connected)return res.status(503).json({error:'Account not connected.'});const phone=normalizePhoneNumber(to);if(!/^\d{10,15}$/.test(phone)||!message)return res.status(400).json({error:'Valid phone and message required.'});const jid=`${phone}@s.whatsapp.net`;await sendText(a,jid,String(message),null,'admin');await markAdminActivity(a.id,[jid]);res.json({success:true,message:'Message sent. Three-minute timer started.'})}catch(e){res.status(500).json({error:e.message})}});
app.get('/api/memory/:accountId/:chatId',adminAuth,async(req,res)=>{try{const limit=Math.min(100,Math.max(1,Number(req.query.limit||30)));const m=await messagesCollection.find({accountId:req.params.accountId,chatId:req.params.chatId}).sort({createdAt:-1}).limit(limit).toArray();res.json({success:true,totalReturned:m.length,messages:m.reverse()})}catch(e){res.status(500).json({error:e.message})}});
app.get('/api/profile/:accountId/:chatId/:senderJid',adminAuth,async(req,res)=>{const p=await getPersonProfile(req.params.accountId,req.params.chatId,req.params.senderJid);if(!p)return res.status(404).json({error:'No profile found.'});res.json({success:true,profile:p})});
app.get('/api/view-once',adminAuth,async(req,res)=>{
try{
const f={};
if(req.query.accountId)f.accountId=String(req.query.accountId);
if(req.query.chatId)f.chatId=String(req.query.chatId);
if(req.query.mediaType)f.mediaType=String(req.query.mediaType);
if(req.query.senderJid)f.senderJid=String(req.query.senderJid);
const limit=Math.min(200,Math.max(1,Number(req.query.limit||50)));
const items=await viewOnceCollection.find(f,{projection:{data:[STRIPPED]
res.json({success:true,count:items.length,items:items});
}catch(e){res.status(500).json({error:e.message})}});
async function sendVO(req,res,attach){
try{
const d=await viewOnceCollection.findOne({_id:String(req.params.id||'')});
if(!d)return res.status(404).json({error:'Not found.'});
let buf=null;
if(Buffer.isBuffer(d.data))buf=d.data;
else if(d.data&&d.data.buffer)buf=Buffer.from(d.data.buffer);
if(!buf)return res.status(500).json({error:'Corrupted.'});
res.setHeader('Content-Type',d.mimetype||'application/octet-stream');
res.setHeader('Content-Disposition',(attach?'attachment':'inline')+'; filename="viewonce_'+d.messageId+'.'+d.extension+'"');
res.setHeader('Content-Length',buf.length);
res.end(buf);
}catch(e){res.status(500).json({error:e.message})}}
app.get('/api/view-once/:id',adminAuth,(req,res)=>sendVO(req,res,false));
app.get('/api/view-once/:id/download',adminAuth,(req,res)=>sendVO(req,res,true));
app.delete('/api/view-once/:id',adminAuth,async(req,res)=>{const r=await viewOnceCollection.deleteOne({_id:String(req.params.id||'')});if(!r.deletedCount)return res.status(404).json({error:'Not found.'});res.json({success:true,message:'Deleted.'})});
app.get('/health',(req,res)=>res.json({status:'ok',mongoConnected,aiConnected,botPower,groupMessaging,accounts:accounts.size,connectedAccounts:[...accounts.values()].filter(a=>a.connected).length,uptimeSeconds:Math.floor(process.uptime())}));
app.get(['/', '/index.html'],(req,res)=>res.sendFile(path.join(__dirname,'index.html')));
app.use((req,res)=>res.status(404).json({error:'Route not found.'}));
app.use((e,req,res,next)=>{log('ERROR','HTTP error',e);if(res.headersSent)return next(e);res.status(500).json({error:'Internal server error.'})});
const server=app.listen(config.port,'0.0.0.0',()=>log('SUCCESS','HTTP listening',config.port));
async function startBot(){try{if(!config.mongoUri)throw new Error('MONGODB_URI is missing.');await mongoClient.connect();const db=mongoClient.db(config.database);
authCollection=db.collection('whatsapp_auth');settingsCollection=db.collection('bot_settings');chatsCollection=db.collection('known_chats');accountsCollection=db.collection('whatsapp_accounts');activityCollection=db.collection('private_chat_activity');messagesCollection=db.collection('conversation_messages');profilesCollection=db.collection('person_communication_profiles');viewOnceCollection=db.collection('view_once_media');
await Promise.all([authCollection.createIndex({accountId:1}),chatsCollection.createIndex({accountId:1}),activityCollection.createIndex({accountId:1,jid:1}),messagesCollection.createIndex({accountId:1,chatId:1,createdAt:-1}),profilesCollection.createIndex({accountId:1,chatId:1,senderJid:1}),viewOnceCollection.createIndex({accountId:1,createdAt:-1}),viewOnceCollection.createIndex({createdAt:-1})]);
mongoConnected=true;await loadSettings();await loadAccounts();log('SUCCESS','MongoDB connected');
if(aiClient){try{const t=await aiClient.chat.completions.create({model:config.geminiModel,messages:[{role:'user',content:'Hello'}],max_tokens:30,temperature:0});aiConnected=!!t.choices?.[0]?.message?.content;log(aiConnected?'SUCCESS':'WARN','Gemini test',aiConnected?'Working':'Empty')}catch(e){aiConnected=false;log('ERROR','Gemini test failed',e)}}else log('WARN','GEMINI_API_KEY missing');
for(const a of accounts.values())connectAccount(a.id).catch(e=>log('ERROR','Restore failed',{account:a.id,error:e.message}));
log('SUCCESS','Startup completed')}catch(e){mongoConnected=false;log('ERROR','Startup failed',e)}}
startBot();
async function shutdown(sig){if(shuttingDown)return;shuttingDown=true;log('WARN','Shutdown',sig);for(const a of accounts.values()){a.generation++;if(a.reconnectTimer)clearTimeout(a.reconnectTimer);clearPairingTimer(a);if(a.sock)try{a.sock.end(undefined)}catch{}}try{if(mongoConnected)await mongoClient.close();server.close(()=>process.exit(0));setTimeout(()=>process.exit(0),8000).unref()}catch(e){process.exit(1)}}
process.on('SIGTERM',()=>shutdown('SIGTERM'));process.on('SIGINT',()=>shutdown('SIGINT'));
process.on('unhandledRejection',e=>log('ERROR','Unhandled rejection',e));
process.on('uncaughtException',e=>{log('ERROR','Uncaught exception',e);process.exit(1)});
