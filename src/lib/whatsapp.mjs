import { mkdir } from 'node:fs/promises';
import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import { findDifferentWebVersion, readAcceptedWebVersion, rememberWebVersion } from './wa-web-version.mjs';

const logger = pino({ level: process.env.BAILEYS_LOG_LEVEL || 'silent' });

// libsignal logs complete session objects directly through console.info/warn,
// including ephemeral private keys. Filter only those known messages so they
// never reach local or GitHub Actions logs.
const signalLogFilter = Symbol.for('radar-consorcios.signal-log-filter');
if (!globalThis[signalLogFilter]) {
  const suppressedPrefixes = ['Closing session:', 'Closing open session in favor of'];
  for (const method of ['info', 'warn']) {
    const original = console[method];
    console[method] = (...args) => {
      const first = args[0];
      if (typeof first === 'string' && suppressedPrefixes.some((prefix) => first.startsWith(prefix))) {
        return;
      }
      original.apply(console, args);
    };
  }
  globalThis[signalLogFilter] = true;
}

async function connectOnce({ authDir, onQr, timeoutMs, webVersion }) {
  await mkdir(authDir, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const version = webVersion ?? (await fetchLatestBaileysVersion({ timeout: 8000 })).version;
  const socket = makeWASocket({
    version,
    // Cache recomendado pelo Baileys: reduz leituras repetidas das chaves
    // Signal durante o curto período em que o Actions permanece conectado.
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
    logger,
    printQRInTerminal: false,
    syncFullHistory: false,
    markOnlineOnConnect: false,
    generateHighQualityLinkPreview: false,
    browser: ['Radar de Consórcios', 'Chrome', '1.0.0'],
  });
  socket.ev.on('creds.update', saveCreds);

  try { await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Tempo esgotado ao conectar ao WhatsApp.')), timeoutMs);
    socket.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
      if (qr && onQr) await onQr(qr);
      if (connection === 'open') {
        clearTimeout(timer);
        resolve();
      }
      if (connection === 'close') {
        clearTimeout(timer);
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const loggedOut = statusCode === DisconnectReason.loggedOut;
        const error = new Error(
          loggedOut
            ? 'A sessão do WhatsApp foi desconectada. Faça o pareamento novamente.'
            : `Conexão do WhatsApp encerrada antes de abrir (código ${statusCode || 'desconhecido'}).`,
        );
        error.statusCode = statusCode;
        reject(error);
      }
    });
  }); } catch (error) {
    socket.end(error);
    error.webVersion = version;
    throw error;
  }

  await rememberWebVersion(authDir, version);
  return socket;
}

export async function connectWhatsApp({ authDir, onQr, timeoutMs = 70_000 }) {
  const transientCodes = new Set([
    DisconnectReason.connectionClosed,
    DisconnectReason.connectionLost,
    DisconnectReason.restartRequired,
    DisconnectReason.timedOut,
    DisconnectReason.unavailableService,
  ]);
  let webVersion = await readAcceptedWebVersion(authDir);
  let refreshedAfter405 = false;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await connectOnce({ authDir, onQr, timeoutMs, webVersion });
    } catch (error) {
      if (attempt < 3 && error.statusCode === 405 && !refreshedAfter405) {
        refreshedAfter405 = true;
        const alternate = await findDifferentWebVersion(error.webVersion ?? webVersion,
          () => fetchLatestWaWebVersion({ timeout: 8000 }), () => fetchLatestBaileysVersion({ timeout: 8000 }));
        if (alternate) {
          webVersion = alternate;
          console.log('Versão do WhatsApp Web atualizada após recusa da conexão.');
          continue;
        }
      }
      if (!transientCodes.has(error.statusCode) || attempt === 3) throw error;
      console.log(`WhatsApp indisponível temporariamente; reconexão ${attempt}/3...`);
      await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
    }
  }
  throw new Error('Não foi possível conectar ao WhatsApp após três tentativas.');
}

export function validateGroupId(groupId) {
  if (!/^\d+(?:-\d+)?@g\.us$/.test(groupId)) {
    throw new Error('WHATSAPP_GROUP_ID inválido. Execute npm run pair para listar os grupos.');
  }
}

export async function sendMessages({ authDir, groupId, messages, delayMs = 5000, onSent,
  expectedGroupName='',connectImpl=connectWhatsApp, beforeSend }) {
  validateGroupId(groupId);
  const socket = await connectImpl({ authDir });
  const sent = [];
  try {
    if(expectedGroupName){
      const group=await socket.groupMetadata(groupId);
      if(group.subject?.normalize('NFC').trim()!==expectedGroupName.normalize('NFC').trim())
        throw new Error('Nome do grupo difere do destino autorizado; nenhuma mensagem enviada.');
      console.log(`Destino conferido: ${group.subject}`);
    }
    for (const message of messages) {
      if (beforeSend && !(await beforeSend(message))) continue;
      await socket.sendMessage(groupId, { text: message.text }, message.messageId ? { messageId: message.messageId } : {});
      sent.push(message);
      if (onSent) await onSent(message);
      if (delayMs > 0 && sent.length < messages.length) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  } finally {
    socket.end(new Error('Execução do radar concluída.'));
  }
  return sent;
}
