import {
    useMultiFileAuthState,
    DisconnectReason,
    makeWASocket,
    makeCacheableSignalKeyStore,
    Browsers,
    isJidGroup,
    isJidBroadcast,
    isJidNewsletter
} from 'baileys';
import fs from 'fs';
import path from 'path';
import P from 'pino';
import { logger } from '../utils/logger.js';

// Diretório onde ficam as credenciais dos canais. Em cloud (Render etc.) aponte
// DATA_DIR para um disco persistente, senão todo deploy/restart perde os pareamentos.
/** Prefixo das pastas de canais fechados que aguardam exclusão em segundo plano. */
export const REMOVED_PREFIX = '.removido-';

export const CHANNELS_DIR =process.env.DATA_DIR
    ? path.resolve(process.env.DATA_DIR)
    : path.join('src', 'channels');

// Permite fixar a versão do WhatsApp Web sem novo deploy de código (ex.: "2,3000,1057620564").
// Sem a variável, usa a versão embutida no Baileys instalado.
const WA_VERSION = (process.env.WA_VERSION || '')
    .split(/[.,]/)
    .map(n => parseInt(n, 10))
    .filter(n => !Number.isNaN(n));

const MAX_STORED_MESSAGES = 2000;
const MAX_QR_CYCLES = 5;
const RECONNECT_BASE_MS = 2000;
const RECONNECT_MAX_MS = 60_000;
const WATCHDOG_INTERVAL_MS = 60_000;
const STUCK_THRESHOLD_MS = 2 * 60_000;
const FAILED_RETRY_MS = 5 * 60_000;

const TRANSITIONAL_STATUSES = new Set(['CONNECTING', 'RECONNECTING', 'RESTORING']);

const baileysLogger = P({
    level: process.env.BAILEYS_LOG_LEVEL || 'warn',
    transport: {
        target: 'pino-pretty',
        options: {
            colorize: true,
            translateTime: 'SYS:standard',
            ignore: 'hostname,pid'
        }
    }
});

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function withTimeout(promise, ms, label) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timeout (${ms}ms) em ${label}`)), ms);
    });
    return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer));
}

class SessionManager {
    constructor() {
        this.sessions = new Map();
        this.channels = new Map();
        this.messageStores = new Map();
        this.connectingChannels = new Set();
        this.reconnectTimers = new Map();
        this.pairedChannels = new Set();
        this.qrCycles = new Map();
        this.watchdogTimer = null;
        this.shuttingDown = false;
    }

    channelPath(channelId) {
        return path.join(CHANNELS_DIR, channelId);
    }

    authPath(channelId) {
        return path.join(this.channelPath(channelId), 'auth_info');
    }

    updateChannel(channelId, patch) {
        const current = this.channels.get(channelId);
        if (!current) {
            return;
        }
        this.channels.set(channelId, { ...current, ...patch, lastSeen: new Date() });
    }

    clearReconnectTimer(channelId) {
        const timer = this.reconnectTimers.get(channelId);
        if (timer) {
            clearTimeout(timer);
            this.reconnectTimers.delete(channelId);
        }
    }

    /** Encerra o socket atual do canal sem deslogar o aparelho. */
    async disposeSocket(channelId, reason) {
        const session = this.sessions.get(channelId);
        this.sessions.delete(channelId);
        if (!session?.socket) {
            return;
        }
        try {
            session.socket.ev.removeAllListeners('connection.update');
            session.socket.ev.removeAllListeners('messages.upsert');
            session.socket.ev.removeAllListeners('messages.update');
        } catch (error) {
            logger.debug(`[${channelId}] Erro ao remover listeners: ${error.message}`);
        }
        try {
            await withTimeout(session.socket.end(new Error(reason)), 5000, `end() ${channelId}`);
        } catch (error) {
            logger.debug(`[${channelId}] Erro/timeout ao fechar socket: ${error.message}`);
        }
    }

    removeAuth(channelId) {
        try {
            fs.rmSync(this.authPath(channelId), { recursive: true, force: true });
        } catch (error) {
            logger.warn(`[${channelId}] Erro ao remover auth_info: ${error.message}`);
        }
        this.pairedChannels.delete(channelId);
    }

    /** Aguarda o QR Code ficar disponível (ou o canal conectar). */
    async waitForQRCode(channelId, timeoutMs = 20_000) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            const channel = this.channels.get(channelId);
            if (!channel) {
                return false;
            }
            if ((channel.status === 'QRCODE' && channel.url_qrcode) || channel.status === 'CONNECTED') {
                return true;
            }
            await sleep(200);
        }
        logger.warn(`Timeout aguardando QR Code para ${channelId}`);
        return false;
    }

    /**
     * Retorna true se o canal está conectado. Se ele estiver no meio de uma
     * reconexão (queda momentânea), aguarda alguns segundos antes de desistir,
     * para que um envio não falhe só porque coincidiu com a reconexão.
     */
    async waitUntilConnected(channelId, timeoutMs = 15_000) {
        const deadline = Date.now() + timeoutMs;
        for (;;) {
            const channel = this.channels.get(channelId);
            if (!channel) {
                return false;
            }
            if (channel.status === 'CONNECTED') {
                return true;
            }
            const recovering = TRANSITIONAL_STATUSES.has(channel.status) && this.pairedChannels.has(channelId);
            if (!recovering || Date.now() >= deadline) {
                return false;
            }
            await sleep(250);
        }
    }

    async createChannel(channelId) {
        try {
            if (this.channels.has(channelId)) {
                throw new Error('Canal já existe');
            }

            this.clearReconnectTimer(channelId);
            fs.mkdirSync(this.channelPath(channelId), { recursive: true });

            this.channels.set(channelId, {
                status: 'CREATED',
                url_qrcode: null,
                lastSeen: new Date()
            });
            this.qrCycles.set(channelId, 0);

            logger.info(`Canal ${channelId} criado`);

            await this.initializeSession(channelId, true);
            await this.waitForQRCode(channelId);

            const channel = this.channels.get(channelId);
            return {
                channelId,
                status: channel?.status,
                url_qrcode: channel?.url_qrcode ?? null
            };
        } catch (error) {
            logger.error(`Erro ao criar canal ${channelId}:`, error.message);
            await this.disposeSocket(channelId, 'falha na criação');
            this.channels.delete(channelId);
            throw error;
        }
    }

    async initializeSession(channelId, forceNew = false) {
        if (this.connectingChannels.has(channelId)) {
            logger.info(`Canal ${channelId} já está sendo inicializado`);
            return;
        }
        this.connectingChannels.add(channelId);

        try {
            this.clearReconnectTimer(channelId);
            await this.disposeSocket(channelId, 'reinicialização');

            const authPath = this.authPath(channelId);
            if (forceNew) {
                logger.info(`Limpando autenticação do canal ${channelId}`);
                this.removeAuth(channelId);
            }

            const { state, saveCreds } = await withTimeout(
                useMultiFileAuthState(authPath), 15_000, `useMultiFileAuthState ${channelId}`
            );

            const paired = Boolean(state.creds?.me?.id);
            if (paired) {
                this.pairedChannels.add(channelId);
            } else {
                this.pairedChannels.delete(channelId);
            }
            logger.info(`Inicializando ${channelId} - Auth existente: ${paired ? 'Sim' : 'Não'}`);

            let msgStore = this.messageStores.get(channelId);
            if (!msgStore) {
                msgStore = new Map();
                this.messageStores.set(channelId, msgStore);
            }

            // Depois que o canal é fechado a pasta de credenciais deixa de existir. O Baileys
            // ainda processa por um tempo a fila de mensagens já recebidas; sem esta guarda,
            // cada item ficava tentando gravar na pasta apagada (10 tentativas, ~27 s por item).
            const authGuard = { closed: false };
            const guardedKeys = {
                get: (type, ids) => (authGuard.closed ? {} : state.keys.get(type, ids)),
                set: (data) => (authGuard.closed ? undefined : state.keys.set(data))
            };
            const guardedSaveCreds = () => (authGuard.closed ? undefined : saveCreds());

            const socket = makeWASocket({
                ...(WA_VERSION.length === 3 ? { version: WA_VERSION } : {}),
                logger: baileysLogger,
                auth: {
                    creds: state.creds,
                    keys: makeCacheableSignalKeyStore(guardedKeys, baileysLogger)
                },
                browser: Browsers.ubuntu('Chrome'),
                // Não marca o canal como "online": assim o celular do cliente continua
                // recebendo as notificações normalmente.
                markOnlineOnConnect: false,
                syncFullHistory: false,
                defaultQueryTimeoutMs: 60_000,
                keepAliveIntervalMs: 25_000,
                connectTimeoutMs: 60_000,
                qrTimeout: 40_000,
                generateHighQualityLinkPreview: false,
                // A API só envia para contatos individuais; grupo/status/canal são ignorados.
                shouldIgnoreJid: (jid) =>
                    isJidGroup(jid) || isJidBroadcast(jid) || isJidNewsletter(jid),
                // Usado pelo Baileys para reenviar uma mensagem quando o destinatário
                // não conseguiu descriptografar. Sem a original, não reenvia nada.
                getMessage: async (key) => msgStore.get(key.id)?.message
            });

            // Registrado antes dos listeners: os handlers ignoram eventos de sockets antigos.
            this.sessions.set(channelId, { socket, saveCreds: guardedSaveCreds, authGuard });
            const isCurrent = () => this.sessions.get(channelId)?.socket === socket;

            socket.ev.on('creds.update', guardedSaveCreds);

            socket.ev.on('connection.update', (update) => {
                if (!isCurrent()) {
                    return;
                }
                this.handleConnectionUpdate(channelId, socket, update).catch(err =>
                    logger.error(`[${channelId}] Erro ao tratar connection.update: ${err.message}`)
                );
            });

            socket.ev.on('messages.upsert', ({ messages }) => {
                for (const msg of messages) {
                    if (msg.key?.fromMe) {
                        this.storeMessage(channelId, msg);
                    }
                }
            });

            socket.ev.on('messages.update', (updates) => {
                for (const { key, update } of updates) {
                    if (update.status === 0) {
                        logger.warn(`[${channelId}] Mensagem ${key.id} para ${key.remoteJid} retornou erro de entrega`);
                    }
                }
            });

            logger.info(`Sessão inicializada para canal ${channelId}`);
        } catch (error) {
            logger.error(`Erro ao inicializar sessão ${channelId}:`, error.message);
            throw error;
        } finally {
            this.connectingChannels.delete(channelId);
        }
    }

    scheduleReconnect(channelId, delayMs) {
        if (this.shuttingDown || !this.channels.has(channelId)) {
            return;
        }
        this.clearReconnectTimer(channelId);
        const timer = setTimeout(() => {
            this.reconnectTimers.delete(channelId);
            if (this.shuttingDown || !this.channels.has(channelId)) {
                return;
            }
            this.initializeSession(channelId).catch(err => {
                logger.error(`[${channelId}] Falha ao reconectar: ${err.message}`);
                this.reconnectWithBackoff(channelId);
            });
        }, delayMs);
        this.reconnectTimers.set(channelId, timer);
    }

    /** Reconexão com backoff exponencial, sem limite de tentativas. */
    reconnectWithBackoff(channelId, minDelayMs = 0) {
        const channel = this.channels.get(channelId);
        if (!channel) {
            return;
        }
        const attempts = (channel.reconnectAttempts || 0) + 1;
        const backoff = Math.min(RECONNECT_BASE_MS * Math.pow(2, attempts - 1), RECONNECT_MAX_MS);
        const delay = Math.max(backoff, minDelayMs) + Math.floor(Math.random() * 1000);

        this.updateChannel(channelId, { status: 'RECONNECTING', reconnectAttempts: attempts });
        logger.info(`[${channelId}] Reconectando em ${Math.round(delay / 1000)}s (tentativa ${attempts})`);
        this.scheduleReconnect(channelId, delay);
    }

    async handleConnectionUpdate(channelId, socket, update) {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            this.updateChannel(channelId, { status: 'QRCODE', url_qrcode: qr });
            logger.info(`QR Code gerado para canal ${channelId}`);
        }

        if (connection === 'connecting') {
            const channel = this.channels.get(channelId);
            // Mantém RECONNECTING/RESTORING visível até abrir; só troca os estados iniciais.
            if (channel && !TRANSITIONAL_STATUSES.has(channel.status)) {
                this.updateChannel(channelId, { status: 'CONNECTING' });
            }
        }

        if (connection === 'open') {
            logger.info(`✅ Canal ${channelId} conectado com sucesso! (${socket.user?.id})`);
            this.pairedChannels.add(channelId);
            this.qrCycles.delete(channelId);
            this.updateChannel(channelId, {
                status: 'CONNECTED',
                url_qrcode: null,
                reconnectAttempts: 0
            });
        }

        if (connection === 'close') {
            await this.handleClose(channelId, socket, lastDisconnect);
        }
    }

    async handleClose(channelId, socket, lastDisconnect) {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const errorMessage = lastDisconnect?.error?.message || '';
        const paired = Boolean(socket.authState?.creds?.me?.id) || this.pairedChannels.has(channelId);

        logger.info(`[${channelId}] Conexão fechada. Status: ${statusCode}, Msg: ${errorMessage}, Pareado: ${paired}`);

        this.sessions.delete(channelId);

        if (this.shuttingDown || !this.channels.has(channelId)) {
            return;
        }

        // Aparelho desconectado pelo celular (401) ou conta bloqueada (403):
        // as credenciais não servem mais, é preciso ler um novo QR Code.
        if (statusCode === DisconnectReason.loggedOut || statusCode === DisconnectReason.forbidden) {
            logger.warn(`[${channelId}] Sessão encerrada pelo WhatsApp (${statusCode}). Necessário novo QR Code.`);
            this.removeAuth(channelId);
            this.updateChannel(channelId, { status: 'LOGGED_OUT', url_qrcode: null, reconnectAttempts: 0 });
            return;
        }

        // 515: o WhatsApp pede reinício logo após a leitura do QR Code. Precisa
        // reconectar imediatamente, senão o celular mostra "não foi possível conectar".
        if (statusCode === DisconnectReason.restartRequired) {
            this.updateChannel(channelId, { status: 'RECONNECTING', url_qrcode: null });
            this.scheduleReconnect(channelId, 500);
            return;
        }

        if (!paired) {
            // Ainda aguardando leitura do QR: os QR Codes do ciclo expiraram.
            const cycles = (this.qrCycles.get(channelId) || 0) + 1;
            this.qrCycles.set(channelId, cycles);
            if (cycles >= MAX_QR_CYCLES) {
                logger.warn(`[${channelId}] QR Code não foi lido após ${cycles} ciclos. Aguardando nova solicitação de QR Code.`);
                this.updateChannel(channelId, { status: 'FAILED', url_qrcode: null });
                return;
            }
            this.updateChannel(channelId, { url_qrcode: null });
            this.scheduleReconnect(channelId, 1000);
            return;
        }

        // 440: outra instância abriu a mesma sessão. Espera mais para não ficar
        // derrubando a outra conexão em loop.
        const minDelay = statusCode === DisconnectReason.connectionReplaced ? 60_000 : 0;
        this.reconnectWithBackoff(channelId, minDelay);
    }

    getChannelStatus(channelId) {
        if (!this.channels.has(channelId)) {
            return null;
        }
        return {
            channelId,
            ...this.channels.get(channelId)
        };
    }

    getSocket(channelId) {
        return this.sessions.get(channelId)?.socket || null;
    }

    storeMessage(channelId, msg) {
        const store = this.messageStores.get(channelId);
        if (!store || !msg?.key?.id || !msg.message) {
            return;
        }
        store.delete(msg.key.id);
        store.set(msg.key.id, msg);
        while (store.size > MAX_STORED_MESSAGES) {
            store.delete(store.keys().next().value);
        }
    }

    isChannelConnected(channelId) {
        const channel = this.channels.get(channelId);
        return channel?.status === 'CONNECTED';
    }

    getAllChannels() {
        const channels = [];
        for (const [channelId, data] of this.channels.entries()) {
            channels.push({ channelId, ...data });
        }
        return channels;
    }

    clearChannelState(channelId) {
        this.clearReconnectTimer(channelId);
        this.sessions.delete(channelId);
        this.channels.delete(channelId);
        this.messageStores.delete(channelId);
        this.connectingChannels.delete(channelId);
        this.pairedChannels.delete(channelId);
        this.qrCycles.delete(channelId);
    }

    /** Remove o canal: desloga o aparelho no WhatsApp e apaga as credenciais. */
    async closeChannel(channelId) {
        this.clearReconnectTimer(channelId);
        const session = this.sessions.get(channelId);

        try {
            if (session?.socket) {
                try {
                    session.socket.ev.removeAllListeners('connection.update');
                } catch (listenerError) {
                    logger.debug(`Erro ao remover listeners do socket ${channelId}: ${listenerError.message}`);
                }
                try {
                    await withTimeout(session.socket.logout(), 8000, `logout ${channelId}`);
                } catch (logoutError) {
                    logger.warn(`Logout falhou/expirou para ${channelId}, forçando fechamento: ${logoutError.message}`);
                    await this.disposeSocket(channelId, 'fechamento forçado');
                }
            }
        } finally {
            if (session?.authGuard) {
                session.authGuard.closed = true;
            }
            if (session?.socket) {
                try {
                    session.socket.end(new Error('canal fechado'));
                } catch (endError) {
                    logger.debug(`Erro ao encerrar socket ${channelId}: ${endError.message}`);
                }
            }
            this.clearChannelState(channelId);
            try {
                // Um canal pareado tem milhares de arquivos: apagar de forma síncrona trava a
                // API (derrubando os outros canais) e esperar a exclusão segura a resposta por
                // dezenas de segundos. Por isso a pasta é renomeada e apagada em segundo plano.
                const removedPath = path.join(CHANNELS_DIR, `${REMOVED_PREFIX}${channelId}-${Date.now()}`);
                await fs.promises.rename(this.channelPath(channelId), removedPath);
                this.removeInBackground(removedPath);
            } catch (fsError) {
                if (fsError.code !== 'ENOENT') {
                    logger.warn(`Erro ao mover dados do canal ${channelId}: ${fsError.message}`);
                    this.removeInBackground(this.channelPath(channelId));
                }
            }
            logger.info(`Canal ${channelId} fechado`);
        }
    }

    removeInBackground(dirPath) {
        fs.promises.rm(dirPath, { recursive: true, force: true })
            .catch(error => logger.warn(`Erro ao apagar ${path.basename(dirPath)}: ${error.message}`));
    }

    /** Apaga pastas de canais fechados cuja exclusão foi interrompida por um reinício. */
    purgeRemovedChannels() {
        try {
            for (const dirent of fs.readdirSync(CHANNELS_DIR, { withFileTypes: true })) {
                if (dirent.isDirectory() && dirent.name.startsWith(REMOVED_PREFIX)) {
                    this.removeInBackground(path.join(CHANNELS_DIR, dirent.name));
                }
            }
        } catch (error) {
            if (error.code !== 'ENOENT') {
                logger.warn(`Erro ao limpar canais removidos: ${error.message}`);
            }
        }
    }

    hasAnyTrace(channelId) {
        return this.channels.has(channelId)
            || this.sessions.has(channelId)
            || this.connectingChannels.has(channelId)
            || this.reconnectTimers.has(channelId);
    }

    async forceCleanup(channelId) {
        this.clearReconnectTimer(channelId);
        await this.disposeSocket(channelId, 'forceCleanup');
        this.clearChannelState(channelId);
        logger.warn(`[${channelId}] forceCleanup executado (limpeza total de estado residual em memória)`);
    }

    async regenerateQRCode(channelId) {
        try {
            logger.info(`Regenerando QR Code para canal ${channelId}`);

            this.clearReconnectTimer(channelId);
            this.qrCycles.set(channelId, 0);
            // Zera o QR anterior para nunca devolver um código já expirado.
            this.updateChannel(channelId, { status: 'CONNECTING', url_qrcode: null, reconnectAttempts: 0 });

            await this.initializeSession(channelId, true);
            await this.waitForQRCode(channelId);

            const channel = this.channels.get(channelId);
            return {
                channelId,
                status: channel?.status,
                url_qrcode: channel?.url_qrcode ?? null
            };
        } catch (error) {
            logger.error(`Erro ao regenerar QR Code ${channelId}:`, error.message);
            throw error;
        }
    }

    isSocketOpen(channelId) {
        const socket = this.getSocket(channelId);
        return Boolean(socket?.ws?.isOpen);
    }

    async testConnection(channelId) {
        try {
            const socket = this.getSocket(channelId);
            if (!socket) {
                return { healthy: false, reason: 'Socket não encontrado' };
            }

            if (!socket.ws?.isOpen) {
                return { healthy: false, reason: 'WebSocket não está aberto' };
            }

            if (!this.isChannelConnected(channelId)) {
                return { healthy: false, reason: 'Canal não está autenticado' };
            }

            return { healthy: true, reason: 'Conexão OK' };
        } catch (error) {
            return { healthy: false, reason: error.message };
        }
    }

    /** Força uma reconexão mantendo as credenciais (não exige novo QR Code). */
    forceReconnect(channelId, reason) {
        if (!this.channels.has(channelId) || this.connectingChannels.has(channelId) || this.reconnectTimers.has(channelId)) {
            return;
        }
        logger.warn(`[${channelId}] Forçando reconexão: ${reason}`);
        this.updateChannel(channelId, { status: 'RECONNECTING' });
        this.scheduleReconnect(channelId, 0);
    }

    /**
     * Verificação periódica: recupera canais pareados que ficaram presos
     * (socket morto com status CONNECTED, reconexão que não progrediu etc.).
     */
    runWatchdog() {
        for (const [channelId, channel] of this.channels.entries()) {
            if (!this.pairedChannels.has(channelId)
                || this.connectingChannels.has(channelId)
                || this.reconnectTimers.has(channelId)) {
                continue;
            }

            const idleMs = Date.now() - new Date(channel.lastSeen).getTime();

            if (channel.status === 'CONNECTED') {
                if (!this.isSocketOpen(channelId)) {
                    this.forceReconnect(channelId, 'status CONNECTED com WebSocket fechado');
                }
            } else if (TRANSITIONAL_STATUSES.has(channel.status) && idleMs > STUCK_THRESHOLD_MS) {
                this.forceReconnect(channelId, `preso em ${channel.status} há ${Math.round(idleMs / 1000)}s`);
            } else if (channel.status === 'FAILED' && idleMs > FAILED_RETRY_MS) {
                this.forceReconnect(channelId, 'nova tentativa após falha');
            }
        }
    }

    startWatchdog() {
        if (this.watchdogTimer) {
            return;
        }
        this.watchdogTimer = setInterval(() => {
            try {
                this.runWatchdog();
            } catch (error) {
                logger.error(`Erro no watchdog: ${error.message}`);
            }
        }, WATCHDOG_INTERVAL_MS);
        this.watchdogTimer.unref();
    }

    async restoreSession(channelId) {
        try {
            if (this.channels.has(channelId) && this.isChannelConnected(channelId)) {
                logger.info(`Canal ${channelId} já está conectado`);
                return;
            }

            if (!fs.existsSync(this.channelPath(channelId))) {
                throw new Error('Canal não encontrado');
            }

            this.channels.set(channelId, {
                status: 'RESTORING',
                url_qrcode: null,
                lastSeen: new Date()
            });

            try {
                await this.initializeSession(channelId, false);
            } catch (error) {
                // Falha momentânea (rede, disco): continua tentando em segundo plano.
                this.reconnectWithBackoff(channelId);
            }

            return {
                channelId,
                status: this.channels.get(channelId)?.status
            };
        } catch (error) {
            logger.error(`Erro ao restaurar sessão ${channelId}:`, error.message);
            throw error;
        }
    }

    /** Fecha todos os sockets sem deslogar, para o processo encerrar limpo. */
    async shutdown() {
        this.shuttingDown = true;
        if (this.watchdogTimer) {
            clearInterval(this.watchdogTimer);
            this.watchdogTimer = null;
        }
        for (const channelId of [...this.reconnectTimers.keys()]) {
            this.clearReconnectTimer(channelId);
        }
        await Promise.allSettled(
            [...this.sessions.keys()].map(channelId => this.disposeSocket(channelId, 'shutdown'))
        );
    }
}

export default new SessionManager();
