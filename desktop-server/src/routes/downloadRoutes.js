import { Router } from 'express';
import { ApiError } from '../security/ApiError.js';
import { getDownloadTicket } from '../services/downloadTicketService.js';
import { recordTransfer } from '../services/historyService.js';
import { emitDeviceEvent, emitLocalEvent } from '../services/realtimeService.js';

const PREVIEW_MIME = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  '3gp': 'video/3gpp',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  flac: 'audio/flac',
  txt: 'text/plain; charset=utf-8',
  log: 'text/plain; charset=utf-8',
  md: 'text/plain; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  json: 'application/json; charset=utf-8',
};

export function mimeTypeForFile(fileName) {
  const ext = String(fileName ?? '').split('.').pop()?.toLowerCase() ?? '';
  return PREVIEW_MIME[ext] ?? 'application/octet-stream';
}

export function createDownloadRouter() {
  const router = Router();

  router.get('/download/:token', (req, res, next) => {
    const ticket = getDownloadTicket(req.params.token);
    if (ticket.mode === 'preview') {
      next(new ApiError(404, 'DOWNLOAD_EXPIRED', 'Ce lien de téléchargement a expiré.'));
      return;
    }
    res.setHeader('X-Content-SHA256', ticket.sha256);
    res.setHeader('Cache-Control', 'no-store');
    res.on('finish', () => {
      if (ticket.recorded) return;
      // 200 = fichier complet ; 206 = plage : le transfert est terminé quand la plage atteint le dernier octet.
      let complete = res.statusCode === 200;
      if (res.statusCode === 206) {
        const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(String(res.getHeader('Content-Range') ?? ''));
        complete = Boolean(match) && Number(match[2]) === Number(match[3]) - 1;
      }
      if (!complete) return;
      ticket.recorded = true;
      recordTransfer({
        direction: 'pc_to_android',
        fileName: ticket.fileName,
        size: ticket.size,
        deviceId: ticket.deviceId,
        deviceName: ticket.deviceName,
        status: 'completed',
      })
        .then(() => {
          emitLocalEvent('history:updated', { direction: 'pc_to_android' });
          if (ticket.deviceId) emitDeviceEvent(ticket.deviceId, 'history:updated', { direction: 'pc_to_android' });
        })
        .catch((error) => console.error('Historique non enregistré :', error));
    });
    res.download(ticket.filePath, ticket.fileName, (error) => {
      if (error && !res.headersSent) next(error);
    });
  });

  router.get('/preview/:token', (req, res, next) => {
    const ticket = getDownloadTicket(req.params.token);
    if (ticket.mode !== 'preview') {
      next(new ApiError(404, 'DOWNLOAD_EXPIRED', 'Ce lien d\'aperçu a expiré.'));
      return;
    }
    const mime = ticket.mimeType ?? mimeTypeForFile(ticket.fileName);
    res.setHeader('Content-Type', mime);
    res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(ticket.fileName)}`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(ticket.filePath, (error) => {
      if (error && !res.headersSent) next(error);
    });
  });

  return router;
}
