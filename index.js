const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const qrcode = require('qrcode');
const pino = require('pino');
const fs = require('fs');
const path = require('path');

// Baileys
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} = require('@whiskeysockets/baileys');

const PORT = process.env.PORT || 3008;
const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' },
  maxHttpBufferSize: 1e8 // Permite archivos de hasta 100MB por socket
});

app.use(cors());
app.disable('x-powered-by'); // CWE-200: Hide server technology fingerprint
app.use(express.json({ limit: '100mb' }));
app.use(express.urlencoded({ extended: true, limit: '100mb' }));
app.use(express.static(__dirname));

const logger = pino({ level: 'silent' });

// ─── Store persistente en disco ──────────────────────────────────────────────
let currentNumber = null;

function getStoreFile() {
  return currentNumber 
    ? path.join(__dirname, `.baileys_messages_${currentNumber}.json`)
    : path.join(__dirname, '.baileys_messages.json');
}

function loadStore() {
  const file = getStoreFile();
  try {
    if (fs.existsSync(file)) {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      // Convertir arrays de vuelta a Maps
      const result = {};
      for (const [jid, msgs] of Object.entries(raw)) {
        result[jid] = new Map(msgs);
      }
      console.log(`[ALEJO] Store cargado (${currentNumber || 'default'}):`, Object.keys(result).length, 'chats');
      return result;
    }
  } catch(e) { console.log('[ALEJO] Store corrupto, iniciando vacío'); }
  return {};
}

let saveTimer = null;
function saveStore() {
  // Debounce: esperar 2s sin cambios antes de guardar
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const file = getStoreFile();
    const obj = {};
    for (const [jid, map] of Object.entries(msgStore)) {
      obj[jid] = Array.from(map.entries());
    }
    fs.writeFile(file, JSON.stringify(obj), (err) => {
      if (err) console.error('[ALEJO] Error guardando store:', err.message);
    });
  }, 2000);
}

// Almacenamiento de mensajes (persistente)
let msgStore = loadStore();

function storeMsgs(jid, messages) {
  if (!msgStore[jid]) msgStore[jid] = new Map();
  let added = 0;
  messages.forEach(m => {
    if (m.key?.id && !msgStore[jid].has(m.key.id)) {
      msgStore[jid].set(m.key.id, m);
      added++;
    }
  });
  if (added > 0) saveStore(); // Guardar en disco solo si hubo cambios
}

const AUTH_DIR = path.join(__dirname, '.baileys_auth_alejo');

function clearAuthFiles() {
  try {
    if (fs.existsSync(AUTH_DIR)) {
      fs.readdirSync(AUTH_DIR).forEach(f => fs.rmSync(path.join(AUTH_DIR, f)));
      console.log('[ALEJO] Archivos de sesión eliminados');
    }
    // Vaciar memoria y borrar archivo del historial para no mezclar si inician con otro número
    Object.keys(msgStore).forEach(k => delete msgStore[k]);
    Object.keys(phoneToJid).forEach(k => delete phoneToJid[k]);
    const file = getStoreFile();
    if (fs.existsSync(file)) {
      fs.unlinkSync(file);
      console.log('[ALEJO] Archivo de historial local reseteado');
    }
    currentNumber = null;
  } catch(e) { console.error('[ALEJO] Error borrando sesión/historial:', e.message); }
}

let sock = null;
let isReady = false;
let lastQR = null;
let isInitializing = false;

// Mapa global: teléfono (solo dígitos) → JID real
const phoneToJid = {};

function buildPhoneMap() {
  // 1) Leer todos los lid-mapping-*.json del directorio de auth
  try {
    if (fs.existsSync(AUTH_DIR)) {
      fs.readdirSync(AUTH_DIR)
        .filter(f => f.startsWith('lid-mapping-'))
        .forEach(f => {
          const phone = f.replace('lid-mapping-', '').replace('.json', '');
          const lid = JSON.parse(fs.readFileSync(path.join(AUTH_DIR, f), 'utf8'));
          phoneToJid[phone] = `${lid}@lid`;
        });
    }
  } catch(e) { console.error('[ALEJO] Error leyendo lid-mappings:', e.message); }

  // 2) Los JIDs @s.whatsapp.net ya tienen el número directamente
  Object.keys(msgStore).forEach(jid => {
    if (jid.endsWith('@s.whatsapp.net')) {
      const phone = jid.split('@')[0];
      if (!phoneToJid[phone]) phoneToJid[phone] = jid;
    }
  });

  console.log('[ALEJO] Mapa de números:', Object.keys(phoneToJid).length, 'entradas');
}

// Extrae el texto de un mensaje de forma robusta (soporta efímeros, pies de foto, etc)
function getMessageText(m) {
  if (!m.message) return '';
  const content = m.message;
  const unwrapped = content.ephemeralMessage?.message || 
                    content.viewOnceMessage?.message || 
                    content.viewOnceMessageV2?.message || 
                    content;
                    
  if (unwrapped.conversation) return unwrapped.conversation;
  if (unwrapped.extendedTextMessage?.text) return unwrapped.extendedTextMessage.text;
  if (unwrapped.imageMessage?.caption) return `[Imagen] ${unwrapped.imageMessage.caption}`;
  if (unwrapped.videoMessage?.caption) return `[Video] ${unwrapped.videoMessage.caption}`;
  if (unwrapped.documentMessage) return `[Documento: ${unwrapped.documentMessage.fileName || ''}]`;
  if (unwrapped.audioMessage) return '[Audio]';
  if (unwrapped.stickerMessage) return '[Sticker]';
  if (unwrapped.imageMessage) return '[Imagen]';
  if (unwrapped.videoMessage) return '[Video]';
  return '';
}

async function initWhatsApp() {
  if (isInitializing) return;
  isInitializing = true;

  try {
    const { state, saveCreds } = await useMultiFileAuthState('./.baileys_auth_alejo');

    const meId = state.creds?.me?.id;
    if (meId) {
      const myNumberPre = meId.split(':')[0];
      if (myNumberPre && myNumberPre !== currentNumber) {
          currentNumber = myNumberPre;
          msgStore = loadStore(); // Cargar el store específico del número
      }
    }

    if (sock) {
      sock.ev.removeAllListeners();
      try { sock.ws.close(); } catch (e) {}
    }

    console.log('[ALEJO] Obteniendo versión de WhatsApp Web...');
    const { version } = await fetchLatestBaileysVersion();
    console.log('[ALEJO] Versión WA:', version.join('.'));

    sock = makeWASocket({
      version,
      auth: state,
      logger,
      printQRInTerminal: false,
      browser: ['Ubuntu', 'Chrome', '120.0.0'],
      syncFullHistory: true,
    });

    sock.ev.on('creds.update', saveCreds);

    // Guardar mensajes nuevos en el store manual
    sock.ev.on('messages.upsert', ({ messages }) => {
      messages.forEach(m => {
        if (m.key?.remoteJid) storeMsgs(m.key.remoteJid, [m]);
      });
    });

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;
      console.log('[ALEJO] Update:', JSON.stringify({ connection, qr: qr ? 'QR_GENERADO' : undefined, error: lastDisconnect?.error?.message }));

      if (qr) {
        console.log('[ALEJO] QR recibido');
        lastQR = await qrcode.toDataURL(qr);
        isReady = false;
        io.emit('qr', lastQR);
      }

      if (connection === 'open') {
        const myNumber = sock.user?.id?.split(':')[0] || 'desconocido';
        if (myNumber !== 'desconocido' && myNumber !== currentNumber) {
           currentNumber = myNumber;
           msgStore = loadStore(); // Asegurar que cargamos el store correcto
        }
        console.log('[ALEJO] WhatsApp Listo | Tu número:', myNumber);
        isReady = true;
        lastQR = null;
        buildPhoneMap(); // Construir mapa de números al conectar
        io.emit('ready');
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const errorMsg = lastDisconnect?.error?.message || 'sin error';
        const isLoggedOut = statusCode === DisconnectReason.loggedOut;
        console.log(`[ALEJO] Desconectado. Código: ${statusCode} | Error: ${errorMsg}`);
        isReady = false;
        isInitializing = false;
        io.emit('disconnected');
        if (isLoggedOut) clearAuthFiles();
        setTimeout(initWhatsApp, isLoggedOut ? 1500 : 5000);
      }
    });

    // Guardar mensajes del historial cuando WhatsApp sincroniza
    sock.ev.on('messaging-history.set', ({ messages, chats, contacts, isLatest }) => {
      try {
        console.log(`[ALEJO] Historia recibida: ${messages.length} mensajes | Chats: ${chats?.length || 0} | Último: ${isLatest}`);
        messages.forEach(msg => {
          if (msg.key?.remoteJid) storeMsgs(msg.key.remoteJid, [msg]);
        });
        if (chats) {
           chats.forEach(c => {
             if (c.id && !msgStore[c.id]) msgStore[c.id] = new Map();
           });
        }
      } catch(e) {
        console.error('[ALEJO] Error en history set:', e.message);
      }
    });

    // Sincronización en segundo plano (mensajes más antiguos)
    sock.ev.on('history-sync.update', (sync) => {
      // Baileys procesa esto internamente si se usa fullSync, 
      // pero aquí nos aseguramos de capturar si hay mensajes nuevos.
      if (sync.messages) {
        console.log(`[ALEJO] Sincronización de fondo: ${sync.messages.length} mensajes nuevos`);
        sync.messages.forEach(m => {
          if (m.key?.remoteJid) storeMsgs(m.key.remoteJid, [m]);
        });
      }
    });

  } catch (e) {
    console.error('[ALEJO] Error iniciando:', e.message);
  } finally {
    isInitializing = false;
  }
}

// Handler global para no crashear el proceso
process.on('uncaughtException', (e) => console.error('[ALEJO] Error no capturado:', e.message));
process.on('unhandledRejection', (e) => console.error('[ALEJO] Promesa rechazada:', e?.message || e));

// ─── Socket.io ───────────────────────────────────────────────────────────────
io.on('connection', (socket) => {
  console.log('[SOCKET] Cliente conectado a Lite');
  if (isReady) socket.emit('ready');
  else if (lastQR) socket.emit('qr', lastQR);

  // Envío masivo
  socket.on('start-bulk', async ({ recipients, messageTemplate, media }) => {
    if (!isReady) return socket.emit('error', 'WhatsApp no está listo');
    console.log(`[ALEJO] Iniciando envío masivo a ${recipients.length} números`);

    for (let i = 0; i < recipients.length; i++) {
        const r = recipients[i];
        const cleaned = r.number.replace(/\D/g, '');
        console.log(`[ALEJO] Intentando enviar a: ${cleaned} (${i+1}/${recipients.length})`);
        
        // Emitir un estado "procesando" inicial para que la UI no se vea pillada
        io.emit('bulk-status', { index: i, total: recipients.length, number: cleaned, status: 'procesando' });

        try {
            const [result] = await sock.onWhatsApp(cleaned);
            if (result?.exists) {
                const jid = result.jid;
                const text = messageTemplate.replace(/{{nombre}}/g, r.name || 'Cliente');

                // Simular comportamiento humano para evitar bloqueos silenciosos de Meta
                await sock.presenceSubscribe(jid);
                await new Promise(res => setTimeout(res, 500));
                await sock.sendPresenceUpdate('composing', jid);
                await new Promise(res => setTimeout(res, 2000)); // 2 segs "escribiendo..."

                const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout enviando')), 15000));
                
                let sendPromise;
                if (media?.data) {
                    const fs = require('fs');
                    const path = require('path');
                    const tempPath = path.join(__dirname, 'temp_media_' + Date.now() + (media.mimetype?.includes('png') ? '.png' : '.jpg'));
                    
                    const buffer = Buffer.from(media.data, 'base64');
                    fs.writeFileSync(tempPath, buffer);

                    try {
                        sendPromise = sock.sendMessage(jid, {
                            image: { url: tempPath },
                            caption: text,
                            mimetype: media.mimetype || 'image/jpeg',
                        });
                        
                        console.log(`[ALEJO] Despachando mensaje con imagen a ${jid}...`);
                        await Promise.race([sendPromise, timeoutPromise]);
                    } finally {
                        // Limpiar el archivo temporal
                        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
                    }
                } else {
                    sendPromise = sock.sendMessage(jid, { text });
                    console.log(`[ALEJO] Despachando mensaje de texto a ${jid}...`);
                    await Promise.race([sendPromise, timeoutPromise]);
                }

                await sock.sendPresenceUpdate('paused', jid); // Dejar de escribir
                
                console.log(`[ALEJO] Mensaje enviado OK a ${jid}`);
                io.emit('bulk-status', { index: i, total: recipients.length, number: cleaned, status: 'sent' });
            } else {
                console.log(`[ALEJO] El número ${cleaned} no existe en WhatsApp`);
                io.emit('bulk-status', { index: i, total: recipients.length, number: cleaned, status: 'not_found' });
            }
        } catch (e) {
            console.error('[ALEJO] Error enviando a', cleaned, e.message);
            io.emit('bulk-status', { index: i, total: recipients.length, number: cleaned, status: 'error' });
        }
        await new Promise(res => setTimeout(res, 2000));
    }
    console.log('[ALEJO] Envío masivo completado.');
    io.emit('bulk-complete');
  });

  // Logout: el evento connection.close se encarga de limpiar y reiniciar
  socket.on('logout', async () => {
    console.log('[ALEJO] Cerrando sesión...');
    isInitializing = false;
    try { await sock.logout(); } catch (e) {}
  });
});

// Lista de todos los chats disponibles en el store
app.get('/api/chats', (req, res) => {
  const chats = [];
  for (const [jid, map] of Object.entries(msgStore)) {
    // Omitir grupos, canales, estados (status@broadcast) y JIDs internos
    if (jid.endsWith('@g.us') || 
        jid.endsWith('@newsletter') || 
        jid.endsWith('@broadcast') || 
        jid.endsWith('@lid')) {
      continue;
    }
    const msgs = Array.from(map.values());
    if (msgs.length === 0) continue;
    // Nombre desde pushName de mensajes recibidos
    const incoming = msgs.find(m => !m.key?.fromMe && m.pushName);
    const name = incoming?.pushName || jid.split('@')[0];
    // Último mensaje
    const sorted = msgs.sort((a, b) => Number(b.messageTimestamp) - Number(a.messageTimestamp));
    const lastTs = Number(sorted[0].messageTimestamp);
    chats.push({
      jid,
      phone: jid.split('@')[0],
      name,
      mensajes: msgs.length,
      ultimo: lastTs,
      ultimaFecha: new Date(lastTs * 1000).toLocaleDateString('es-ES'),
    });
  }
  chats.sort((a, b) => b.ultimo - a.ultimo);
  res.json({ total: chats.length, chats });
});

// Debug: ver qué JIDs hay en el store
app.get('/api/debug/store', (req, res) => {
  const jids = Object.entries(msgStore).map(([jid, map]) => ({
    jid,
    mensajes: map.size,
  })).sort((a, b) => b.mensajes - a.mensajes);
  res.json({
    total_chats: jids.length,
    mi_numero: sock?.user?.id || 'no conectado',
    chats: jids.slice(0, 50), // Top 50 con más mensajes
  });
});

// ─── Descarga de historial ────────────────────────────────────────────────────
app.get('/api/chat/:number/download', async (req, res) => {
  if (!isReady) return res.status(503).send('WhatsApp no conectado');
  const { number } = req.params;
  const { startDate, endDate } = req.query;

  try {
    const cleaned = number.replace(/\D/g, '');
    const jid = `${cleaned}@s.whatsapp.net`;
    console.log('[ALEJO] Descargando historial para:', jid);

    // 1) Si está directamente en el store (newsletter, group, etc)
    let resolvedJid = Object.keys(msgStore).find(k => k.startsWith(cleaned + '@'));
    console.log(`[ALEJO] Buscando store directly: ${resolvedJid || 'no encontrado'}`);

    // 2) Si no está en el store con algún prefijo válido, usar mapa pre-construido
    if (!resolvedJid) {
      resolvedJid = phoneToJid[cleaned];
      console.log(`[ALEJO] Buscando phoneToJid: ${resolvedJid || 'no en mapa'}`);
    }
    
    // 3) Fallback normal
    if (!resolvedJid) {
      resolvedJid = `${cleaned}@s.whatsapp.net`;
      console.log(`[ALEJO] Fallback: ${resolvedJid}`);
    }

    let allMessages = msgStore[resolvedJid] ? Array.from(msgStore[resolvedJid].values()) : [];


    // Si sigue vacío y es un número normal (no grupo/canal), intentar onWhatsApp()
    if (allMessages.length === 0 && resolvedJid.endsWith('@s.whatsapp.net')) {
      try {
        const [waResult] = await sock.onWhatsApp(cleaned);
        if (waResult?.exists && waResult.jid) {
          resolvedJid = waResult.jid;
          phoneToJid[cleaned] = resolvedJid;
          allMessages = msgStore[resolvedJid] ? Array.from(msgStore[resolvedJid].values()) : [];
          console.log('[ALEJO] JID por onWhatsApp:', resolvedJid);
        }
      } catch(e) { console.log('[ALEJO] onWhatsApp error:', e.message); }
    }

    console.log('[ALEJO] Mensajes disponibles:', allMessages.length, '| JID:', resolvedJid);

    // Sanitizar fechas: solo se permiten valores con formato YYYY-MM-DD (CWE-1287)
    const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
    const safeStartDate = typeof startDate === 'string' && DATE_RE.test(startDate) ? startDate : null;
    const safeEndDate   = typeof endDate   === 'string' && DATE_RE.test(endDate)   ? endDate   : null;

    // Parsear fechas en hora LOCAL
    function localDayTs(dateStr, endOfDay = false) {
      const [y, m, d] = dateStr.split('-').map(Number);
      return new Date(y, m - 1, d, endOfDay ? 23 : 0, endOfDay ? 59 : 0, endOfDay ? 59 : 0).getTime() / 1000;
    }

    const startTs = safeStartDate ? localDayTs(safeStartDate) : 0;
    const endTs   = safeEndDate   ? localDayTs(safeEndDate, true) : (safeStartDate ? localDayTs(safeStartDate, true) : Infinity);

    // Filtrar por fecha
    let filteredMessages = allMessages;
    if (startTs > 0) {
      const endTsFiltered = safeEndDate ? localDayTs(safeEndDate, true) : localDayTs(safeStartDate, true);
      filteredMessages = allMessages.filter(m => {
        const ts = Number(m.messageTimestamp);
        return ts >= startTs && ts <= endTsFiltered;
      });
    }

    filteredMessages.sort((a, b) => Number(a.messageTimestamp) - Number(b.messageTimestamp));

    // Generar TXT
    let txt = `HISTORIAL DE CHAT: ${cleaned}\n`;
    if (safeStartDate && safeEndDate) {
      txt += `Período: ${safeStartDate} al ${safeEndDate}\n`;
    } else if (safeStartDate) {
      txt += `Día: ${safeStartDate}\n`;
    } else {
      txt += `Todos los mensajes\n`;
    }
    txt += `Total mensajes encontrados: ${filteredMessages.length}\n`;
    txt += `------------------------------------------\n\n`;

    if (filteredMessages.length === 0) {
      txt += `⚠️  Este chat no tiene mensajes disponibles en los datos sincronizados.\n\n`;
      txt += `   Motivo: WhatsApp sincroniza selectivamente los chats más recientes\n`;
      txt += `   al conectar. Si este chat tuvo poca actividad reciente, puede\n`;
      txt += `   no haber sido incluido en los ${Object.keys(msgStore).length} chats sincronizados.\n\n`;
      txt += `   Solución: Envía un mensaje a este contacto y espera, luego\n`;
      txt += `   descarga de nuevo. Los datos se irán completando con las\n`;
      txt += `   sesiones siguientes.\n`;
    }

    filteredMessages.forEach(msg => {
      const ts = Number(msg.messageTimestamp);
      const date = new Date(ts * 1000).toLocaleString('es-ES');
      const fromMe = msg.key?.fromMe;
      const sender = fromMe ? 'Tú' : 'Ellos';
      const body = getMessageText(msg);

      if (body) txt += `[${date}] ${sender}: ${body}\n`;
    });

    res.setHeader('Content-disposition', `attachment; filename=historial_${cleaned}.txt`);
    res.setHeader('Content-type', 'text/plain; charset=utf-8');
    res.send(txt);

  } catch (e) {
    console.error('[ALEJO] Error descarga:', e.message);
    res.status(500).send('Error: ' + e.message);
  }
});

// ─── Importar historial desde .txt exportado de WhatsApp ──────────────────────
app.post('/api/import', (req, res) => {
  try {
    const { phone, messages, filename } = req.body;
    if (!messages || !Array.isArray(messages) || messages.length === 0) {
      return res.json({ ok: false, error: 'No se recibieron mensajes' });
    }

    // Intentar detectar el número desde el filename si no vino del cliente
    let resolvedPhone = phone;
    if (!resolvedPhone && filename) {
      // CWE-1287: Asegurar que filename es un string antes de usarlo (podría venir de HTTP body)
      const safeFilename = String(filename).slice(0, 300);
      const m = safeFilename.match(/(\d{7,15})/);
      if (m) resolvedPhone = m[1];
    }
    if (!resolvedPhone) {
      return res.json({ ok: false, error: 'No se pudo detectar el número. Renombra el archivo con el número de teléfono (ej: chat_51912345678.txt)' });
    }

    const jid = `${resolvedPhone}@s.whatsapp.net`;
    if (!msgStore[jid]) msgStore[jid] = new Map();

    // El nombre propio del usuario autenticado para detectar mensajes propios
    const myNumber = currentNumber || '';
    // El primer nombre de sender que NO sea el usuario será el contacto
    const senderNames = [...new Set(messages.map(m => m.sender))];
    // Heurística: el sender que más aparece o que no es "Tú"/"You" es el contacto
    const contactName = senderNames.find(s => s !== 'Tú' && s !== 'You' && s !== myNumber) || senderNames[0] || 'Contacto';

    let imported = 0;
    messages.forEach((msg, i) => {
      if (!msg.body || !msg.ts || isNaN(msg.ts)) return;
      const fromMe = msg.sender === 'Tú' || msg.sender === 'You';
      const fakeId = `IMPORT_${resolvedPhone}_${msg.ts}_${i}`;
      if (!msgStore[jid].has(fakeId)) {
        msgStore[jid].set(fakeId, {
          key: { remoteJid: jid, fromMe, id: fakeId },
          messageTimestamp: msg.ts,
          pushName: fromMe ? null : (msg.sender || contactName),
          message: { conversation: msg.body },
          _imported: true,
        });
        imported++;
      }
    });

    saveStore();
    // Actualizar mapa de números
    if (!phoneToJid[resolvedPhone]) phoneToJid[resolvedPhone] = jid;

    console.log(`[ALEJO] Importados ${imported} mensajes de ${filename || resolvedPhone} → ${jid}`);
    res.json({ ok: true, imported, phone: resolvedPhone, jid });

  } catch (e) {
    console.error('[ALEJO] Error importando:', e.message);
    res.json({ ok: false, error: e.message });
  }
});

initWhatsApp();
server.listen(3008, () => console.log('[ALEJO] Corriendo en puerto 3008'));