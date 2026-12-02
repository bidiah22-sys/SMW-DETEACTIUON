import makeWASocket, { useMultiFileAuthState, DisconnectReason, delay, fetchLatestBaileysVersion } from '@whiskeysockets/baileys';
import pino from 'pino';
import fs from 'fs';
import express from 'express';
import TelegramBot from 'node-telegram-bot-api';

const PORT = process.env.PORT || 3000;
const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "9098506215:AAFsHvtt0VpniPVYfhM-SbcpnTFHa0gNeOw";
const DIR = './sessions';
fs.mkdirSync(DIR, { recursive: true });

const bots = new Map();
let cachedVer = null;

const getVer = async () => {
  if (cachedVer) return cachedVer;
  try {
    const r = await Promise.race([fetchLatestBaileysVersion(), new Promise((_, j) => setTimeout(() => j(), 2000))]);
    if (r?.version) cachedVer = r.version;
  } catch {}
  return cachedVer || [2, 3000, 1015901307];
};

const parsePhone = (s) => {
  const m = String(s || '').trim().replace(/[\s-]/g, '').match(/^\+([1-9]\d{7,14})$/);
  return m ? m[1] : null;
};

const wipe = (p) => { try { fs.rmSync(p, { recursive: true, force: true }); } catch {} };

async function startWA(digits, tg, chatId, fresh = false) {
  const authPath = `${DIR}/wa_${digits}`;
  const old = bots.get(digits);
  if (old?.sock) { try { old.sock.ev.removeAllListeners(); old.sock.end(); } catch {} }
  if (fresh) wipe(authPath);
  fs.mkdirSync(authPath, { recursive: true });

  const { state, saveCreds } = await useMultiFileAuthState(authPath);
  const st = old || { digits, online: false, asked: false, sock: null };
  bots.set(digits, st);

  const sock = makeWASocket({
    version: await getVer(),
    auth: state,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    browser: ['Mac OS', 'Chrome', '121.0.6167.140'],
    connectTimeoutMs: 60000,
    keepAliveIntervalMs: 20000,
    syncFullHistory: false,
    markOnlineOnConnect: false
  });
  st.sock = sock;

  sock.ev.on('creds.update', () => saveCreds().catch(() => {}));

  sock.ev.on('connection.update', async ({ connection, lastDisconnect }) => {
    if (st.sock !== sock) return;
    if (connection === 'open') {
      st.online = true;
      await saveCreds().catch(() => {});
      console.log(`[ONLINE] +${digits}`);
      await tg.sendMessage(chatId, `✅ *ONLINE:* \`+${digits}\` connected!`).catch(() => {});
    } else if (connection === 'close') {
      st.online = false;
      const code = lastDisconnect?.error?.output?.statusCode;
      console.log(`[CLOSE] +${digits} code=${code}`);
      if (code === DisconnectReason.loggedOut) {
        wipe(authPath);
        bots.delete(digits);
        await tg.sendMessage(chatId, `❌ *LOGGED OUT:* \`+${digits}\``).catch(() => {});
        return;
      }
      setTimeout(() => startWA(digits, tg, chatId, false), 1200);
    }
  });

  if (!state.creds.registered && (!st.asked || fresh)) {
    st.asked = true;
    await delay(1200);
    try {
      const code = await sock.requestPairingCode(digits);
      const fmt = code.match(/.{1,4}/g)?.join('-') || code;
      console.log(`[PAIR CODE] +${digits} => ${fmt}`);
      await tg.sendMessage(
        chatId,
        `🔑 *Code for* \`+${digits}\`: \`${fmt}\`\nWhatsApp > Linked Devices > Link with phone number > Enter code.`
      ).catch(() => {});
    } catch (e) {
      await tg.sendMessage(chatId, `❌ *Code failed for* \`+${digits}\`: ${e.message}`).catch(() => {});
    }
  }
}

const tg = new TelegramBot(TG_TOKEN, { polling: { interval: 1000, autoStart: true } });
tg.on('polling_error', (e) => { if (!String(e?.message).includes('409')) console.log('[TG]', e.message); });

tg.onText(/\/start/, (m) => {
  tg.sendMessage(m.chat.id, `⚡ *Fast Trial Login*\nSend any number with *+* and country code:\n• \`+919876543210\`\n• \`+14155552671\``, { parse_mode: 'Markdown' });
});

tg.on('message', async (m) => {
  if (!m.text || m.text.startsWith('/')) return;
  const digits = parsePhone(m.text);
  if (!digits) {
    if (m.text.trim().startsWith('+')) {
      await tg.sendMessage(m.chat.id, `⚠️ Use valid format like \`+919876543210\` or \`+14155552671\``, { parse_mode: 'Markdown' });
    }
    return;
  }
  await tg.sendMessage(m.chat.id, `⏳ Pairing \`+${digits}\`...`, { parse_mode: 'Markdown' });
  startWA(digits, tg, m.chat.id, true).catch(() => {});
});

const app = express();
app.get('/health', (_req, res) => res.json({ ok: true, count: bots.size }));
app.listen(PORT, () => console.log(`[FAST TRIAL] Port ${PORT}`));
