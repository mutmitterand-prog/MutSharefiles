import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Router } from 'express';
import { ApiError } from '../security/ApiError.js';
import { resolveExistingInside } from '../security/paths.js';
import { requireLocal } from '../middleware/auth.js';
import { getLocalIPv4Addresses } from '../services/networkService.js';
import {
  decidePairingRequest,
  getCurrentPairing,
  listPendingRequests,
  renewPairing,
} from '../services/pairingService.js';
import { buildPairingPayload } from '../services/pairingPresenter.js';
import { listDevices, removeDevice } from '../services/deviceService.js';
import {
  addSharedFolder,
  findSharedFolder,
  getSettings,
  removeSharedFolder,
  setPrimarySharedFolder,
  updateComputerName,
} from '../services/settingsService.js';
import { getFileMetadata, listFolder, mutateFile, searchFiles, resolveFileInFolder } from '../services/fileBrowserService.js';
import { contentDispositionHeader, mimeTypeForFile } from './downloadRoutes.js';
import { deleteOutboxItem, listOutbox } from '../services/outboxService.js';
import { listHistory } from '../services/historyService.js';
import { getDiskSpace } from '../services/diskService.js';
import { attachSseStream, emitAllDevicesEvent, emitLocalEvent } from '../services/realtimeService.js';
import { createUploadRouter } from './transferRoutes.js';
import {
  analyzeFileWithAi,
  applyOrganizationSuggestion,
  diagnoseTransferIssue,
  smartSearchFiles,
  suggestOrganization,
} from '../services/aiService.js';
import { PORT } from '../config.js';

export function createLocalRouter({ onShutdown }) {
  const router = Router();
  router.use(requireLocal);

  router.get('/events', (req, res) => {
    attachSseStream(req, res, { scope: 'local' });
  });

  router.get('/overview', async (req, res) => {
    const settings = await getSettings();
    const devices = await listDevices();
    const pairing = getCurrentPairing() ?? renewPairing();
    const pairingPayload = pairing ? await buildPairingPayload(pairing.token, pairing.expiresAt) : null;
    const outbox = await listOutbox();
    res.json({
      computerName: settings.computerName,
      port: PORT,
      ips: getLocalIPv4Addresses(),
      startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
      serverStatus: 'running',
      devicesCount: devices.length,
      pendingRequests: listPendingRequests().length,
      outboxCount: outbox.length,
      pairing: pairingPayload,
      disks: await getDiskSpace(settings.sharedFolders),
    });
  });

  router.post('/pairing/renew', async (req, res) => {
    const pairing = renewPairing();
    res.json(await buildPairingPayload(pairing.token, pairing.expiresAt));
  });

  router.get('/pairing/requests', (req, res) => {
    res.json({ items: listPendingRequests() });
  });

  router.post('/pairing/requests/:id/decision', async (req, res) => {
    if (typeof req.body?.accept !== 'boolean') {
      throw new ApiError(400, 'INVALID_DECISION', 'Décision invalide.');
    }
    await decidePairingRequest(req.params.id, req.body.accept);
    res.json({ ok: true });
  });

  router.get('/devices', async (req, res) => {
    res.json({ items: await listDevices() });
  });

  router.delete('/devices/:id', async (req, res) => {
    await removeDevice(req.params.id);
    res.json({ ok: true });
  });

  router.get('/settings', async (req, res) => {
    const settings = await getSettings();
    res.json({ computerName: settings.computerName, port: PORT, sharedFolders: settings.sharedFolders });
  });

  router.put('/settings/computer-name', async (req, res) => {
    await updateComputerName(req.body?.computerName);
    res.json({ ok: true });
  });

  router.post('/settings/shared-folders', async (req, res) => {
    await addSharedFolder({ label: req.body?.label, folderPath: req.body?.path });
    emitLocalEvent('settings:updated', {});
    emitAllDevicesEvent('files:updated', {});
    res.status(201).json({ ok: true });
  });

  router.put('/settings/shared-folders/:id/primary', async (req, res) => {
    await setPrimarySharedFolder(req.params.id);
    emitLocalEvent('settings:updated', {});
    emitAllDevicesEvent('files:updated', {});
    res.json({ ok: true });
  });

  router.post('/settings/browse-folder', async (req, res) => {
    if (process.platform !== 'win32') {
      res.json({ unsupported: true, cancelled: true, path: null });
      return;
    }
    const psScript = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
      "$dlg.Description = 'Choisissez un dossier a partager avec TRANSFERT'",
      '$dlg.ShowNewFolderButton = $true',
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      'if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dlg.SelectedPath }',
    ].join('; ');
    const selected = await new Promise((resolve, reject) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-STA', '-Command', psScript],
        { windowsHide: true, timeout: 120000 },
        (error, stdout) => {
          if (error) {
            reject(new ApiError(500, 'BROWSE_FAILED', 'Impossible d\'ouvrir le sélecteur de dossier Windows.'));
            return;
          }
          resolve(String(stdout ?? '').trim());
        },
      );
    });
    if (!selected) {
      res.json({ cancelled: true, path: null });
      return;
    }
    res.json({ cancelled: false, path: selected });
  });

  router.delete('/settings/shared-folders/:id', async (req, res) => {
    await removeSharedFolder(req.params.id);
    emitLocalEvent('settings:updated', {});
    emitAllDevicesEvent('files:updated', {});
    res.json({ ok: true });
  });

  router.get('/files', async (req, res) => {
    res.json(await listFolder(String(req.query.root ?? ''), String(req.query.path ?? ''), { includeDiskPath: true }));
  });

  router.get('/files/download', async (req, res, next) => {
    try {
      const file = await resolveFileInFolder(String(req.query.root ?? ''), String(req.query.path ?? ''));
      const mime = mimeTypeForFile(file.name);
      res.setHeader('Content-Type', mime);
      res.setHeader('Content-Disposition', contentDispositionHeader('attachment', file.name));
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'no-store');
      res.sendFile(file.filePath, { headers: { 'Content-Type': mime } }, (error) => {
        if (error && !res.headersSent) next(error);
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/files/open-location', async (req, res) => {
    const folder = await findSharedFolder(String(req.body?.rootId ?? ''));
    const target = await resolveExistingInside(folder.path, String(req.body?.path ?? ''));
    const stats = await fs.lstat(target);
    if (stats.isSymbolicLink()) {
      throw new ApiError(403, 'SYMLINK_FORBIDDEN', 'Les liens symboliques ne sont pas autorisés dans un dossier partagé.');
    }
    const select = Boolean(req.body?.select) && stats.isFile();
    const dirTarget = stats.isDirectory() ? target : path.dirname(target);
    if (process.platform === 'win32') {
      const args = select ? [`/select,${target}`] : [dirTarget];
      execFile('explorer.exe', args, { windowsHide: false }, () => {});
    } else if (process.platform === 'darwin') {
      const args = select ? ['-R', target] : [dirTarget];
      execFile('open', args, () => {});
    } else {
      execFile('xdg-open', [dirTarget], () => {});
    }
    res.json({ ok: true, path: target });
  });

  router.get('/files/search', async (req, res) => {
    res.json(await searchFiles(String(req.query.root ?? ''), String(req.query.q ?? '')));
  });

  router.post('/files/operations', async (req, res) => {
    const { rootId, operation, ...payload } = req.body ?? {};
    const out = await mutateFile(String(rootId ?? ''), String(operation ?? ''), payload);
    emitLocalEvent('files:updated', { rootId });
    emitAllDevicesEvent('files:updated', { rootId });
    res.json(out);
  });

  router.get('/files/info', async (req, res) => {
    res.json(await getFileMetadata(String(req.query.root ?? ''), String(req.query.path ?? '')));
  });

  router.get('/files/preview', async (req, res, next) => {
    try {
      const file = await resolveFileInFolder(String(req.query.root ?? ''), String(req.query.path ?? ''));
      const extension = file.name.split('.').pop()?.toLowerCase() ?? '';
      const types = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', pdf: 'application/pdf', mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4' };
      res.setHeader('Content-Type', types[extension] ?? 'application/octet-stream');
      res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(file.name)}`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.sendFile(file.filePath, (error) => { if (error && !res.headersSent) next(error); });
    } catch (error) { next(error); }
  });

  router.post('/ai/search', async (req, res) => {
    const { rootId, query } = req.body ?? {};
    res.json(await smartSearchFiles(String(rootId ?? ''), String(query ?? '')));
  });

  router.post('/ai/analyze-file', async (req, res) => {
    const { rootId, path: filePath } = req.body ?? {};
    res.json(await analyzeFileWithAi(String(rootId ?? ''), String(filePath ?? '')));
  });

  router.post('/ai/organize', async (req, res) => {
    const { rootId, path: folderPath } = req.body ?? {};
    res.json(await suggestOrganization(String(rootId ?? ''), String(folderPath ?? '')));
  });

  router.post('/ai/organize/apply', async (req, res) => {
    const { rootId, sourcePath, targetFolder, suggestedName } = req.body ?? {};
    res.json(
      await applyOrganizationSuggestion(
        String(rootId ?? ''),
        String(sourcePath ?? ''),
        String(targetFolder ?? ''),
        String(suggestedName ?? ''),
      ),
    );
  });

  router.post('/ai/diagnose', async (req, res) => {
    const { issue, context } = req.body ?? {};
    res.json(await diagnoseTransferIssue(String(issue ?? ''), context));
  });

  router.get('/outbox', async (req, res) => {
    res.json({ items: await listOutbox() });
  });

  router.delete('/outbox/:id', async (req, res) => {
    await deleteOutboxItem(req.params.id);
    res.json({ ok: true });
  });

  router.get('/history', async (req, res) => {
    res.json({ items: (await listHistory()).slice(0, 500) });
  });

  router.post('/shutdown', (req, res) => {
    res.json({ ok: true });
    setTimeout(() => onShutdown(), 200);
  });

  router.use(createUploadRouter('outbox'));

  return router;
}
