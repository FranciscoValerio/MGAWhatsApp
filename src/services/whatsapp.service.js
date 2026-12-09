import sessionManager from '../sessions/manager.js';
import axios from 'axios';
import path from 'path';
import { logger } from '../utils/logger.js';

class WhatsAppService {
    constructor() {
        this.lastMessageTime = new Map();
        this.MIN_DELAY_MS = 1000; // Delay mínimo entre mensagens
        this.jidCache = new Map();
        this.JID_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
        this.JID_CACHE_MAX = 5000;
        this.QUERY_TIMEOUT_MS = 20_000;
        this.SEND_TIMEOUT_MS = 45_000;
        this.MEDIA_TIMEOUT_MS = 120_000;
    }

    /**
     * Valida o canal, resolve o JID real do destinatário e devolve o socket.
     * O JID vem do próprio WhatsApp (onWhatsApp), o que resolve o 9º dígito.
     */
    async prepareSend(channelId, to) {
        if (!(await sessionManager.waitUntilConnected(channelId))) {
            throw new Error('CHANNEL_NOT_CONNECTED');
        }

        const socket = sessionManager.getSocket(channelId);
        if (!socket?.user || !sessionManager.isSocketOpen(channelId)) {
            sessionManager.forceReconnect(channelId, 'socket indisponível no momento do envio');
            throw new Error('CHANNEL_NOT_CONNECTED');
        }

        await this.applyMessageDelay(channelId);

        const jid = await this.resolveJid(channelId, socket, to);
        return { socket, jid };
    }

    async resolveJid(channelId, socket, to) {
        const formattedNumber = this.formatWhatsAppNumber(to);
        const cacheKey = `${channelId}:${formattedNumber}`;

        const cached = this.jidCache.get(cacheKey);
        if (cached && cached.expires > Date.now()) {
            return cached.jid;
        }

        const results = await this.withTimeout(
            socket.onWhatsApp(formattedNumber), this.QUERY_TIMEOUT_MS, 'QUERY_TIMEOUT'
        );
        const found = results?.[0];
        if (!found?.exists || !found.jid) {
            throw new Error('INVALID_WHATSAPP_NUMBER');
        }

        if (this.jidCache.size >= this.JID_CACHE_MAX) {
            this.jidCache.delete(this.jidCache.keys().next().value);
        }
        this.jidCache.set(cacheKey, { jid: found.jid, expires: Date.now() + this.JID_CACHE_TTL_MS });
        logger.info(`[${channelId}] JID confirmado: ${to} -> ${found.jid}`);
        return found.jid;
    }

    async dispatch(channelId, socket, jid, content, timeoutMs = this.SEND_TIMEOUT_MS) {
        const result = await this.withTimeout(socket.sendMessage(jid, content), timeoutMs, 'SEND_TIMEOUT');
        if (!result?.key?.id) {
            throw new Error('SEND_FAILED');
        }
        sessionManager.storeMessage(channelId, result);
        this.lastMessageTime.set(channelId, Date.now());
        return result;
    }

    withTimeout(promise, ms, code) {
        let timer;
        const timeout = new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(code)), ms);
        });
        return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer));
    }

    /** Normaliza erros de envio e dispara reconexão quando a conexão caiu. */
    handleSendError(channelId, label, error) {
        const message = error?.message || '';
        logger.error(`Erro ao enviar ${label} (${channelId}): ${message}`);

        const connectionLost = message.includes('Connection Closed')
            || message.includes('Connection Terminated')
            || message.includes('not-authorized')
            || message.includes('Stream Errored');
        const timedOut = message === 'SEND_TIMEOUT' || message === 'QUERY_TIMEOUT' || message.includes('Timed Out');

        if (connectionLost || (timedOut && !sessionManager.isSocketOpen(channelId))) {
            sessionManager.forceReconnect(channelId, `falha de envio: ${message}`);
            return new Error('CHANNEL_NOT_CONNECTED');
        }
        return error;
    }

    buildFileContent(fileBuffer, fileName, mimetype, caption) {
        const fileExtension = path.extname(fileName).toLowerCase();
        const mimeType = mimetype || this.getMimeType(fileExtension);

        if (this.isImageType(fileExtension)) {
            return { image: fileBuffer, caption };
        }
        if (this.isVideoType(fileExtension)) {
            return { video: fileBuffer, caption };
        }
        if (this.isAudioType(fileExtension)) {
            return { audio: fileBuffer, mimetype: mimeType };
        }
        return { document: fileBuffer, mimetype: mimeType, fileName, caption };
    }

    async sendTextMessage(channelId, to, message) {
        try {
            const { socket, jid } = await this.prepareSend(channelId, to);
            const result = await this.dispatch(channelId, socket, jid, { text: message });
            logger.info(`Mensagem enviada para ${to} via canal ${channelId} (${result.key.id})`);

            return {
                success: true,
                messageId: result.key.id,
                to: jid,
                message
            };
        } catch (error) {
            throw this.handleSendError(channelId, 'mensagem', error);
        }
    }

    async sendDocument(channelId, to, fileUrl, fileName, caption = '') {
        try {
            const fileBuffer = await this.downloadFile(fileUrl);
            const { socket, jid } = await this.prepareSend(channelId, to);
            const content = this.buildFileContent(fileBuffer, fileName, null, caption);
            const result = await this.dispatch(channelId, socket, jid, content, this.MEDIA_TIMEOUT_MS);
            logger.info(`Arquivo ${fileName} enviado para ${to} via canal ${channelId}`);

            return {
                success: true,
                messageId: result.key.id,
                to: jid,
                fileName,
                caption
            };
        } catch (error) {
            throw this.handleSendError(channelId, 'documento', error);
        }
    }

    async sendImage(channelId, to, imageUrl, caption = '') {
        try {
            const { socket, jid } = await this.prepareSend(channelId, to);
            const result = await this.dispatch(
                channelId, socket, jid, { image: { url: imageUrl }, caption }, this.MEDIA_TIMEOUT_MS
            );
            logger.info(`Imagem enviada para ${to} via canal ${channelId}`);

            return {
                success: true,
                messageId: result.key.id,
                to: jid,
                imageUrl,
                caption
            };
        } catch (error) {
            throw this.handleSendError(channelId, 'imagem', error);
        }
    }

    async sendImageBase64(channelId, to, base64Data, caption = '') {
        try {
            const imageBuffer = this.base64ToBuffer(base64Data);
            const { socket, jid } = await this.prepareSend(channelId, to);
            const result = await this.dispatch(
                channelId, socket, jid, { image: imageBuffer, caption }, this.MEDIA_TIMEOUT_MS
            );
            logger.info(`Imagem (base64) enviada para ${to} via canal ${channelId}`);

            return {
                success: true,
                messageId: result.key.id,
                to: jid,
                caption
            };
        } catch (error) {
            throw this.handleSendError(channelId, 'imagem base64', error);
        }
    }

    async sendDocumentBase64(channelId, to, base64Data, fileName, mimetype, caption = '') {
        try {
            const fileBuffer = this.base64ToBuffer(base64Data);
            const { socket, jid } = await this.prepareSend(channelId, to);
            const content = this.buildFileContent(fileBuffer, fileName, mimetype, caption);
            const result = await this.dispatch(channelId, socket, jid, content, this.MEDIA_TIMEOUT_MS);
            logger.info(`Documento ${fileName} (base64) enviado para ${to} via canal ${channelId}`);

            return {
                success: true,
                messageId: result.key.id,
                to: jid,
                fileName,
                caption
            };
        } catch (error) {
            throw this.handleSendError(channelId, 'documento base64', error);
        }
    }

    base64ToBuffer(base64String) {
        const base64Data = base64String.replace(/^data:[^;]+;base64,/, '');
        const buffer = Buffer.from(base64Data, 'base64');
        if (buffer.length === 0) {
            throw new Error('EMPTY_FILE');
        }
        return buffer;
    }

    async checkNumber(channelId, number) {
        try {
            if (!(await sessionManager.waitUntilConnected(channelId))) {
                throw new Error('CHANNEL_NOT_CONNECTED');
            }

            const socket = sessionManager.getSocket(channelId);
            if (!socket) {
                throw new Error('CHANNEL_NOT_CONNECTED');
            }

            const formattedNumber = this.formatWhatsAppNumber(number);
            const results = await this.withTimeout(
                socket.onWhatsApp(formattedNumber), this.QUERY_TIMEOUT_MS, 'QUERY_TIMEOUT'
            );
            const result = results?.[0];

            return {
                exists: Boolean(result?.exists),
                jid: result?.jid || formattedNumber
            };
        } catch (error) {
            logger.error(`Erro ao verificar número (${channelId}):`, error.message);
            return { exists: false, jid: null };
        }
    }

    async downloadFile(url) {
        try {
            const response = await axios({
                method: 'GET',
                url: url,
                responseType: 'arraybuffer',
                timeout: 30000
            });
            return Buffer.from(response.data);
        } catch (error) {
            logger.error(`Erro ao baixar arquivo ${url}:`, error.message);
            throw new Error('DOWNLOAD_FAILED');
        }
    }

    formatWhatsAppNumber(number) {
        let cleanNumber = number.replace(/\D/g, '');

        if (!cleanNumber.startsWith('55')) {
            cleanNumber = '55' + cleanNumber;
        }

        return cleanNumber + '@s.whatsapp.net';
    }

    getMimeType(extension) {
        const mimeTypes = {
            '.pdf': 'application/pdf',
            '.doc': 'application/msword',
            '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            '.xls': 'application/vnd.ms-excel',
            '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            '.txt': 'text/plain',
            '.xml': 'application/xml',
            '.zip': 'application/zip',
            '.jpg': 'image/jpeg',
            '.jpeg': 'image/jpeg',
            '.png': 'image/png',
            '.gif': 'image/gif',
            '.webp': 'image/webp',
            '.mp4': 'video/mp4',
            '.mp3': 'audio/mpeg',
            '.ogg': 'audio/ogg'
        };
        return mimeTypes[extension] || 'application/octet-stream';
    }

    isImageType(extension) {
        return ['.jpg', '.jpeg', '.png', '.gif', '.webp'].includes(extension);
    }

    isVideoType(extension) {
        return ['.mp4', '.avi', '.mov'].includes(extension);
    }

    isAudioType(extension) {
        return ['.mp3', '.ogg', '.wav', '.m4a'].includes(extension);
    }

    async applyMessageDelay(channelId) {
        const lastTime = this.lastMessageTime.get(channelId);
        if (lastTime) {
            const elapsed = Date.now() - lastTime;
            if (elapsed < this.MIN_DELAY_MS) {
                const delay = this.MIN_DELAY_MS - elapsed;
                await new Promise(resolve => setTimeout(resolve, delay));
            }
        }
    }

    isValidWhatsAppNumber(number) {
        const cleanNumber = number.replace(/\D/g, '');
        return cleanNumber.length >= 10 && cleanNumber.length <= 15;
    }
}

export default new WhatsAppService();
