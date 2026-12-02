// ╔══════════════════════════════════════════════════════════════════════╗
// ║   𝗦𝗠𝗪 𝗜𝗢𝗦 — 𝗙𝗨𝗟𝗟 𝗪𝗛𝗔𝗧𝗦𝗔𝗣𝗣 + 𝗧𝗘𝗟𝗘𝗚𝗥𝗔𝗠 𝗜𝗡𝗟𝗜𝗡𝗘 + 𝟱-𝗞𝗘𝗬 𝗚𝗘𝗠𝗜𝗡𝗜 𝗔𝗜  ║
// ║   𝟭𝟬𝟬% 𝗘𝗡𝗚𝗟𝗜𝗦𝗛 • 𝗙𝗨𝗟𝗟 𝗖𝗢𝗠𝗠𝗔𝗡𝗗 𝗦𝗘𝗧 • 𝗦𝗘𝗦𝗦𝗜𝗢𝗡 & 𝗟𝗢𝗚𝗜𝗡 𝗣𝗥𝗘𝗦𝗘𝗥𝗩𝗘𝗗   ║
// ╚══════════════════════════════════════════════════════════════════════╝

import makeWASocket, {
    useMultiFileAuthState,
    DisconnectReason,
    delay,
    fetchLatestBaileysVersion,
    extractMessageContent
} from '@whiskeysockets/baileys';
import pino from 'pino';
import fs from 'fs';
import { GoogleGenerativeAI } from '@google/generative-ai';
import express from 'express';
import TelegramBot from 'node-telegram-bot-api';

// =========================================================================
// 1. CONFIGURATION & STORAGE
// =========================================================================
const BOT_NUMBER = (process.env.BOT_NUMBER || "").trim();
const PORT = process.env.PORT || 3000;
const PING_MINUTES = 4;

const MIN_SAFE_DELAY_MS     = 500;
const DEFAULT_LOOP_MS       = 1200;
const ANTI_BAN_JITTER_MS    = 120;
const AUTO_READ_MESSAGES      = true;
const AUTO_REPLY_COOLDOWN_MS  = 600;
const UNSEEN_WAIT_ENABLED     = true;
const UNSEEN_WAIT_DELAY_MS    = 12000;
const UNSEEN_WAIT_COOLDOWN_MS = 10 * 60 * 1000;
const MAX_WARNS_BEFORE_KICK   = 3;

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "9098506215:AAFsHvtt0VpniPVYfhM-SbcpnTFHa0gNeOw";
const TELEGRAM_ALLOWED_IDS = (process.env.TELEGRAM_ALLOWED_IDS || "")
    .split(",")
    .map(s => s.trim())
    .filter(Boolean);

const GEMINI_KEYS = [
    process.env.GEMINI_KEY_1 || "AQ.Ab8RN6JChwKtbUt9DHm54C_eJCM6eARmOQv3GBPdR9glDSZCjw",
    process.env.GEMINI_KEY_2 || "AQ.Ab8RN6ImEGO4dzUeMWDh8d1tnKf9jDOWoiF5Kz5h_cViCw1fOA",
    process.env.GEMINI_KEY_3 || "AQ.Ab8RN6JXv1jC6gbpgFCGT2NCkO04qssmbd6iwXAISf956PHbfA",
    process.env.GEMINI_KEY_4 || "AQ.Ab8RN6Ier0wqlwUYH0iBIgyLC_Bc_9eqHXzwMrGax25MEZFTdw",
    process.env.GEMINI_KEY_5 || "AQ.Ab8RN6Leaw0zcMXVMr02KKkGt_xIf8lew9oygcOzeUuEOr89DQ"
].map(k => String(k || '').trim()).filter(Boolean);

const SESSIONS_ROOT = './sessions';
const PATH_AUTH     = (digits) => `${SESSIONS_ROOT}/wa_${digits}`;
const PATH_USERS    = './store/users.json';
const PATH_TIMING   = './store/timing.json';
const PATH_PREFIX   = './store/prefix.json';
const PATH_BOTS     = './store/bots.json';
const PATH_STATE    = './store/state.json';
const PATH_GC       = './store/gc_settings.json';

fs.mkdirSync('./store', { recursive: true });
fs.mkdirSync(SESSIONS_ROOT, { recursive: true });

const ensureDir = (p) => {
    const d = p.includes('/') ? p.substring(0, p.lastIndexOf('/')) : '.';
    if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
};

const readJson = (p, def) => {
    try {
        if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch {}
    return JSON.parse(JSON.stringify(def));
};

const writeJson = (p, d) => {
    try {
        ensureDir(p);
        fs.writeFileSync(p, JSON.stringify(d, null, 2));
    } catch {}
};

const wipeDir = (dir) => {
    try {
        if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
};

// Strictly requires '+' followed by country code + digits (8 to 15 digits total)
const parsePlusPhone = (rawInput) => {
    const cleaned = String(rawInput || '').trim().replace(/[\s\-()]/g, '');
    const m = cleaned.match(/^\+([1-9]\d{7,14})$/);
    return m ? m[1] : null;
};

// Used for group add / target phone args when user may or may not pass '+'
const normalizeTargetPhone = (rawInput) => {
    if (!rawInput) return '';
    let digits = String(rawInput).trim().replace(/[^\d+]/g, '');
    if (digits.startsWith('+')) digits = digits.slice(1);
    digits = digits.replace(/\D/g, '');
    if (digits.startsWith('00')) digits = digits.slice(2);
    if (!/^[1-9]\d{7,14}$/.test(digits)) return '';
    return digits;
};

const CONFIGURED_BOT_NUMBER = normalizeTargetPhone(BOT_NUMBER);
const PRIMARY_OWNER_JID = CONFIGURED_BOT_NUMBER ? `${CONFIGURED_BOT_NUMBER}@s.whatsapp.net` : null;
const ADMIN_NUMBERS = CONFIGURED_BOT_NUMBER ? [PRIMARY_OWNER_JID] : [];

let userData   = readJson(PATH_USERS, { owners: [], subs: {} });
let timingMap  = readJson(PATH_TIMING, {
    anc1: DEFAULT_LOOP_MS, anc2: DEFAULT_LOOP_MS, anc3: DEFAULT_LOOP_MS,
    anc4: DEFAULT_LOOP_MS, anc5: DEFAULT_LOOP_MS, anc6: DEFAULT_LOOP_MS, anc7: DEFAULT_LOOP_MS
});
let prefixData = readJson(PATH_PREFIX, { prefix: '!' });
let PREFIX     = prefixData.prefix || '!';
let gcSettings = readJson(PATH_GC, { antiLink: {}, welcome: {}, warns: {} });
if (!gcSettings.antiLink) gcSettings.antiLink = {};
if (!gcSettings.welcome) gcSettings.welcome = {};
if (!gcSettings.warns) gcSettings.warns = {};

let runtimeState = readJson(PATH_STATE, {
    botPaused: false,
    autoReplyChats: {},
    unseenWaitChats: {}
});
runtimeState.botPaused = false;
if (!runtimeState.autoReplyChats || typeof runtimeState.autoReplyChats !== 'object') runtimeState.autoReplyChats = {};
if (!runtimeState.unseenWaitChats || typeof runtimeState.unseenWaitChats !== 'object') runtimeState.unseenWaitChats = {};

let GLOBAL_EPOCH = 1;
let cachedVersion = null;
const BOOT_TS = Date.now();

const saveUsers = () => writeJson(PATH_USERS, userData);
const saveRuntimeState = () => writeJson(PATH_STATE, runtimeState);
const saveGcSettings = () => writeJson(PATH_GC, gcSettings);

const getSafeDelay = (ms) => {
    const n = Number(ms);
    const base = Number.isFinite(n) && n > 0 ? Math.max(MIN_SAFE_DELAY_MS, n) : DEFAULT_LOOP_MS;
    return base + Math.floor(Math.random() * ANTI_BAN_JITTER_MS);
};

const getWAVersion = async () => {
    if (cachedVersion) return cachedVersion;
    try {
        const res = await Promise.race([
            fetchLatestBaileysVersion(),
            new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 2000))
        ]);
        if (res?.version) cachedVersion = res.version;
    } catch {}
    return cachedVersion || [2, 3000, 1015901307];
};

const isChatAutoReplyOn = (phone, chatJid) => {
    if (runtimeState.botPaused) return false;
    return Boolean(runtimeState.autoReplyChats[`${phone}::${String(chatJid || '').trim()}`]);
};

const setChatAutoReply = (phone, chatJid, enabled) => {
    const key = `${phone}::${String(chatJid || '').trim()}`;
    if (enabled) runtimeState.autoReplyChats[key] = true;
    else delete runtimeState.autoReplyChats[key];
    saveRuntimeState();
};

const isUnseenWaitOn = (phone, chatJid) => {
    if (!UNSEEN_WAIT_ENABLED) return false;
    const key = `${phone}::${String(chatJid || '').trim()}`;
    if (key in runtimeState.unseenWaitChats) return Boolean(runtimeState.unseenWaitChats[key]);
    return true;
};

const setUnseenWait = (phone, chatJid, enabled) => {
    const key = `${phone}::${String(chatJid || '').trim()}`;
    runtimeState.unseenWaitChats[key] = Boolean(enabled);
    saveRuntimeState();
};

const isOwner = (j, selfJid = null, lidJid = null) => {
    if (!j) return false;
    const clean = String(j).split('@')[0].split(':')[0];
    if (!clean) return false;
    if (selfJid && String(selfJid).split('@')[0].split(':')[0] === clean) return true;
    if (lidJid && String(lidJid).split('@')[0].split(':')[0] === clean) return true;
    if (CONFIGURED_BOT_NUMBER && clean === CONFIGURED_BOT_NUMBER) return true;
    return userData.owners.some(o => String(o).split('@')[0].split(':')[0] === clean) ||
           ADMIN_NUMBERS.some(num => num && num.includes(clean));
};

const isSub = (j, grp) => userData.subs[grp]?.includes(j) || false;
const grantOwner = (j) => {
    if (!userData.owners.includes(j)) {
        userData.owners.push(j);
        saveUsers();
        return true;
    }
    return false;
};
// =========================================================================

// =========================================================================
// 2. STYLING, CARDS & 5-KEY GEMINI AI ROTATOR
// =========================================================================
const RAW_EMOJIS = "😀😃😄😁😆😅😂🤣🥲🥹😊😇🙂🙃😉😌😍🥰😘😗😙😚😋😛😝😜🤪🤨🧐🤓😎🥸🤩🥳😏😒😞😔😟😕🙁☹️😣😖😫😩🥺😢😭😤😠😡🤬🤯😳🥵🥶😶‍🌫️😱😨😰😥😓🤗🤔🫣🤭🫢🫡🤫🫠🤥😶🫥😐🫤😑🫨😬🙄😯😦😧😮😲🥱😴🤤😪😮‍💨😵😵‍💫🤐🥴🤢🤮🤧😷🤒🤕🤑🤠😈👿👹👺🤡💩👻💀☠️👽👾🤖🎃❤️🔥⚡👑💀🎯💣🌀🎭🪬🧿💎🗡️🐉☠️";
const REACTION_POOL = Array.from(new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(RAW_EMOJIS))
    .map(s => s.segment.trim())
    .filter(e => e.length > 0 && !/^[a-zA-Z0-9]$/.test(e));

let lastReactionIdx = -1;
const pickReaction = () => {
    if (!REACTION_POOL.length) return "⚡";
    let idx = Math.floor(Math.random() * REACTION_POOL.length);
    if (idx === lastReactionIdx && REACTION_POOL.length > 1) idx = (idx + 1) % REACTION_POOL.length;
    lastReactionIdx = idx;
    return REACTION_POOL[idx];
};

const SETS = {
    faces:   ['🚩','🔥','⚡','💀','👑','🎯','💣','🌀','🎭','🪬','🧿','💎','🗡️','🐉','☠️'],
    hearts:  ['🖤','❤️','🤍','🤎','🩷','🧡','💛','💚','💙','💜','🩵','🖤','❤️','🤍','🤎'],
    hands:   ['🔥','🚩','⚡','👑','💀','🎯','💣','🌀','🎭','🪬','🧿','💎','🗡️','🐉','☠️'],
    flowers: ['🚩','🔥','⚡','💀','👑','🎯','💣','🌀','🎭','🪬','🧿','💎','🗡️','🐉','☠️'],
    sky:     ['🚩','🔥','⚡','💀','👑','🎯','💣','🌀','🎭','🪬','🧿','💎','🗡️','🐉','☠️'],
    animals: ['🚩','🔥','⚡','💀','👑','🎯','💣','🌀','🎭','🪬','🧿','💎','🗡️','🐉','☠️'],
    fruits:  ['🚩','🔥','⚡','💀','👑','🎯','💣','🌀','🎭','🪬','🧿','💎','🗡️','🐉','☠️'],
};

const GLYPH = {
    a:'ᴀ',b:'ʙ',c:'ᴄ',d:'ᴅ',e:'ᴇ',f:'ғ',g:'ɢ',h:'ʜ',i:'ɪ',j:'ᴊ',k:'ᴋ',l:'ʟ',
    m:'ᴍ',n:'ɴ',o:'ᴏ',p:'ᴘ',q:'ǫ',r:'ʀ',s:'ꜱ',t:'ᴛ',u:'ᴜ',v:'ᴠ',w:'ᴡ',x:'x',y:'ʏ',z:'ᴢ',
    A:'𝗔',B:'𝗕',C:'𝗖',D:'𝗗',E:'𝗘',F:'𝗙',G:'𝗚',H:'𝗛',I:'𝗜',J:'𝗝',K:'𝗞',L:'𝗟',
    M:'𝗠',N:'𝗡',O:'𝗢',P:'𝗣',Q:'𝗤',R:'𝗥',S:'𝗦',T:'𝗧',U:'𝗨',V:'𝗩',W:'𝗪',X:'𝗫',Y:'𝗬',Z:'𝗭'
};
const g = (s) => String(s).split('').map(c => GLYPH[c] ?? c).join('');

const BOLD_SANS = {
    a:'𝗮',b:'𝗯',c:'𝗰',d:'𝗱',e:'𝗲',f:'𝗳',g:'𝗴',h:'𝗵',i:'𝗶',j:'𝗷',k:'𝗸',l:'𝗹',
    m:'𝗺',n:'𝗻',o:'𝗼',p:'𝗽',q:'𝗾',r:'𝗿',s:'𝘀',t:'𝘁',u:'𝘂',v:'𝘃',w:'𝘄',x:'𝘅',y:'𝘆',z:'𝘇',
    A:'𝗔',B:'𝗕',C:'𝗖',D:'𝗗',E:'𝗘',F:'𝗙',G:'𝗚',H:'𝗛',I:'𝗜',J:'𝗝',K:'𝗞',L:'𝗟',
    M:'𝗠',N:'𝗡',O:'𝗢',P:'𝗣',Q:'𝗤',R:'𝗥',S:'𝗦',T:'𝗧',U:'𝗨',V:'𝗩',W:'𝗪',X:'𝗫',Y:'𝗬',Z:'𝗭'
};
const bFnt = (s) => String(s).split('').map(c => BOLD_SANS[c] ?? c).join('');

const ITALIC_GLYPH = {
    a:'𝘢',b:'𝘣',c:'𝘤',d:'𝘥',e:'𝘦',f:'𝘧',g:'𝘨',h:'𝘩',i:'𝘪',j:'𝘫',k:'𝘬',l:'𝘭',m:'𝘮',n:'𝘯',o:'𝘰',p:'𝘱',q:'𝘲',r:'𝘳',s:'𝘴',t:'𝘵',u:'𝘶',v:'𝘷',w:'𝘸',x:'𝘹',y:'𝘺',z:'𝘻'
};
const iFnt = (s) => String(s).split('').map(c => ITALIC_GLYPH[c] ?? c).join('');

const TAG = `🎀 𝗦𝗠𝗪 𝗜𝗢𝗦 🚩`;
const cleanLine = (line) => String(line ?? '').replace(/\r?\n+/g, ' / ').trim();

const boxCard = (header, rows) => {
    const h = cleanLine(header);
    const r = (Array.isArray(rows) ? rows : [rows]).map(cleanLine).filter(Boolean);
    return [
        `╭─ ${h} ─╮`,
        ...r.map(x => `│ ▸ ${x}`),
        `╰─────────────────────────╯`,
        `💗 *${TAG}*`
    ].join('\n');
};

const pairingCard = (phone, code) => boxCard(`🔑 𝗣𝗔𝗜𝗥𝗜𝗡𝗚 𝗖𝗢𝗗𝗘 🔑`, [
    `*${g('NUMBER')}* : +${phone}`,
    `*${g('CODE')}*   : \`${code}\``,
    `*${g('STEPS')}*  : ${g('WHATSAPP > LINKED DEVICES')}`,
    `*${g('MODE')}*   : ${g('LINK WITH PHONE NUMBER')}`
]);

const GRAND_START_BANNER = () => boxCard(`⚡ 𝗦𝗠𝗪 𝗜𝗢𝗦 𝗟𝗜𝗩𝗘 ⚡`, [
    `*${g('STATUS')}*      : 🟢 ${g('RUNNING PERMANENTLY')}`,
    `*${g('AUTO REPLY')}*  : 🤖 ${g('CHAT SPECIFIC READY')}`,
    `*${g('LOOP ENGINE')}* : 🔥 ${g('ANC1-7 & TXT LIVE')}`,
    `*${g('AI CORE')}*     : 🧠 ${g('5-KEY GEMINI ACTIVE')}`
]);

const KILL_ALL_BANNER = () => boxCard(`🛑 𝗦𝗠𝗪 𝗜𝗢𝗦 𝗣𝗔𝗨𝗦𝗘𝗗 🛑`, [
    `*${g('LOOPS & REPLY')}* : ⏸️ ${g('STOPPED')}`,
    `*${g('SESSION')}*       : 🔗 ${g('STILL LIVE & SAFE')}`,
    `*${g('START AGAIN')}*   : ▶️ ${g('USE')} ${PREFIX}start`
]);

const AUTO_REPLY_BANNER = (enabled) => boxCard(
    enabled ? `🤖 𝗔𝗨𝗧𝗢 𝗥𝗘𝗣𝗟𝗬 𝗢𝗡 🤖` : `⛔ 𝗔𝗨𝗧𝗢 𝗥𝗘𝗣𝗟𝗬 𝗢𝗙𝗙 ⛔`,
    [
        `*${g('THIS CHAT')}* : ${enabled ? `🟢 ${g('ACTIVE')}` : `🔴 ${g('DISABLED')}`}`,
        `*${g('REACTIONS')}* : ⚡ ${g('RANDOM EMOJI POOL')}`,
        `*${g('AI ENGINE')}* : 🧠 ${g('5-KEY GEMINI ROTATION')}`
    ]
);

const MENU_TEXT = () => boxCard(`🎀 𝗦𝗠𝗪 𝗜𝗢𝗦 𝗠𝗔𝗡𝗔𝗚𝗘𝗥 🚩`, [
    `*${g('PREFIX')}*     : ${PREFIX}  |  *${g('SAFE')}* : ${MIN_SAFE_DELAY_MS}ms`,
    `▶️ ${PREFIX}start / 🛑 ${PREFIX}killall ➔ ${g('control engine')}`,
    `⚡ ${PREFIX}ping / 📊 ${PREFIX}status ➔ ${g('live telemetry')}`,
    `🤖 ${PREFIX}autoreply on / off / status ➔ ${g('chat reply')}`,
    `⏳ ${PREFIX}waitmsg on / off ➔ ${g('unseen wait reply')}`,
    `🎯 ${PREFIX}targetmenu ➔ ${g('name change & text loops')}`,
    `🧠 ${PREFIX}ai [question] ➔ ${g('5-key gemini ai')}`,
    `📱 ${PREFIX}addbot +91... / ${PREFIX}unpair +91... / ${PREFIX}bots`,
    `👥 ${PREFIX}grpmenu / 🎮 ${PREFIX}games ➔ ${g('tools')}`
]);

const TARGET_MENU = () => boxCard(`🎯 𝗧𝗔𝗥𝗚𝗘𝗧 𝗖𝗢𝗡𝗧𝗥𝗢𝗟 🔥`, [
    `*${g('NAME LOOPS')}* : ${PREFIX}anc1-7 [text] [ms]`,
    `*${g('STOP NAME')}*  : ${PREFIX}ancstop`,
    `*${g('TEXT LOOP')}*  : ${PREFIX}txt [text] [ms]`,
    `*${g('STOP TEXT')}*  : ${PREFIX}stoptxt`
]);

const GRP_MENU = () => boxCard(`👥 𝗚𝗥𝗢𝗨𝗣 𝗣𝗢𝗪𝗘𝗥 🛡️`, [
    `*${g('LOCK / UNLOCK')}* : ${PREFIX}lockgc / ${PREFIX}unlockgc`,
    `*${g('KICK / ADD')}*    : ${PREFIX}kick @user / ${PREFIX}add [num]`,
    `*${g('WARNS')}*         : ${PREFIX}warn @user / ${PREFIX}unwarn @user`,
    `*${g('ROLES')}*         : ${PREFIX}promote / ${PREFIX}demote`,
    `*${g('GROUP INFO')}*    : ${PREFIX}setname / ${PREFIX}setdesc / ${PREFIX}groupinfo / ${PREFIX}admins`,
    `*${g('GUARDS')}*        : ${PREFIX}antilink on/off / ${PREFIX}welcome on/off / ${PREFIX}tagall`
]);

const GAMES_MENU = () => boxCard(`🎮 𝗚𝗔𝗠𝗘𝗦 & 𝗧𝗢𝗢𝗟𝗦 🎲`, [
    `*${g('COIN')}* : ${PREFIX}flip`,
    `*${g('DICE')}* : ${PREFIX}roll`,
    `*${g('RPS')}*  : ${PREFIX}rps [rock/paper/scissors]`
]);

const loopStartLayout = (title, detail) => boxCard(`🔥 ${title.toUpperCase()} ${g('STARTED')} 🔥`, [
    `*${g('ENGINE')}* : ⚡ ${g('RUNNING LIVE')}`,
    `*${g('CONFIG')}* : ${detail}`,
    `*${g('STOP')}*   : 🛑 ${PREFIX}ancstop / ${PREFIX}stoptxt / ${PREFIX}killall`
]);

const GEMINI_MODELS = ["gemini-2.5-flash", "gemini-2.0-flash", "gemini-1.5-flash"];
const recentRepliesSet = new Set();

const withTimeout = (promise, ms = 9000) => {
    let timer;
    const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('Gemini timeout')), ms); });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

class GeminiRotator {
    constructor(keys) {
        this.keys = Array.isArray(keys) ? keys.filter(Boolean) : [];
        this.cursor = 0;
        this.keyStats = new Map();
    }

    count() {
        return this.keys.length;
    }

    markResult(keyIndex, ok, errMessage = '') {
        const prev = this.keyStats.get(keyIndex) || { ok: 0, fail: 0, lastErr: '' };
        if (ok) {
            prev.ok += 1;
            prev.lastErr = '';
        } else {
            prev.fail += 1;
            prev.lastErr = String(errMessage || 'error').slice(0, 120);
        }
        this.keyStats.set(keyIndex, prev);
    }

    async ask(promptText, temperature = 0.92) {
        if (!this.keys.length) return null;
        const start = this.cursor;
        for (let off = 0; off < this.keys.length; off++) {
            const idx = (start + off) % this.keys.length;
            const ai = new GoogleGenerativeAI(this.keys[idx]);
            for (const modelName of GEMINI_MODELS) {
                try {
                    const model = ai.getGenerativeModel({ model: modelName, generationConfig: { temperature } });
                    const res = await withTimeout(model.generateContent(promptText), 9000);
                    const out = res?.response?.text()?.trim();
                    if (out) {
                        this.cursor = (idx + 1) % this.keys.length;
                        this.markResult(idx, true);
                        if (!recentRepliesSet.has(out)) {
                            recentRepliesSet.add(out);
                            if (recentRepliesSet.size > 100) {
                                const first = recentRepliesSet.values().next().value;
                                recentRepliesSet.delete(first);
                            }
                        }
                        return out;
                    }
                } catch (err) {
                    this.markResult(idx, false, err?.message || err);
                }
            }
            this.cursor = (idx + 1) % this.keys.length;
        }
        return null;
    }
}

const gemini = new GeminiRotator(GEMINI_KEYS);

const fallbackReply = (text) => {
    const low = String(text || '').trim().toLowerCase();
    if (/^(hi+|hello+|hey+|yo+|sup)\b/i.test(low)) return "Hey there! How can I help you today?";
    if (/(how are you|what's up|whats up|sup|doing)/i.test(low)) return "All good on my side! How are you doing?";
    if (/(wait|hold|busy|seen)/i.test(low)) return "Please wait a moment, I will check your message and reply shortly.";
    return "Got it! Let me know what you need.";
};

const generateChatReply = async (userText) => {
    const uniqueTag = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    const out = await gemini.ask(
        `Reply naturally in English like a friendly, casual human on WhatsApp in 1-2 short sentences. [ctx:${uniqueTag}]\n\nUser: ${userText}`,
        0.95
    );
    return (out || fallbackReply(userText)).slice(0, 500);
};

const generateAIResponse = async (promptText) => {
    const uniqueTag = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    const out = await gemini.ask(
        `Answer clearly, directly, and naturally in English. [ctx:${uniqueTag}]\n\nPrompt: ${promptText}`,
        0.88
    );
    return (out || fallbackReply(promptText)).slice(0, 1600);
};
// =========================================================================

// =========================================================================
// 3. WHATSAPP SESSION ENGINE (PROVEN FAST LOGIN + FULL COMMANDS & LOOPS)
// =========================================================================
const SET_KEYS = {
    anc1: 'faces', anc2: 'hearts', anc3: 'hands', anc4: 'flowers',
    anc5: 'sky', anc6: 'animals', anc7: 'fruits'
};

const extractText = (rawMsg) => {
    const c = extractMessageContent(rawMsg) || rawMsg;
    if (!c) return '';
    return (
        c.conversation ||
        c.extendedTextMessage?.text ||
        c.imageMessage?.caption ||
        c.videoMessage?.caption ||
        c.documentMessage?.caption ||
        c.buttonsResponseMessage?.selectedDisplayText ||
        c.listResponseMessage?.title ||
        ''
    ).trim();
};

const getTargets = (raw, content, argsText) => {
    const mentioned = content?.extendedTextMessage?.contextInfo?.mentionedJid || [];
    if (mentioned.length) return mentioned;
    const participant = content?.extendedTextMessage?.contextInfo?.participant;
    if (participant) return [participant];
    const num = normalizeTargetPhone(argsText);
    return num ? [`${num}@s.whatsapp.net`] : [];
};

const hasLink = (t) => /(https?:\/\/|www\.|chat\.whatsapp\.com\/|t\.me\/|instagram\.com\/|youtube\.com\/|youtu\.be\/)/i.test(t || '');

class WhatsAppSession {
    constructor(digits, hub, notifyChatId = null, requesterJid = null) {
        this.digits = digits;
        this.authPath = PATH_AUTH(digits);
        this.hub = hub;
        this.notifyChatId = notifyChatId;
        this.requesterJid = requesterJid;

        this.sock = null;
        this.online = false;
        this.stopped = false;
        this.askedCode = false;
        this.self = null;
        this.selfLid = null;

        this.reconnectTimer = null;
        this.dedupeTimer = null;
        this.sendQueue = Promise.resolve();
        this.processed = new Map();
        this.msgCache = new Map();
        this.sentIds = new Set();
        this.nameLoops = new Map();
        this.txtLoops = new Map();
        this.lastReplyAt = new Map();
        this.unseenTimers = new Map();
        this.lastUnseenAt = new Map();

        this.dedupeTimer = setInterval(() => {
            if (this.stopped) return;
            const now = Date.now();
            for (const [k, v] of this.processed) {
                if (now - v > 90000) this.processed.delete(k);
            }
            if (this.msgCache.size > 250) this.msgCache.clear();
            if (this.sentIds.size > 350) this.sentIds.clear();
        }, 90000);
    }

    stopLoops() {
        for (const e of this.nameLoops.values()) { e.active = false; e.epoch += 1; }
        this.nameLoops.clear();
        for (const e of this.txtLoops.values()) { e.active = false; e.epoch += 1; }
        this.txtLoops.clear();
        this.lastReplyAt.clear();
        for (const t of this.unseenTimers.values()) clearTimeout(t);
        this.unseenTimers.clear();
    }

    clearUnseen(chat) {
        const key = String(chat || '').trim();
        const t = this.unseenTimers.get(key);
        if (t) { clearTimeout(t); this.unseenTimers.delete(key); }
    }

    scheduleUnseen(chat, rawMsg) {
        if (!isUnseenWaitOn(this.digits, chat) || this.stopped || !this.sock) return;
        const key = String(chat || '').trim();
        const prev = this.unseenTimers.get(key);
        if (prev) clearTimeout(prev);

        const timer = setTimeout(async () => {
            this.unseenTimers.delete(key);
            if (this.stopped || !this.online || !this.sock) return;
            const last = this.lastUnseenAt.get(key) || 0;
            if (Date.now() - last < UNSEEN_WAIT_COOLDOWN_MS) return;
            this.lastUnseenAt.set(key, Date.now());
            await this.sendQuoted(key, `⏳ ${bFnt('PLEASE WAIT')}: Your message has not been seen yet. I will reply shortly.`, rawMsg);
        }, UNSEEN_WAIT_DELAY_MS);

        this.unseenTimers.set(key, timer);
    }

    async closeSock() {
        const s = this.sock;
        this.sock = null;
        if (!s) return;
        try { s.ev.removeAllListeners(); s.end(undefined); } catch {}
    }

    async destroy(wipe = false) {
        this.stopped = true;
        this.online = false;
        if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
        if (this.dedupeTimer) { clearInterval(this.dedupeTimer); this.dedupeTimer = null; }
        this.stopLoops();
        await this.closeSock();
        if (wipe) wipeDir(this.authPath);
    }

    dedupe(msgId) {
        if (!msgId) return true;
        if (this.sentIds.has(msgId) || this.processed.has(msgId)) return false;
        this.processed.set(msgId, Date.now());
        return true;
    }

    async start(fresh = false) {
        if (this.stopped) return;
        if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
        await this.closeSock();

        if (fresh) {
            wipeDir(this.authPath);
            this.askedCode = false;
        }
        fs.mkdirSync(this.authPath, { recursive: true });

        const { state, saveCreds } = await useMultiFileAuthState(this.authPath);
        const sock = makeWASocket({
            version: await getWAVersion(),
            auth: state,
            logger: pino({ level: 'silent' }),
            printQRInTerminal: false,
            browser: ['Mac OS', 'Chrome', '121.0.6167.140'],
            connectTimeoutMs: 60000,
            keepAliveIntervalMs: 20000,
            syncFullHistory: false,
            markOnlineOnConnect: false,
            getMessage: async (key) => this.msgCache.get(key?.id)?.message || undefined
        });
        this.sock = sock;

        sock.ev.on('creds.update', () => saveCreds().catch(() => {}));

        sock.ev.on('connection.update', async ({ connection, lastDisconnect }) => {
            if (this.stopped || this.sock !== sock) return;

            if (connection === 'open') {
                this.online = true;
                await saveCreds().catch(() => {});
                if (sock.user?.id) this.self = sock.user.id.split(':')[0] + '@s.whatsapp.net';
                if (sock.user?.lid) this.selfLid = sock.user.lid.split(':')[0] + '@lid';
                console.log(`[ONLINE] +${this.digits}`);
                this.hub.notifyTg(this.notifyChatId, `✅ *ONLINE:* \`+${this.digits}\` connected and ready!`).catch(() => {});
                if (this.requesterJid) {
                    await this.sendInstant(this.requesterJid, boxCard(`✅ 𝗕𝗢𝗧 𝗟𝗜𝗡𝗞𝗘𝗗 ✅`, [
                        `*${g('NUMBER')}* : +${this.digits}`,
                        `*${g('STATUS')}* : 🟢 ${g('ONLINE & READY')}`
                    ]));
                }
            } else if (connection === 'close') {
                this.online = false;
                const code = lastDisconnect?.error?.output?.statusCode;
                console.log(`[CLOSE] +${this.digits} code=${code}`);
                if (code === DisconnectReason.loggedOut) {
                    wipeDir(this.authPath);
                    this.hub.removeSession(this.digits);
                    this.hub.notifyTg(this.notifyChatId, `❌ *LOGGED OUT:* \`+${this.digits}\` session ended.`).catch(() => {});
                    return;
                }
                const delayMs = (code === DisconnectReason.restartRequired || code === 515) ? 1200 : 2500;
                this.reconnectTimer = setTimeout(() => {
                    if (!this.stopped) this.start(false);
                }, delayMs);
            }
        });

        sock.ev.on('messages.upsert', (m) => {
            if (this.sock === sock) this.onUpsert(m).catch(() => {});
        });

        sock.ev.on('group-participants.update', (ev) => {
            if (this.sock === sock) this.onGroupUpdate(ev).catch(() => {});
        });

        if (!state.creds.registered && (!this.askedCode || fresh)) {
            this.askedCode = true;
            await delay(1200);
            if (this.stopped || this.sock !== sock) return;
            try {
                const code = await sock.requestPairingCode(this.digits);
                const fmt = String(code || '').match(/.{1,4}/g)?.join('-') || code;
                console.log(`[PAIR CODE] +${this.digits} => ${fmt}`);
                this.hub.notifyTg(
                    this.notifyChatId,
                    `🔑 *PAIRING CODE:* \`+${this.digits}\` ➔ \`${fmt}\`\nWhatsApp > Linked Devices > Link with phone number > Enter code.`
                ).catch(() => {});
                if (this.requesterJid) {
                    await this.sendInstant(this.requesterJid, pairingCard(this.digits, fmt));
                }
            } catch (err) {
                console.log(`[PAIR ERR] +${this.digits}:`, err?.message || err);
                this.hub.notifyTg(this.notifyChatId, `❌ *PAIRING ERROR* (\`+${this.digits}\`): ${err?.message || err}`).catch(() => {});
            }
        }
    }

    async onGroupUpdate(ev) {
        if (this.stopped || runtimeState.botPaused || !this.online || !this.sock) return;
        const gid = ev?.id;
        if (!gid || !gid.endsWith('@g.us')) return;
        if (ev.action === 'add' && gcSettings.welcome?.[gid]) {
            const mentions = (ev.participants || []).filter(Boolean);
            const names = mentions.map(j => `@${j.split('@')[0]}`).join(', ');
            if (names) await this.sendInstant(gid, boxCard(`👋 𝗪𝗘𝗟𝗖𝗢𝗠𝗘 👋`, [`*${g('MEMBERS')}* : ${names}`]), mentions);
        }
    }

    async onUpsert({ messages, type }) {
        if (this.stopped) return;
        if ((type !== 'notify' && type !== 'append') || !Array.isArray(messages)) return;

        for (const raw of messages) {
            if (!raw?.message || !raw?.key?.remoteJid) continue;
            const chat = raw.key.remoteJid;
            if (chat === 'status@broadcast') continue;
            if (raw.key.id) this.msgCache.set(raw.key.id, raw);
            if (!this.dedupe(raw.key.id)) continue;

            const content = extractMessageContent(raw.message) || raw.message;
            const body = extractText(raw.message);
            if (!body) continue;

            const isGroup = chat.endsWith('@g.us');
            const isDM = !isGroup;
            const sender = raw.key.fromMe ? (this.self || this.selfLid || `${this.digits}@s.whatsapp.net`) : (raw.key.participant || raw.participant || chat);
            const cmd = body.toLowerCase().trim();
            const isFromMe = Boolean(raw.key.fromMe);
            const isOwn = isFromMe || isOwner(sender, this.self, this.selfLid);
            const allowed = isOwn || isSub(sender, chat);

            if (isFromMe) this.clearUnseen(chat);

            if (allowed && (cmd === `${PREFIX}start` || cmd === '+start')) {
                this.hub.resumeAll();
                await this.sendInstant(chat, GRAND_START_BANNER());
                continue;
            }

            if (allowed && (cmd === `${PREFIX}killall` || cmd === '-all')) {
                this.hub.pauseAll();
                await this.sendInstant(chat, KILL_ALL_BANNER());
                continue;
            }

            if (runtimeState.botPaused) continue;

            if (!isFromMe && !isOwn) this.scheduleUnseen(chat, raw);
            if (AUTO_READ_MESSAGES && !isFromMe) this.sock?.readMessages([raw.key]).catch(() => {});

            if (isGroup && !isOwn && gcSettings.antiLink?.[chat] && hasLink(body)) {
                try {
                    await this.sock.sendMessage(chat, { delete: raw.key });
                    await this.sendInstant(chat, boxCard(`🚫 𝗔𝗡𝗧𝗜 𝗟𝗜𝗡𝗞 🛡️`, [
                        `*${g('USER')}*   : @${sender.split('@')[0]}`,
                        `*${g('ACTION')}* : ${g('LINK DELETED')}`
                    ]), [sender]);
                } catch {}
                continue;
            }

            const isCmd = body.startsWith(PREFIX) || body.startsWith('+') || body.startsWith('-');

            if (allowed && isCmd) {
                if (cmd === `${PREFIX}menu` || cmd === '+menu') { await this.sendInstant(chat, MENU_TEXT()); continue; }
                if (cmd === `${PREFIX}targetmenu`) { await this.sendInstant(chat, TARGET_MENU()); continue; }
                if (cmd === `${PREFIX}grpmenu`) { await this.sendInstant(chat, GRP_MENU()); continue; }
                if (cmd === `${PREFIX}games`) { await this.sendInstant(chat, GAMES_MENU()); continue; }

                if (cmd === `${PREFIX}ping` || cmd === '+ping') {
                    await this.sendInstant(chat, boxCard(`⚡ 𝗦𝗠𝗪 𝗣𝗜𝗡𝗚 ⚡`, [
                        `*${g('ONLINE')}* : ${this.hub.onlineCount()} ${g('SESSIONS')}`,
                        `*${g('AI KEYS')}*: ${gemini.count()} ${g('GEMINI')}`,
                        `*${g('UPTIME')}* : ${Math.floor((Date.now() - BOOT_TS) / 1000)}s`
                    ]));
                    continue;
                }

                if (cmd === `${PREFIX}status` || cmd === '+status') {
                    await this.sendInstant(chat, boxCard(`📊 𝗘𝗡𝗚𝗜𝗡𝗘 𝗦𝗧𝗔𝗧𝗨𝗦 📊`, [
                        `*${g('ENGINE')}*  : ${runtimeState.botPaused ? `⏸️ ${g('PAUSED')}` : `🟢 ${g('LIVE')}`}`,
                        `*${g('BOTS')}*    : ${this.hub.onlineCount()}/${this.hub.sessions.size} ${g('ONLINE')}`,
                        `*${g('LOOPS')}*   : ${this.nameLoops.size + this.txtLoops.size} ${g('RUNNING')}`,
                        `*${g('AI KEYS')}* : ${gemini.count()} ${g('ROTATING')}`
                    ]));
                    continue;
                }

                if (cmd === `${PREFIX}autoreply status`) {
                    await this.sendInstant(chat, boxCard(`🤖 𝗔𝗨𝗧𝗢 𝗥𝗘𝗣𝗟𝗬 𝗦𝗧𝗔𝗧𝗨𝗦 🤖`, [
                        `*${g('THIS CHAT')}* : ${isChatAutoReplyOn(this.digits, chat) ? `🟢 ${g('ON')}` : `🔴 ${g('OFF')}`}`
                    ]));
                    continue;
                }

                if (cmd === `${PREFIX}autoreply on` || cmd === '+autoreply on') {
                    setChatAutoReply(this.digits, chat, true);
                    await this.sendInstant(chat, AUTO_REPLY_BANNER(true));
                    continue;
                }

                if (cmd === `${PREFIX}autoreply off` || cmd === '+autoreply off') {
                    setChatAutoReply(this.digits, chat, false);
                    await this.sendInstant(chat, AUTO_REPLY_BANNER(false));
                    continue;
                }

                if (cmd === `${PREFIX}waitmsg on` || cmd === `${PREFIX}waitmsg off`) {
                    const en = cmd.endsWith(' on');
                    setUnseenWait(this.digits, chat, en);
                    await this.sendInstant(chat, boxCard(`⏳ 𝗨𝗡𝗦𝗘𝗘𝗡 𝗪𝗔𝗜𝗧 𝗥𝗘𝗣𝗟𝗬 ⏳`, [
                        `*${g('THIS CHAT')}* : ${en ? `🟢 ${g('ON')}` : `🔴 ${g('OFF')}`}`
                    ]));
                    continue;
                }

                if (isDM && (cmd === `${PREFIX}admin` || cmd === '+admin')) {
                    if (!userData.owners.length) {
                        grantOwner(sender);
                        await this.sendInstant(chat, boxCard(`👑 𝗢𝗪𝗡𝗘𝗥 𝗦𝗘𝗧 👑`, [`*${g('STATUS')}* : ${g('you are now the owner')}`]));
                    } else if (isOwn) {
                        await this.sendInstant(chat, boxCard(`⚠️ 𝗢𝗪𝗡𝗘𝗥 𝗖𝗛𝗘𝗖𝗞 ⚠️`, [`*${g('STATUS')}* : ${g('you already own this bot')}`]));
                    }
                    continue;
                }

                if (cmd.startsWith(`${PREFIX}addbot `) || cmd.startsWith('+pair ') || cmd.startsWith(`${PREFIX}relink `) || cmd.startsWith('+relink ')) {
                    const rawNum = body.replace(new RegExp(`^(\\${PREFIX}(addbot|relink)|\\+(pair|relink))\\s+`, 'i'), '').trim();
                    const d = parsePlusPhone(rawNum);
                    if (!d) {
                        await this.sendInstant(chat, boxCard(`❌ 𝗜𝗡𝗩𝗔𝗟𝗜𝗗 𝗡𝗨𝗠𝗕𝗘𝗥 ❌`, [`*${g('FORMAT')}* : ${PREFIX}addbot +919876543210`]));
                        continue;
                    }
                    await this.sendInstant(chat, boxCard(`⏳ 𝗣𝗔𝗜𝗥𝗜𝗡𝗚 ⏳`, [`*${g('NUMBER')}* : +${d}`, `*${g('STATUS')}* : ${g('GENERATING CODE')}`]));
                    this.hub.addSession(d, null, chat).catch(() => {});
                    continue;
                }

                if (cmd.startsWith(`${PREFIX}unpair `)) {
                    const d = parsePlusPhone(body.slice(PREFIX.length + 7).trim());
                    if (!d) {
                        await this.sendInstant(chat, boxCard(`❌ 𝗜𝗡𝗩𝗔𝗟𝗜𝗗 𝗡𝗨𝗠𝗕𝗘𝗥 ❌`, [`*${g('FORMAT')}* : ${PREFIX}unpair +919876543210`]));
                        continue;
                    }
                    const ok = await this.hub.removeSession(d);
                    await this.sendInstant(chat, boxCard(`🗑️ 𝗦𝗘𝗦𝗦𝗜𝗢𝗡 𝗨𝗡𝗣𝗔𝗜𝗥𝗘𝗗 🗑️`, [
                        `*${g('NUMBER')}* : +${d}`,
                        `*${g('RESULT')}* : ${ok ? `✅ ${g('REMOVED')}` : `⚠️ ${g('NOT FOUND')}`}`
                    ]));
                    continue;
                }

                if (cmd === `${PREFIX}bots` || cmd === '+bots') {
                    const list = [...this.hub.sessions.values()];
                    await this.sendInstant(chat, boxCard(`📱 𝗦𝗠𝗪 𝗜𝗢𝗦 𝗕𝗢𝗧𝗦 (${list.length}) 📱`, list.length
                        ? list.map((s, i) => `*${i + 1}.* +${s.digits} ➔ ${s.online ? `🟢 ${g('ONLINE')}` : `🟡 ${g('CONNECTING')}`}`)
                        : [`*${g('COUNT')}* : 0 ${g('NUMBERS ADDED')}`]
                    ));
                    continue;
                }

                if (cmd === `${PREFIX}lockgc` || cmd === `${PREFIX}unlockgc`) {
                    if (!isGroup) { await this.sendInstant(chat, boxCard(`⚠️ 𝗚𝗥𝗢𝗨𝗣 𝗢𝗡𝗟𝗬 ⚠️`, [`*${g('USE IN')}* : ${g('GROUP CHAT')}`])); continue; }
                    try {
                        await this.sock.groupSettingUpdate(chat, cmd === `${PREFIX}lockgc` ? 'announcement' : 'not_announcement');
                        await this.sendInstant(chat, boxCard(cmd === `${PREFIX}lockgc` ? `🔒 𝗚𝗥𝗢𝗨𝗣 𝗟𝗢𝗖𝗞𝗘𝗗 🔒` : `🔓 𝗚𝗥𝗢𝗨𝗣 𝗨𝗡𝗟𝗢𝗖𝗞𝗘𝗗 🔓`, [`*${g('STATUS')}* : ${g('UPDATED')}`]));
                    } catch {
                        await this.sendInstant(chat, boxCard(`❌ 𝗣𝗘𝗥𝗠𝗜𝗦𝗦𝗜𝗢𝗡 𝗗𝗘𝗡𝗜𝗘𝗗 ❌`, [`*${g('NEED')}* : ${g('BOT GROUP ADMIN')}`]));
                    }
                    continue;
                }

                if (cmd.startsWith(`${PREFIX}promote`) || cmd.startsWith(`${PREFIX}demote`) || cmd.startsWith(`${PREFIX}mute`) || cmd.startsWith(`${PREFIX}kick`) || cmd.startsWith(`${PREFIX}remove`)) {
                    if (!isGroup) { await this.sendInstant(chat, boxCard(`⚠️ 𝗚𝗥𝗢𝗨𝗣 𝗢𝗡𝗟𝗬 ⚠️`, [`*${g('USE IN')}* : ${g('GROUP CHAT')}`])); continue; }
                    const arg = body.replace(new RegExp(`^\\${PREFIX}(promote|demote|mute|kick|remove)\\s*`, 'i'), '').trim();
                    const targets = getTargets(raw, content, arg);
                    if (!targets.length) { await this.sendInstant(chat, boxCard(`⚠️ 𝗧𝗔𝗥𝗚𝗘𝗧 𝗠𝗜𝗦𝗦𝗜𝗡𝗚 ⚠️`, [`*${g('USAGE')}* : ${g('TAG OR REPLY USER')}`])); continue; }
                    const act = cmd.startsWith(`${PREFIX}promote`) ? 'promote' : (cmd.startsWith(`${PREFIX}demote`) ? 'demote' : 'remove');
                    try {
                        await this.sock.groupParticipantsUpdate(chat, targets, act);
                        await this.sendInstant(chat, boxCard(`✅ 𝗔𝗖𝗧𝗜𝗢𝗡 𝗗𝗢𝗡𝗘 ✅`, [`*${g('ACTION')}* : ${g(act)}`]));
                    } catch {
                        await this.sendInstant(chat, boxCard(`❌ 𝗣𝗘𝗥𝗠𝗜𝗦𝗦𝗜𝗢𝗡 𝗗𝗘𝗡𝗜𝗘𝗗 ❌`, [`*${g('NEED')}* : ${g('BOT GROUP ADMIN')}`]));
                    }
                    continue;
                }

                if (cmd.startsWith(`${PREFIX}unmute`) || cmd.startsWith(`${PREFIX}add `)) {
                    if (!isGroup) { await this.sendInstant(chat, boxCard(`⚠️ 𝗚𝗥𝗢𝗨𝗣 𝗢𝗡𝗟𝗬 ⚠️`, [`*${g('USE IN')}* : ${g('GROUP CHAT')}`])); continue; }
                    const arg = body.replace(new RegExp(`^\\${PREFIX}(unmute|add)\\s*`, 'i'), '').trim();
                    const targets = getTargets(raw, content, arg);
                    if (!targets.length) { await this.sendInstant(chat, boxCard(`⚠️ 𝗡𝗨𝗠𝗕𝗘𝗥 𝗠𝗜𝗦𝗦𝗜𝗡𝗚 ⚠️`, [`*${g('USAGE')}* : ${PREFIX}add +919876543210`])); continue; }
                    try {
                        await this.sock.groupParticipantsUpdate(chat, targets, 'add');
                        await this.sendInstant(chat, boxCard(`➕ 𝗔𝗗𝗗𝗘𝗗 𝗕𝗔𝗖𝗞 ➕`, [`*${g('STATUS')}* : ${g('ADDED TO GC')}`]));
                    } catch {
                        await this.sendInstant(chat, boxCard(`❌ 𝗔𝗗𝗗 𝗙𝗔𝗜𝗟𝗘𝗗 ❌`, [`*${g('REASON')}* : ${g('PRIVACY OR ADMIN LIMIT')}`]));
                    }
                    continue;
                }

                if (cmd.startsWith(`${PREFIX}warn`) || cmd.startsWith(`${PREFIX}unwarn`)) {
                    if (!isGroup) { await this.sendInstant(chat, boxCard(`⚠️ 𝗚𝗥𝗢𝗨𝗣 𝗢𝗡𝗟𝗬 ⚠️`, [`*${g('USE IN')}* : ${g('GROUP CHAT')}`])); continue; }
                    const isUn = cmd.startsWith(`${PREFIX}unwarn`);
                    const arg = body.replace(new RegExp(`^\\${PREFIX}(unwarn|warn)\\s*`, 'i'), '').trim();
                    const targets = getTargets(raw, content, arg);
                    if (!targets.length) { await this.sendInstant(chat, boxCard(`⚠️ 𝗧𝗔𝗥𝗚𝗘𝗧 𝗠𝗜𝗦𝗦𝗜𝗡𝗚 ⚠️`, [`*${g('USAGE')}* : ${g('TAG OR REPLY USER')}`])); continue; }
                    const t = targets[0];
                    gcSettings.warns[chat] = gcSettings.warns[chat] || {};
                    if (isUn) {
                        delete gcSettings.warns[chat][t];
                        saveGcSettings();
                        await this.sendInstant(chat, boxCard(`✅ 𝗪𝗔𝗥𝗡𝗦 𝗖𝗟𝗘𝗔𝗥𝗘𝗗 ✅`, [`*${g('USER')}* : @${t.split('@')[0]}`]), [t]);
                    } else {
                        const cnt = (gcSettings.warns[chat][t] || 0) + 1;
                        gcSettings.warns[chat][t] = cnt;
                        saveGcSettings();
                        if (cnt >= MAX_WARNS_BEFORE_KICK) {
                            gcSettings.warns[chat][t] = 0;
                            saveGcSettings();
                            try {
                                await this.sock.groupParticipantsUpdate(chat, [t], 'remove');
                                await this.sendInstant(chat, boxCard(`👢 𝗠𝗔𝗫 𝗪𝗔𝗥𝗡 𝗞𝗜𝗖𝗞 👢`, [`*${g('USER')}* : @${t.split('@')[0]}`]), [t]);
                            } catch {
                                await this.sendInstant(chat, boxCard(`❌ 𝗞𝗜𝗖𝗞 𝗙𝗔𝗜𝗟𝗘𝗗 ❌`, [`*${g('USER')}* : @${t.split('@')[0]}`]), [t]);
                            }
                        } else {
                            await this.sendInstant(chat, boxCard(`⚠️ 𝗪𝗔𝗥𝗡𝗜𝗡𝗚 ⚠️`, [`*${g('USER')}* : @${t.split('@')[0]}`, `*${g('WARNS')}* : ${cnt}/${MAX_WARNS_BEFORE_KICK}`]), [t]);
                        }
                    }
                    continue;
                }

                if (cmd.startsWith(`${PREFIX}setname `) || cmd.startsWith(`${PREFIX}setdesc `)) {
                    if (!isGroup) { await this.sendInstant(chat, boxCard(`⚠️ 𝗚𝗥𝗢𝗨𝗣 𝗢𝗡𝗟𝗬 ⚠️`, [`*${g('USE IN')}* : ${g('GROUP CHAT')}`])); continue; }
                    const isName = cmd.startsWith(`${PREFIX}setname `);
                    const val = body.slice(PREFIX.length + 8).trim();
                    if (!val) continue;
                    try {
                        if (isName) await this.sock.groupUpdateSubject(chat, val);
                        else await this.sock.groupUpdateDescription(chat, val);
                        await this.sendInstant(chat, boxCard(`✅ 𝗨𝗣𝗗𝗔𝗧𝗘𝗗 ✅`, [`*${g('STATUS')}* : ${g('SAVED')}`]));
                    } catch {
                        await this.sendInstant(chat, boxCard(`❌ 𝗣𝗘𝗥𝗠𝗜𝗦𝗦𝗜𝗢𝗡 𝗗𝗘𝗡𝗜𝗘𝗗 ❌`, [`*${g('NEED')}* : ${g('BOT GROUP ADMIN')}`]));
                    }
                    continue;
                }

                if (cmd === `${PREFIX}antilink on` || cmd === `${PREFIX}antilink off` || cmd === `${PREFIX}welcome on` || cmd === `${PREFIX}welcome off`) {
                    if (!isGroup) { await this.sendInstant(chat, boxCard(`⚠️ 𝗚𝗥𝗢𝗨𝗣 𝗢𝗡𝗟𝗬 ⚠️`, [`*${g('USE IN')}* : ${g('GROUP CHAT')}`])); continue; }
                    const en = cmd.endsWith(' on');
                    if (cmd.startsWith(`${PREFIX}antilink`)) gcSettings.antiLink[chat] = en;
                    else gcSettings.welcome[chat] = en;
                    saveGcSettings();
                    await this.sendInstant(chat, boxCard(`🛡️ 𝗦𝗘𝗧𝗧𝗜𝗡𝗚 𝗨𝗣𝗗𝗔𝗧𝗘𝗗 🛡️`, [`*${g('MODE')}* : ${en ? `🟢 ${g('ENABLED')}` : `🔴 ${g('DISABLED')}`}`]));
                    continue;
                }

                if (cmd === `${PREFIX}groupinfo` || cmd === `${PREFIX}admins`) {
                    if (!isGroup) { await this.sendInstant(chat, boxCard(`⚠️ 𝗚𝗥𝗢𝗨𝗣 𝗢𝗡𝗟𝗬 ⚠️`, [`*${g('USE IN')}* : ${g('GROUP CHAT')}`])); continue; }
                    try {
                        const meta = await this.sock.groupMetadata(chat);
                        const adminList = (meta.participants || []).filter(p => p.admin === 'admin' || p.admin === 'superadmin');
                        const mentions = adminList.map(p => p.id);
                        if (cmd === `${PREFIX}admins`) {
                            await this.sendInstant(chat, boxCard(`👑 𝗔𝗗𝗠𝗜𝗡𝗦 (${mentions.length}) 👑`, mentions.length ? mentions.map(j => `@${j.split('@')[0]}`) : [g('NONE')]), mentions);
                        } else {
                            await this.sendInstant(chat, boxCard(`📌 𝗚𝗥𝗢𝗨𝗣 𝗜𝗡𝗙𝗢 📌`, [
                                `*${g('NAME')}*    : ${meta.subject}`,
                                `*${g('MEMBERS')}* : ${meta.participants?.length || 0}`,
                                `*${g('ADMINS')}*  : ${mentions.length}`
                            ]), mentions);
                        }
                    } catch {}
                    continue;
                }

                if (cmd === `${PREFIX}tagall` || cmd.startsWith(`${PREFIX}tagall `) || cmd === `${PREFIX}everyone` || cmd.startsWith(`${PREFIX}everyone `)) {
                    if (!isGroup) { await this.sendInstant(chat, boxCard(`⚠️ 𝗚𝗥𝗢𝗨𝗣 𝗢𝗡𝗟𝗬 ⚠️`, [`*${g('USE IN')}* : ${g('GROUP CHAT')}`])); continue; }
                    try {
                        const meta = await this.sock.groupMetadata(chat);
                        const members = (meta.participants || []).map(p => p.id).filter(Boolean);
                        const note = body.replace(new RegExp(`^\\${PREFIX}(tagall|everyone)\\s*`, 'i'), '').trim() || 'Attention!';
                        for (let i = 0; i < members.length; i += 20) {
                            if (runtimeState.botPaused || this.stopped) break;
                            const slice = members.slice(i, i + 20);
                            await this.sendInstant(chat, boxCard(`📣 𝗧𝗔𝗚 𝗔𝗟𝗟 📣`, [`*${g('NOTE')}* : ${note}`, slice.map(j => `@${j.split('@')[0]}`).join(' ')]), slice);
                            if (i + 20 < members.length) await delay(800);
                        }
                    } catch {}
                    continue;
                }

                if (cmd === `${PREFIX}flip`) {
                    await this.sendInstant(chat, boxCard(`🪙 𝗖𝗢𝗜𝗡 𝗙𝗟𝗜𝗣 🪙`, [`*${g('RESULT')}* : ${Math.random() < 0.5 ? g('HEADS') : g('TAILS')}`]));
                    continue;
                }

                if (cmd === `${PREFIX}roll`) {
                    await this.sendInstant(chat, boxCard(`🎲 𝗗𝗜𝗖𝗘 𝗥𝗢𝗟𝗟 🎲`, [`*${g('NUMBER')}* : *${Math.floor(Math.random() * 6) + 1}*`]));
                    continue;
                }

                if (cmd === `${PREFIX}rps` || cmd.startsWith(`${PREFIX}rps `)) {
                    const picks = ['rock', 'paper', 'scissors'];
                    await this.sendInstant(chat, boxCard(`🎮 𝗥𝗣𝗦 🎮`, [
                        `*${g('YOU')}* : ${g(body.slice(PREFIX.length + 3).trim().toLowerCase() || 'RANDOM')}`,
                        `*${g('BOT')}* : ${g(picks[Math.floor(Math.random() * picks.length)])}`
                    ]));
                    continue;
                }

                if (cmd === `${PREFIX}ancstop` || cmd === `${PREFIX}stoptxt`) {
                    this.stopLoops();
                    await this.sendInstant(chat, boxCard(`🛑 𝗟𝗢𝗢𝗣𝗦 𝗦𝗧𝗢𝗣𝗣𝗘𝗗 🛑`, [`*${g('STATUS')}* : ${g('ALL ACTIVE LOOPS HALTED')}`]));
                    continue;
                }

                if (cmd.startsWith('+ai ') || cmd.startsWith(`${PREFIX}ai `)) {
                    const q = body.slice(body.startsWith('+ai ') ? 4 : PREFIX.length + 3).trim();
                    if (!q) continue;
                    const ep = GLOBAL_EPOCH;
                    const ans = await generateAIResponse(q);
                    if (!runtimeState.botPaused && ep === GLOBAL_EPOCH) {
                        await this.sendInstant(chat, boxCard(`🧠 𝗦𝗠𝗪 𝗔𝗜 🧠`, [ans]));
                    }
                    continue;
                }

                if (cmd.startsWith(`${PREFIX}txt `)) {
                    const parts = body.slice(PREFIX.length + 4).trim().split(/\s+/);
                    const lastNum = Number(parts[parts.length - 1]);
                    let ms = DEFAULT_LOOP_MS;
                    let txt = parts.join(' ');
                    if (parts.length > 1 && Number.isFinite(lastNum) && lastNum > 0) {
                        ms = getSafeDelay(lastNum);
                        parts.pop();
                        txt = parts.join(' ');
                    }
                    if (txt) this.startTxtLoop(chat, txt, ms);
                    continue;
                }

                let matched = false;
                for (const [key, setName] of Object.entries(SET_KEYS)) {
                    if (cmd.startsWith(`${PREFIX}${key} `)) {
                        matched = true;
                        const rawArgs = body.slice(PREFIX.length + key.length + 1).trim();
                        if (!rawArgs || !isGroup) {
                            if (!isGroup) await this.sendInstant(chat, boxCard(`⚠️ 𝗚𝗥𝗢𝗨𝗣 𝗢𝗡𝗟𝗬 ⚠️`, [`*${g('USE IN')}* : ${g('GROUP CHAT')}`]));
                            break;
                        }
                        const parts = rawArgs.split(/\s+/);
                        const lastNum = Number(parts[parts.length - 1]);
                        let ms = getSafeDelay(timingMap[key] || DEFAULT_LOOP_MS);
                        let txt = rawArgs;
                        if (parts.length > 1 && Number.isFinite(lastNum) && lastNum > 0) {
                            ms = getSafeDelay(lastNum);
                            parts.pop();
                            txt = parts.join(' ');
                        }
                        if (!txt) break;
                        timingMap[key] = ms;
                        writeJson(PATH_TIMING, timingMap);
                        this.startNameLoop(chat, iFnt(txt), key, setName, ms);
                        break;
                    }
                }
                if (matched) continue;
            }

            if (!runtimeState.botPaused && isChatAutoReplyOn(this.digits, chat) && !isFromMe && body && !isCmd) {
                const ep = GLOBAL_EPOCH;
                const emo = pickReaction();
                this.sendQueue = this.sendQueue.then(async () => {
                    if (!this.stopped && !runtimeState.botPaused && this.sock && isChatAutoReplyOn(this.digits, chat)) {
                        await this.sock.sendMessage(chat, { react: { text: emo, key: raw.key } });
                    }
                }).catch(() => {});

                const rKey = `${chat}__${sender}`;
                const prev = this.lastReplyAt.get(rKey) || 0;
                if (Date.now() - prev >= AUTO_REPLY_COOLDOWN_MS) {
                    this.lastReplyAt.set(rKey, Date.now());
                    (async () => {
                        const rep = await generateChatReply(body);
                        if (rep && !runtimeState.botPaused && ep === GLOBAL_EPOCH && isChatAutoReplyOn(this.digits, chat) && !this.stopped) {
                            await this.sendQuoted(chat, rep, raw);
                        }
                    })().catch(() => {});
                }
            }
        }
    }

    startNameLoop(chat, txt, key, setName, ms) {
        const emojis = SETS[setName] || SETS.faces;
        const tid = `${chat}__nc_${key}`;
        const prev = this.nameLoops.get(tid);
        if (prev) prev.active = false;
        const obj = { active: true, epoch: (prev?.epoch || 0) + 1 };
        this.nameLoops.set(tid, obj);
        const globalEp = GLOBAL_EPOCH;

        let idx = 0;
        (async () => {
            while (!this.stopped && !runtimeState.botPaused && globalEp === GLOBAL_EPOCH && obj.active && this.nameLoops.get(tid) === obj) {
                if (this.sock) {
                    const e1 = emojis[idx % emojis.length];
                    const e2 = emojis[(idx + 3) % emojis.length];
                    idx += 1;
                    try { await this.sock.groupUpdateSubject(chat, `${e1} ⚡ ${txt} ⚡ ${e2}`); } catch {}
                }
                let elapsed = 0;
                while (elapsed < ms) {
                    if (this.stopped || runtimeState.botPaused || globalEp !== GLOBAL_EPOCH || !obj.active || this.nameLoops.get(tid) !== obj) return;
                    await delay(Math.min(120, ms - elapsed));
                    elapsed += 120;
                }
            }
        })();
        this.sendInstant(chat, loopStartLayout(key, `DELAY: ${ms}ms`)).catch(() => {});
    }

    startTxtLoop(chat, txt, ms) {
        const tid = `${chat}__txt`;
        const prev = this.txtLoops.get(tid);
        if (prev) prev.active = false;
        const obj = { active: true, epoch: (prev?.epoch || 0) + 1 };
        this.txtLoops.set(tid, obj);
        const globalEp = GLOBAL_EPOCH;

        (async () => {
            while (!this.stopped && !runtimeState.botPaused && globalEp === GLOBAL_EPOCH && obj.active && this.txtLoops.get(tid) === obj) {
                if (this.sock) {
                    try {
                        const sent = await this.sock.sendMessage(chat, { text: txt });
                        if (sent?.key?.id) this.sentIds.add(sent.key.id);
                    } catch {}
                }
                let elapsed = 0;
                while (elapsed < ms) {
                    if (this.stopped || runtimeState.botPaused || globalEp !== GLOBAL_EPOCH || !obj.active || this.txtLoops.get(tid) !== obj) return;
                    await delay(Math.min(120, ms - elapsed));
                    elapsed += 120;
                }
            }
        })();
        this.sendInstant(chat, loopStartLayout('text loop', `DELAY: ${ms}ms`)).catch(() => {});
    }

    async sendInstant(jid, text, mentions = undefined) {
        if (this.stopped || !this.sock) return;
        try {
            const payload = mentions ? { text, mentions } : { text };
            const sent = await this.sock.sendMessage(jid, payload);
            if (sent?.key?.id) this.sentIds.add(sent.key.id);
        } catch {}
    }

    async sendQuoted(jid, text, quotedMsg) {
        if (this.stopped || !this.sock) return;
        this.sendQueue = this.sendQueue.then(async () => {
            try {
                const sent = await this.sock.sendMessage(jid, { text }, { quoted: quotedMsg });
                if (sent?.key?.id) this.sentIds.add(sent.key.id);
            } catch {}
            await delay(90);
        }).catch(() => {});
        return this.sendQueue;
    }
}
// =========================================================================

// =========================================================================
// 4. HUB, TELEGRAM INLINE MESSAGE BUTTONS & SERVER
// =========================================================================
class BotHub {
    constructor() {
        this.sessions = new Map();
        this.tg = null;
        this.subscribers = new Set(TELEGRAM_ALLOWED_IDS);
    }

    onlineCount() {
        return [...this.sessions.values()].filter(s => !s.stopped && s.online).length;
    }

    saveList() {
        writeJson(PATH_BOTS, { numbers: [...this.sessions.keys()] });
    }

    async notifyTg(chatId, text) {
        if (!this.tg) return;
        const targets = chatId ? [String(chatId)] : [...this.subscribers];
        for (const id of targets) {
            try { await this.tg.sendMessage(id, text, { parse_mode: 'Markdown' }); } catch {}
        }
    }

    async addSession(digits, tgChatId = null, requesterJid = null) {
        const prev = this.sessions.get(digits);
        if (prev) await prev.destroy(true);

        const s = new WhatsAppSession(digits, this, tgChatId, requesterJid);
        this.sessions.set(digits, s);
        this.saveList();
        await s.start(true);
    }

    async removeSession(digits) {
        const s = this.sessions.get(digits);
        if (!s) return false;
        await s.destroy(true);
        this.sessions.delete(digits);
        this.saveList();
        return true;
    }

    async clearAllSessions() {
        for (const s of this.sessions.values()) await s.destroy(true);
        this.sessions.clear();
        this.saveList();
    }

    pauseAll() {
        GLOBAL_EPOCH += 1;
        runtimeState.botPaused = true;
        runtimeState.autoReplyChats = {};
        saveRuntimeState();
        for (const s of this.sessions.values()) s.stopLoops();
    }

    resumeAll() {
        GLOBAL_EPOCH += 1;
        runtimeState.botPaused = false;
        saveRuntimeState();
    }

    async bootExisting() {
        this.resumeAll();
        const saved = readJson(PATH_BOTS, { numbers: [] });
        const list = Array.isArray(saved.numbers) ? saved.numbers : [];
        if (CONFIGURED_BOT_NUMBER && !list.includes(CONFIGURED_BOT_NUMBER)) {
            list.unshift(CONFIGURED_BOT_NUMBER);
        }
        const unique = [...new Set(list.map(x => String(x).replace(/\D/g, '')).filter(Boolean))];
        for (const d of unique) {
            const s = new WhatsAppSession(d, this, null, null);
            this.sessions.set(d, s);
            s.start(false).catch(() => {});
            await delay(400);
        }
    }
}

const hub = new BotHub();

function buildTgButtons() {
    return {
        reply_markup: {
            inline_keyboard: [
                [
                    { text: `➕ ${bFnt('ADD NUMBER')}`, callback_data: 'btn_add' },
                    { text: `📱 ${bFnt('ACTIVE BOTS')}`, callback_data: 'btn_bots' }
                ],
                [
                    { text: `▶️ ${bFnt('START ENGINE')}`, callback_data: 'btn_start' },
                    { text: `🛑 ${bFnt('KILL ALL')}`, callback_data: 'btn_kill' }
                ],
                [
                    { text: `🤖 ${bFnt('AI REPLY ALL ON')}`, callback_data: 'btn_ar_on' },
                    { text: `⛔ ${bFnt('AI REPLY ALL OFF')}`, callback_data: 'btn_ar_off' }
                ],
                [
                    { text: `⏹️ ${bFnt('STOP LOOPS')}`, callback_data: 'btn_stoploops' },
                    { text: `📊 ${bFnt('STATUS')}`, callback_data: 'btn_status' }
                ],
                [
                    { text: `🗑️ ${bFnt('CLEAR SESSIONS')}`, callback_data: 'btn_clear' }
                ]
            ]
        }
    };
}

function setupTelegram() {
    if (!TELEGRAM_BOT_TOKEN) return;
    const tg = new TelegramBot(TELEGRAM_BOT_TOKEN, {
        polling: { interval: 1000, autoStart: true, params: { timeout: 15 } }
    });
    hub.tg = tg;

    tg.on('polling_error', (e) => {
        if (!String(e?.message || e).includes('409')) console.log('[TG POLL]', e?.message || e);
    });

    const awaitingNum = new Set();

    const allowed = (msgOrQ) => {
        const uid = String(msgOrQ.from?.id || '');
        return !TELEGRAM_ALLOWED_IDS.length || TELEGRAM_ALLOWED_IDS.includes(uid);
    };

    const sendPanel = async (chatId) => {
        const text =
            `🎀 *${bFnt('SMW CONTROL PANEL')}* 🚩\n` +
            `━━━━━━━━━━━━━━━━━━━━\n` +
            `▸ *${g('ENGINE')}*  : ${runtimeState.botPaused ? `⏸️ *${g('PAUSED')}*` : `🟢 *${g('LIVE')}*`}\n` +
            `▸ *${g('ONLINE')}*  : *${hub.onlineCount()}/${hub.sessions.size}*\n` +
            `▸ *${g('AI KEYS')}* : *${gemini.count()}*\n` +
            `━━━━━━━━━━━━━━━━━━━━\n` +
            `_${g('SEND NUMBER WITH + AND COUNTRY CODE (E.G. +919876543210)')}_`;
        await tg.sendMessage(chatId, text, { parse_mode: 'Markdown', ...buildTgButtons() });
    };

    tg.onText(/\/(start|menu)/, async (msg) => {
        if (!allowed(msg)) return;
        hub.subscribers.add(String(msg.chat.id));
        awaitingNum.delete(msg.chat.id);
        await sendPanel(msg.chat.id);
    });

    tg.on('callback_query', async (q) => {
        if (!allowed(q)) return;
        const chatId = q.message?.chat?.id;
        if (!chatId) return;
        hub.subscribers.add(String(chatId));
        await tg.answerCallbackQuery(q.id).catch(() => {});

        if (q.data === 'btn_add') {
            awaitingNum.add(chatId);
            await tg.sendMessage(chatId, `📲 *Send number with + & country code:*\nExample: \`+919876543210\` or \`+14155552671\``, { parse_mode: 'Markdown' });
        } else if (q.data === 'btn_bots') {
            const list = [...hub.sessions.values()];
            const lines = list.length
                ? list.map((s, i) => `${i + 1}. \`+${s.digits}\` ➔ ${s.online ? '🟢 *ONLINE*' : '🟡 *CONNECTING*'}`)
                : ['No bots connected.'];
            await tg.sendMessage(chatId, `📱 *CONNECTED BOTS (${list.length})*\n━━━━━━━━━━━━━━━━━━━━\n${lines.join('\n')}`, { parse_mode: 'Markdown', ...buildTgButtons() });
        } else if (q.data === 'btn_start') {
            hub.resumeAll();
            await sendPanel(chatId);
        } else if (q.data === 'btn_kill') {
            hub.pauseAll();
            await sendPanel(chatId);
        } else if (q.data === 'btn_ar_on') {
            hub.resumeAll();
            for (const s of hub.sessions.values()) {
                if (s.self) setChatAutoReply(s.digits, s.self, true);
            }
            await tg.sendMessage(chatId, `🤖 *Auto-reply enabled for active bot sessions.*`, { parse_mode: 'Markdown', ...buildTgButtons() });
        } else if (q.data === 'btn_ar_off') {
            runtimeState.autoReplyChats = {};
            saveRuntimeState();
            await tg.sendMessage(chatId, `⛔ *Auto-reply turned OFF across chats.*`, { parse_mode: 'Markdown', ...buildTgButtons() });
        } else if (q.data === 'btn_stoploops') {
            for (const s of hub.sessions.values()) s.stopLoops();
            await tg.sendMessage(chatId, `⏹️ *All name & text loops stopped.*`, { parse_mode: 'Markdown', ...buildTgButtons() });
        } else if (q.data === 'btn_status') {
            await sendPanel(chatId);
        } else if (q.data === 'btn_clear') {
            await hub.clearAllSessions();
            await tg.sendMessage(chatId, `🗑️ *All sessions cleared.*`, { parse_mode: 'Markdown', ...buildTgButtons() });
        }
    });

    tg.on('message', async (msg) => {
        if (!allowed(msg)) return;
        if (!msg.text || msg.text.startsWith('/')) return;
        const chatId = msg.chat.id;
        hub.subscribers.add(String(chatId));

        if (awaitingNum.has(chatId) || msg.text.trim().startsWith('+')) {
            awaitingNum.delete(chatId);
            const digits = parsePlusPhone(msg.text);
            if (!digits) {
                await tg.sendMessage(chatId, `⚠️ Use valid format with *+* and country code, e.g. \`+919876543210\``, { parse_mode: 'Markdown', ...buildTgButtons() });
                return;
            }
            await tg.sendMessage(chatId, `⏳ *Pairing* \`+${digits}\`...`, { parse_mode: 'Markdown' });
            hub.addSession(digits, chatId, null).catch(() => {});
        }
    });
}

const app = express();
app.get('/health', (_req, res) => {
    res.status(200).json({ ok: true, paused: runtimeState.botPaused, online: hub.onlineCount(), total: hub.sessions.size });
});

setInterval(async () => {
    try {
        const url = process.env.RENDER_EXTERNAL_URL
            ? `${process.env.RENDER_EXTERNAL_URL.replace(/\/+$/, '')}/health`
            : `http://127.0.0.1:${PORT}/health`;
        await fetch(url);
    } catch {}
}, PING_MINUTES * 60 * 1000);

process.on('uncaughtException', (e) => console.log('[UNCAUGHT]', e?.message || e));
process.on('unhandledRejection', (e) => console.log('[REJECTION]', e?.message || e));

app.listen(PORT, async () => {
    console.log(`[SMW ENGINE] Live on port ${PORT}`);
    setupTelegram();
    await hub.bootExisting();
});
