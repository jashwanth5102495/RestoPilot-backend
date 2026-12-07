import {
  makeWASocket,
  DisconnectReason,
  WASocket,
  BufferJSON,
  initAuthCreds,
  proto,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  AuthenticationCreds,
  AuthenticationState,
  SignalDataTypeMap,
  WAVersion,
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import qrcode from 'qrcode';
import pino from 'pino';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { WhatsAppAuthState } from './whatsapp-auth.model';

interface WhatsAppSession {
  sock?: WASocket;
  status: 'DISCONNECTED' | 'CONNECTING' | 'SCAN_QR' | 'CONNECTED';
  qrCode?: string;
  connectedNumber?: string;
  reconnectAttempts: number;
}

const silentLogger = pino({ level: 'silent' });

export class WhatsAppService {
  private static sessions = new Map<string, WhatsAppSession>();
  private static initPromises = new Map<string, Promise<WhatsAppSession>>();
  private static reconnectTimers = new Map<string, NodeJS.Timeout>();
  private static authWriteQueues = new Map<string, Promise<void>>();
  private static isShuttingDown = false;
  private static cachedVersion: { version: WAVersion; fetchedAt: number } | null = null;

  private static enqueueAuthWrite(restaurantId: string, fn: () => Promise<void>): Promise<void> {
    const prev = this.authWriteQueues.get(restaurantId) || Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(fn)
      .catch((err) => {
        console.error(`[WhatsApp] Auth write error for ${restaurantId}:`, err);
      });
    this.authWriteQueues.set(restaurantId, next);
    return next;
  }

  private static async flushAuthWrites(restaurantId: string): Promise<void> {
    const pending = this.authWriteQueues.get(restaurantId);
    if (pending) {
      await pending.catch(() => {});
    }
  }

  private static isCredsPaired(credsData: any): boolean {
    if (!credsData || typeof credsData !== 'object') return false;
    return Boolean(credsData?.me?.id || credsData?.registered === true);
  }

  private static getLegacySessionDirs(restaurantId: string): string[] {
    const cleanId = (restaurantId || 'default').replace(/[^a-zA-Z0-9_-]/g, '');
    const dirs: string[] = [];
    if (process.env.WHATSAPP_SESSION_PATH) {
      dirs.push(path.join(process.env.WHATSAPP_SESSION_PATH, `rest_${cleanId}`));
    }
    dirs.push(path.join(process.cwd(), 'whatsapp_sessions', `rest_${cleanId}`));
    dirs.push(path.join(os.tmpdir(), 'whatsapp_sessions', `rest_${cleanId}`));
    return Array.from(new Set(dirs));
  }

  /**
   * Non-destructive one-time migration of legacy disk session files into MongoDB
   * if the restaurant has never stored auth state in MongoDB yet.
   */
  private static async migrateLegacyDiskSessionIfNeeded(restaurantId: string): Promise<void> {
    try {
      const existingCount = await WhatsAppAuthState.countDocuments({ restaurantId });
      if (existingCount > 0) return;

      for (const dir of this.getLegacySessionDirs(restaurantId)) {
        const credsFile = path.join(dir, 'creds.json');
        if (!fs.existsSync(credsFile)) continue;

        const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
        const ops: any[] = [];
        for (const file of files) {
          try {
            const raw = fs.readFileSync(path.join(dir, file), 'utf-8');
            const parsed = JSON.parse(raw);
            const key = file === 'creds.json' ? 'creds' : file.replace(/\.json$/, '');
            ops.push({
              updateOne: {
                filter: { restaurantId, key },
                update: {
                  $set: {
                    restaurantId,
                    key,
                    data: parsed,
                    isCleared: false,
                  },
                },
                upsert: true,
              },
            });
          } catch {
            // Skip unreadable file without deleting anything
          }
        }

        if (ops.length > 0) {
          await WhatsAppAuthState.bulkWrite(ops, { ordered: false });
          console.log(`[WhatsApp] Migrated legacy disk session (${ops.length} keys) to MongoDB for restaurant ${restaurantId}`);
        }
        break;
      }
    } catch (err) {
      console.warn(`[WhatsApp] Legacy session migration check failed for ${restaurantId}:`, err);
    }
  }

  private static async useMongoAuthState(
    restaurantId: string
  ): Promise<{ state: AuthenticationState; saveCreds: () => Promise<void> }> {
    await this.flushAuthWrites(restaurantId);
    await this.migrateLegacyDiskSessionIfNeeded(restaurantId);

    const readData = async (key: string): Promise<any | null> => {
      try {
        const doc = await WhatsAppAuthState.findOne({
          restaurantId,
          key,
          isCleared: { $ne: true },
        }).lean();
        if (doc && doc.data !== null && doc.data !== undefined) {
          return JSON.parse(JSON.stringify(doc.data), BufferJSON.reviver);
        }
        return null;
      } catch (err) {
        console.error(`[WhatsApp] Error reading auth key ${key} for ${restaurantId}:`, err);
        return null;
      }
    };

    const writeData = (data: any, key: string): Promise<void> => {
      return this.enqueueAuthWrite(restaurantId, async () => {
        const serialized = JSON.parse(JSON.stringify(data, BufferJSON.replacer));
        await WhatsAppAuthState.updateOne(
          { restaurantId, key },
          {
            $set: {
              restaurantId,
              key,
              data: serialized,
              isCleared: false,
            },
          },
          { upsert: true }
        );
      });
    };

    const creds: AuthenticationCreds = (await readData('creds')) || initAuthCreds();

    const baseKeys = {
      get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
        const data: { [id: string]: SignalDataTypeMap[T] } = {};
        if (!ids || ids.length === 0) return data;

        const keyNames = ids.map((id) => `${type}-${id}`);
        try {
          const docs = await WhatsAppAuthState.find({
            restaurantId,
            key: { $in: keyNames },
            isCleared: { $ne: true },
          }).lean();

          const docMap = new Map<string, any>();
          for (const d of docs) {
            if (d.data !== null && d.data !== undefined) {
              docMap.set(d.key, d.data);
            }
          }

          for (const id of ids) {
            const rawVal = docMap.get(`${type}-${id}`);
            if (rawVal !== undefined) {
              let value = JSON.parse(JSON.stringify(rawVal), BufferJSON.reviver);
              if (type === 'app-state-sync-key' && value) {
                value = proto.Message.AppStateSyncKeyData.fromObject(value);
              }
              data[id] = value;
            }
          }
        } catch (err) {
          console.error(`[WhatsApp] Error batch reading ${type} keys for ${restaurantId}:`, err);
        }

        return data;
      },
      set: async (data: any) => {
        await this.enqueueAuthWrite(restaurantId, async () => {
          const ops: any[] = [];
          for (const category of Object.keys(data)) {
            const categoryData = data[category];
            if (!categoryData) continue;
            for (const id of Object.keys(categoryData)) {
              const value = categoryData[id];
              const key = `${category}-${id}`;
              if (value) {
                const serialized = JSON.parse(JSON.stringify(value, BufferJSON.replacer));
                ops.push({
                  updateOne: {
                    filter: { restaurantId, key },
                    update: {
                      $set: {
                        restaurantId,
                        key,
                        data: serialized,
                        isCleared: false,
                      },
                    },
                    upsert: true,
                  },
                });
              } else {
                // Soft-clear instead of deleting records
                ops.push({
                  updateOne: {
                    filter: { restaurantId, key },
                    update: {
                      $set: {
                        data: null,
                        isCleared: true,
                        clearedAt: new Date(),
                      },
                    },
                    upsert: false,
                  },
                });
              }
            }
          }

          if (ops.length > 0) {
            await WhatsAppAuthState.bulkWrite(ops, { ordered: false });
          }
        });
      },
    };

    return {
      state: {
        creds,
        keys: makeCacheableSignalKeyStore(baseKeys as any, silentLogger as any),
      },
      saveCreds: async () => {
        await writeData(creds, 'creds');
      },
    };
  }

  private static async hasSavedCredentials(restaurantId: string): Promise<boolean> {
    await this.flushAuthWrites(restaurantId);
    await this.migrateLegacyDiskSessionIfNeeded(restaurantId);
    const doc = await WhatsAppAuthState.findOne({
      restaurantId,
      key: 'creds',
      isCleared: { $ne: true },
      data: { $ne: null },
    })
      .select('data.me.id data.registered')
      .lean();
    return this.isCredsPaired(doc?.data);
  }

  private static async clearSavedAuthState(restaurantId: string): Promise<void> {
    await this.enqueueAuthWrite(restaurantId, async () => {
      await WhatsAppAuthState.updateMany(
        { restaurantId },
        {
          $set: {
            data: null,
            isCleared: true,
            clearedAt: new Date(),
          },
        }
      );
    });
  }

  private static clearReconnectTimer(restaurantId: string): void {
    const timer = this.reconnectTimers.get(restaurantId);
    if (timer) {
      clearTimeout(timer);
      this.reconnectTimers.delete(restaurantId);
    }
  }

  private static async getLatestVersion(): Promise<WAVersion | undefined> {
    const now = Date.now();
    if (this.cachedVersion && now - this.cachedVersion.fetchedAt < 6 * 60 * 60 * 1000) {
      return this.cachedVersion.version;
    }

    try {
      const result = await Promise.race([
        fetchLatestBaileysVersion(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000)),
      ]);
      if (result && Array.isArray(result.version)) {
        this.cachedVersion = { version: result.version, fetchedAt: now };
        return result.version;
      }
    } catch (err) {
      console.warn('[WhatsApp] Could not fetch latest WA Web version, using Baileys default:', err);
    }
    return this.cachedVersion?.version;
  }

  /**
   * Initializes or gets the active WhatsApp Web socket for a restaurant.
   * Serialized per restaurantId to avoid concurrent socket collisions (440 connectionReplaced).
   */
  static async initClient(restaurantId: string): Promise<WhatsAppSession> {
    if (this.isShuttingDown) {
      return this.sessions.get(restaurantId) || { status: 'DISCONNECTED', reconnectAttempts: 0 };
    }

    const existing = this.sessions.get(restaurantId);
    if (existing && existing.sock && existing.status === 'CONNECTED') {
      return existing;
    }

    const inFlight = this.initPromises.get(restaurantId);
    if (inFlight) {
      return inFlight;
    }

    const promise = this.createSocket(restaurantId).finally(() => {
      if (this.initPromises.get(restaurantId) === promise) {
        this.initPromises.delete(restaurantId);
      }
    });

    this.initPromises.set(restaurantId, promise);
    return promise;
  }

  private static async createSocket(restaurantId: string): Promise<WhatsAppSession> {
    this.clearReconnectTimer(restaurantId);

    const existing = this.sessions.get(restaurantId);
    if (existing?.sock) {
      try {
        existing.sock.end(undefined);
      } catch {}
    }

    const { state, saveCreds } = await this.useMongoAuthState(restaurantId);
    const version = await this.getLatestVersion();

    const sessionData: WhatsAppSession = {
      status: 'CONNECTING',
      reconnectAttempts: existing ? existing.reconnectAttempts : 0,
    };
    this.sessions.set(restaurantId, sessionData);

    try {
      const sock = makeWASocket({
        ...(version ? { version } : {}),
        auth: state,
        printQRInTerminal: false,
        logger: silentLogger as any,
        browser: ['RestoPilot POS', 'Chrome', '1.0.0'],
        syncFullHistory: false,
        markOnlineOnConnect: false,
        connectTimeoutMs: 30000,
        defaultQueryTimeoutMs: 60000,
        keepAliveIntervalMs: 25000,
      });

      sessionData.sock = sock;

      sock.ev.on('creds.update', async () => {
        await saveCreds();
      });

      sock.ev.on('connection.update', async (update) => {
        // Ignore events from stale replaced sockets
        const currentSession = this.sessions.get(restaurantId);
        if (!currentSession || currentSession.sock !== sock) {
          return;
        }

        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          try {
            const qrDataUrl = await qrcode.toDataURL(qr, { margin: 2, width: 280 });
            sessionData.qrCode = qrDataUrl;
            sessionData.status = 'SCAN_QR';
          } catch (qrErr) {
            console.error('[WhatsApp] Failed to convert QR to data URL:', qrErr);
          }
        }

        if (connection === 'open') {
          this.clearReconnectTimer(restaurantId);
          sessionData.status = 'CONNECTED';
          sessionData.qrCode = undefined;
          sessionData.reconnectAttempts = 0;
          const userJid = sock.user?.id || '';
          sessionData.connectedNumber = userJid.split(':')[0] || userJid.split('@')[0];
          // Guarantee paired credentials are persisted immediately on open
          await saveCreds();
          console.log(`[WhatsApp] Restaurant ${restaurantId} linked successfully to ${sessionData.connectedNumber}`);
        }

        if (connection === 'close') {
          if (this.isShuttingDown) {
            sessionData.status = 'DISCONNECTED';
            sessionData.sock = undefined;
            return;
          }

          const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode;
          const isLoggedOut = statusCode === DisconnectReason.loggedOut;

          console.warn(
            `[WhatsApp] Connection closed for restaurant ${restaurantId}. Reason: ${statusCode ?? 'unknown'}`
          );

          // Flush any pending creds update (critical right after QR scan before 515 restartRequired)
          await saveCreds();

          if (isLoggedOut) {
            this.clearReconnectTimer(restaurantId);
            sessionData.status = 'DISCONNECTED';
            sessionData.sock = undefined;
            sessionData.qrCode = undefined;
            sessionData.connectedNumber = undefined;
            sessionData.reconnectAttempts = 0;
            await this.clearSavedAuthState(restaurantId);
            return;
          }

          // Do not auto-reconnect endlessly if QR expired without ever being scanned
          const hasPairedCreds = await this.hasSavedCredentials(restaurantId);
          if (!hasPairedCreds) {
            sessionData.status = 'DISCONNECTED';
            sessionData.sock = undefined;
            sessionData.qrCode = undefined;
            return;
          }

          sessionData.status = 'CONNECTING';
          sessionData.sock = undefined;

          // Immediate fast reconnect for 515 restartRequired; cautious delay for 440 rolling deploy overlap
          let delayMs = 4000;
          if (statusCode === DisconnectReason.restartRequired) {
            delayMs = 1000;
          } else if (statusCode === DisconnectReason.connectionReplaced) {
            delayMs = 30000;
          } else {
            sessionData.reconnectAttempts += 1;
            delayMs = Math.min(60000, 3000 * Math.pow(2, Math.min(sessionData.reconnectAttempts - 1, 4)));
          }

          this.clearReconnectTimer(restaurantId);
          const timer = setTimeout(() => {
            this.reconnectTimers.delete(restaurantId);
            if (this.isShuttingDown) return;
            this.initClient(restaurantId).catch((err) => {
              console.error(`[WhatsApp] Reconnect error for ${restaurantId}:`, err?.message || err);
            });
          }, delayMs);
          this.reconnectTimers.set(restaurantId, timer);
        }
      });

      return sessionData;
    } catch (err) {
      console.error(`[WhatsApp] Failed to create socket for restaurant ${restaurantId}:`, err);
      sessionData.status = 'DISCONNECTED';
      sessionData.sock = undefined;
      throw err;
    }
  }

  /**
   * Restores all linked WhatsApp sessions on server startup so reports never miss due to cold sockets.
   */
  static async restoreAllSessions(): Promise<void> {
    if (this.isShuttingDown) return;

    try {
      const restaurantIds = new Set<string>();

      const dbIds = await WhatsAppAuthState.distinct('restaurantId', {
        key: 'creds',
        isCleared: { $ne: true },
        $or: [
          { 'data.me.id': { $exists: true, $ne: null } },
          { 'data.registered': true },
        ],
      });
      for (const id of dbIds) {
        if (id) restaurantIds.add(String(id));
      }

      // Also check legacy disk directories in case a restaurant hasn't migrated yet
      const baseDirs = new Set<string>();
      if (process.env.WHATSAPP_SESSION_PATH) baseDirs.add(process.env.WHATSAPP_SESSION_PATH);
      baseDirs.add(path.join(process.cwd(), 'whatsapp_sessions'));
      baseDirs.add(path.join(os.tmpdir(), 'whatsapp_sessions'));

      for (const baseDir of baseDirs) {
        if (!fs.existsSync(baseDir)) continue;
        try {
          const entries = fs.readdirSync(baseDir);
          for (const entry of entries) {
            if (!entry.startsWith('rest_')) continue;
            const restId = entry.slice('rest_'.length);
            const credsPath = path.join(baseDir, entry, 'creds.json');
            if (restId && fs.existsSync(credsPath)) {
              const clearedDoc = await WhatsAppAuthState.findOne({
                restaurantId: restId,
                key: 'creds',
                isCleared: true,
              })
                .select('_id')
                .lean();
              if (!clearedDoc) {
                try {
                  const parsed = JSON.parse(fs.readFileSync(credsPath, 'utf-8'));
                  if (this.isCredsPaired(parsed)) {
                    restaurantIds.add(restId);
                  }
                } catch {}
              }
            }
          }
        } catch {}
      }

      if (restaurantIds.size === 0) {
        console.log('[WhatsApp] No paired WhatsApp sessions to restore on startup.');
        return;
      }

      console.log(`[WhatsApp] Restoring ${restaurantIds.size} paired WhatsApp session(s) on startup...`);
      for (const restaurantId of restaurantIds) {
        if (this.isShuttingDown) break;
        try {
          const hasCreds = await this.hasSavedCredentials(restaurantId);
          if (!hasCreds) continue;
          await this.initClient(restaurantId);
          await new Promise((r) => setTimeout(r, 500));
        } catch (err: any) {
          console.error(`[WhatsApp] Failed to restore session for ${restaurantId}:`, err?.message || err);
        }
      }
    } catch (err) {
      console.error('[WhatsApp] Error restoring sessions on startup:', err);
    }
  }

  /**
   * Gracefully closes all active sockets on server shutdown without logging out or clearing MongoDB auth.
   */
  static async gracefulShutdown(): Promise<void> {
    this.isShuttingDown = true;
    for (const restaurantId of Array.from(this.reconnectTimers.keys())) {
      this.clearReconnectTimer(restaurantId);
    }

    for (const [restaurantId, session] of this.sessions.entries()) {
      await this.flushAuthWrites(restaurantId);
      if (session?.sock) {
        try {
          session.sock.end(undefined);
        } catch {}
      }
    }
    this.sessions.clear();
  }

  /**
   * Returns current WhatsApp connection status for a restaurant.
   */
  static async getStatus(restaurantId: string): Promise<{
    status: 'DISCONNECTED' | 'CONNECTING' | 'SCAN_QR' | 'CONNECTED';
    qrCode?: string;
    connectedNumber?: string;
  }> {
    let session = this.sessions.get(restaurantId);

    // If session doesn't exist in memory, check if paired credentials exist in MongoDB / disk
    if (!session) {
      const hasCreds = await this.hasSavedCredentials(restaurantId);
      if (hasCreds) {
        session = await this.initClient(restaurantId);
      }
    }

    if (!session) {
      return { status: 'DISCONNECTED' };
    }

    return {
      status: session.status,
      qrCode: session.qrCode,
      connectedNumber: session.connectedNumber,
    };
  }

  /**
   * Request a new QR Code to link a phone (or waits for existing paired session to connect).
   */
  static async requestQrCode(restaurantId: string): Promise<{
    status: string;
    qrCode?: string;
    connectedNumber?: string;
  }> {
    this.clearReconnectTimer(restaurantId);

    const existing = this.sessions.get(restaurantId);
    if (existing && existing.sock && existing.status === 'CONNECTED') {
      return {
        status: existing.status,
        qrCode: existing.qrCode,
        connectedNumber: existing.connectedNumber,
      };
    }

    const hasPaired = await this.hasSavedCredentials(restaurantId);

    // If not paired yet, clear any half-baked unpaired temp credentials so QR starts clean
    if (!hasPaired) {
      if (existing?.sock) {
        try {
          existing.sock.end(undefined);
        } catch {}
      }
      this.sessions.delete(restaurantId);
      await this.clearSavedAuthState(restaurantId);
    } else if (existing?.status === 'DISCONNECTED' && existing.sock) {
      try {
        existing.sock.end(undefined);
      } catch {}
      this.sessions.delete(restaurantId);
    }

    const session = await this.initClient(restaurantId);

    // Wait up to 10 seconds for Baileys to emit the QR code or finish connecting
    if (!session.qrCode && (session.status as string) !== 'CONNECTED') {
      let waited = 0;
      while (waited < 10000 && !session.qrCode && (session.status as string) !== 'CONNECTED') {
        await new Promise((resolve) => setTimeout(resolve, 300));
        waited += 300;
      }
    }

    return {
      status: session.status,
      qrCode: session.qrCode,
      connectedNumber: session.connectedNumber,
    };
  }

  /**
   * Unlinks and disconnects WhatsApp for a restaurant (non-destructive soft clear).
   */
  static async disconnect(restaurantId: string): Promise<void> {
    this.clearReconnectTimer(restaurantId);

    const session = this.sessions.get(restaurantId);
    if (session?.sock) {
      try {
        await session.sock.logout();
      } catch {}
      try {
        session.sock.end(undefined);
      } catch {}
    }

    this.sessions.delete(restaurantId);
    await this.clearSavedAuthState(restaurantId);
    console.log(`[WhatsApp] Unlinked session for restaurant ${restaurantId}`);
  }

  private static normalizePhone(toPhone: string): string {
    let clean = (toPhone || '').replace(/\D/g, '');
    if (!clean) {
      throw new Error('WhatsApp phone number is missing or invalid.');
    }

    // Strip leading zero for 11-digit Indian mobile numbers (e.g. 09876543210 -> 9876543210)
    if (clean.length === 11 && clean.startsWith('0')) {
      clean = clean.slice(1);
    }

    // Default to Indian country code 91 if 10-digit number is provided
    if (clean.length === 10) {
      clean = '91' + clean;
    }

    if (clean.length < 10) {
      throw new Error(`WhatsApp phone number "${toPhone}" is invalid.`);
    }

    return clean;
  }

  private static async ensureConnectedSocket(restaurantId: string): Promise<WASocket> {
    let session = this.sessions.get(restaurantId);
    if (!session || !session.sock || session.status !== 'CONNECTED') {
      const hasCreds = await this.hasSavedCredentials(restaurantId);
      if (!hasCreds) {
        throw new Error(
          'WhatsApp is not linked for this restaurant. Please open the Notifications tab and scan the QR code to link your WhatsApp account.'
        );
      }

      session = await this.initClient(restaurantId);

      // Wait up to 20 seconds for connection to establish
      if (session.status !== 'CONNECTED') {
        let waited = 0;
        while (waited < 20000 && session.status !== 'CONNECTED' && session.status !== 'DISCONNECTED') {
          await new Promise((r) => setTimeout(r, 500));
          waited += 500;
          session = this.sessions.get(restaurantId) || session;
        }
      }
    }

    if (!session || !session.sock || session.status !== 'CONNECTED') {
      throw new Error(
        'WhatsApp is not connected for this restaurant. Please open the Notifications tab and check the WhatsApp connection.'
      );
    }

    return session.sock;
  }

  private static async deliverOverSocket(
    sock: WASocket,
    cleanPhone: string,
    text: string,
    mediaPath?: string
  ): Promise<void> {
    let jid = `${cleanPhone}@s.whatsapp.net`;

    // Resolve canonical JID if onWhatsApp succeeds quickly
    try {
      const waLookup = await Promise.race([
        sock.onWhatsApp(cleanPhone),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 4000)),
      ]);
      if (Array.isArray(waLookup) && waLookup.length > 0 && waLookup[0]?.exists && waLookup[0]?.jid) {
        jid = waLookup[0].jid;
      }
    } catch {
      // Fall back to standard PN JID
    }

    const hasMedia = Boolean(mediaPath && fs.existsSync(mediaPath));

    if (hasMedia && mediaPath) {
      const fileBuffer = fs.readFileSync(mediaPath);
      const fileName = path.basename(mediaPath);

      if (text.length <= 1000) {
        try {
          await sock.sendMessage(jid, {
            document: fileBuffer,
            mimetype: 'application/pdf',
            fileName,
            caption: text,
          });
          return;
        } catch (mediaErr) {
          console.warn('[WhatsApp] Failed to send document with caption, sending text + PDF separately:', mediaErr);
        }
      }

      await sock.sendMessage(jid, { text });
      try {
        await sock.sendMessage(jid, {
          document: fileBuffer,
          mimetype: 'application/pdf',
          fileName,
          caption: '📎 Detailed Shift Sales & Stock PDF Report',
        });
      } catch (pdfErr) {
        console.warn('[WhatsApp] Text sent, but PDF attachment failed:', pdfErr);
      }
      return;
    }

    await sock.sendMessage(jid, { text });
  }

  /**
   * Sends a WhatsApp text message and/or PDF document to a phone number.
   * Automatically refreshes a stale socket and retries once on connection errors.
   */
  static async sendMessage(
    restaurantId: string,
    toPhone: string,
    text: string,
    mediaPath?: string
  ): Promise<void> {
    const clean = this.normalizePhone(toPhone);
    let sock = await this.ensureConnectedSocket(restaurantId);

    try {
      await this.deliverOverSocket(sock, clean, text, mediaPath);
    } catch (err: any) {
      const msg = String(err?.message || err || '');
      const looksLikeStaleSocket =
        /connection closed|stream|timed out|not connected|socket|closed/i.test(msg);

      if (!looksLikeStaleSocket) {
        throw err;
      }

      console.warn(`[WhatsApp] Socket send failed for ${restaurantId} (${msg}); refreshing socket and retrying once...`);
      const current = this.sessions.get(restaurantId);
      if (current?.sock) {
        try {
          current.sock.end(undefined);
        } catch {}
      }
      this.sessions.delete(restaurantId);

      sock = await this.ensureConnectedSocket(restaurantId);
      await this.deliverOverSocket(sock, clean, text, mediaPath);
    }
  }
}
