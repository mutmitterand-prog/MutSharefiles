import { createSHA256 } from 'hash-wasm';
import { ApiError, apiRequest } from './api';
import {
  patchGlobalTransfer,
  removeGlobalTransfer,
  upsertGlobalTransfer,
} from './transferTracker';
import { createLocalId } from '@/utils/id';

interface Ticket {
  url: string;
  fileName: string;
  size: number;
  sha256: string | null;
}

interface WritableFile {
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort?(): Promise<void>;
}

interface SaveFileHandle {
  createWritable(): Promise<WritableFile>;
}

type SavePickerWindow = Window & {
  showSaveFilePicker?: (options: { suggestedName: string }) => Promise<SaveFileHandle>;
};

interface LanPluginApi {
  download?: (opts: {
    url: string;
    fileName: string;
    subFolder?: string;
    expectedSize?: number;
    expectedSha256?: string;
  }) => Promise<{ name: string; bytes: number; path: string; contentUri?: string; mimeType?: string }>;
  downloadProgress?: () => Promise<{
    downloading: boolean;
    done: number;
    total: number;
    speed: number;
    name: string;
  }>;
  cancelDownload?: () => Promise<void>;
  openDownloadedFile?: (opts: { contentUri: string; mimeType: string }) => Promise<void>;
}

function getLanPlugin(): LanPluginApi | null {
  const cap = (window as Window & { Capacitor?: { Plugins?: { Lan?: LanPluginApi } } }).Capacitor;
  return cap?.Plugins?.Lan ?? null;
}

export interface DownloadControl {
  paused: boolean;
  cancelled: boolean;
  abort: AbortController;
}

export type DownloadResult = 'completed' | 'cancelled' | 'native';

export interface DownloadOutcome {
  status: DownloadResult;
  fileName?: string;
  contentUri?: string;
  mimeType?: string;
}

export function createDownloadControl(): DownloadControl {
  return { paused: false, cancelled: false, abort: new AbortController() };
}

const MIME_BY_EXT: Record<string, string> = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain',
  log: 'text/plain',
  md: 'text/plain',
  csv: 'text/csv',
  json: 'application/json',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mkv: 'video/x-matroska',
  avi: 'video/x-msvideo',
  mov: 'video/quicktime',
  webm: 'video/webm',
  '3gp': 'video/3gpp',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  flac: 'audio/flac',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  heic: 'image/heic',
  gif: 'image/gif',
  bmp: 'image/bmp',
  zip: 'application/zip',
  rar: 'application/vnd.rar',
  '7z': 'application/x-7z-compressed',
  apk: 'application/vnd.android.package-archive',
};

export function guessMimeType(fileName: string): string {
  const idx = fileName.lastIndexOf('.');
  if (idx <= 0) return 'application/octet-stream';
  const ext = fileName.slice(idx + 1).toLowerCase();
  return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

export async function openNativeDownloadedFile(contentUri: string, mimeType = 'application/octet-stream'): Promise<void> {
  const lan = getLanPlugin();
  if (!lan?.openDownloadedFile) {
    throw new Error('Ouverture directe disponible uniquement dans l’application Android.');
  }
  await lan.openDownloadedFile({ contentUri, mimeType });
}

const MAX_RETRIES = 6;
// Sans sélecteur de fichier (Chrome Android), le fichier est assemblé en mémoire : limité à 256 Mo.
// Au-delà, le téléchargement est confié au gestionnaire du navigateur (écriture directe sur le disque).
const MEMORY_DOWNLOAD_LIMIT = 256 * 1024 * 1024;

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function requestTicket(source: Record<string, string>, token: string): Promise<Ticket> {
  return apiRequest<Ticket>('/api/device/downloads', { method: 'POST', body: source, token });
}

function startNativeDownload(ticket: Ticket): void {
  const link = document.createElement('a');
  link.href = ticket.url;
  link.download = ticket.fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

export async function createPreviewTicket(
  source: { source: 'outbox'; id: string } | { source: 'folder'; root: string; path: string },
  token: string,
): Promise<{ url: string; fileName: string; size: number; mimeType: string }> {
  return apiRequest<{ url: string; fileName: string; size: number; mimeType: string }>('/api/device/previews', {
    method: 'POST',
    body: source,
    token,
  });
}

/**
 * Télécharge un fichier du PC sans le charger entièrement en mémoire lorsque le navigateur ou l'APK le permet,
 * avec reprise automatique (requêtes Range) après une coupure, pause, annulation, vitesse lissée et
 * vérification SHA-256 avant l'enregistrement définitif.
 */
export async function downloadToDevice(
  source: Record<string, string>,
  token: string,
  onProgress: (received: number, total: number, speedBytesPerSec: number) => void,
  control: DownloadControl = createDownloadControl(),
  subFolder = '',
): Promise<DownloadOutcome> {
  if (control.cancelled) return { status: 'cancelled' };
  let ticket = await requestTicket(source, token);
  if (control.cancelled) return { status: 'cancelled' };
  const expected = { size: ticket.size, sha256: ticket.sha256 ?? '' };
  const guessedMime = guessMimeType(ticket.fileName);

  // Dans l'APK Android, téléchargement direct en flux dans le processus de l'app (WifiBinder, 100 % hors ligne).
  const lan = getLanPlugin();
  if (lan?.download) {
    const transferId = `download-${createLocalId()}`;
    upsertGlobalTransfer({
      id: transferId,
      direction: 'download',
      fileName: ticket.fileName,
      transferred: 0,
      total: expected.size,
      speed: 0,
      status: 'active',
    });

    const onAbort = () => {
      void lan.cancelDownload?.().catch(() => undefined);
    };
    control.abort.signal.addEventListener('abort', onAbort, { once: true });

    const progressTimer = window.setInterval(() => {
      if (!lan.downloadProgress) return;
      void lan
        .downloadProgress()
        .then((p) => {
          if (!p.downloading) return;
          const total = p.total > 0 ? p.total : expected.size;
          onProgress(p.done, total, p.speed);
          patchGlobalTransfer(transferId, {
            transferred: p.done,
            total,
            speed: p.speed,
            status: 'active',
          });
        })
        .catch(() => undefined);
    }, 200);

    try {
      const fullUrl = new URL(ticket.url, window.location.origin).toString();
      const res = await lan.download({
        url: fullUrl,
        fileName: ticket.fileName,
        subFolder,
        expectedSize: expected.size,
        expectedSha256: expected.sha256,
      });
      onProgress(expected.size, expected.size, 0);
      return {
        status: 'completed',
        fileName: res?.name ?? ticket.fileName,
        contentUri: res?.contentUri,
        mimeType: res?.mimeType ?? guessedMime,
      };
    } catch (error) {
      if (control.cancelled) return { status: 'cancelled' };
      throw error instanceof Error ? error : new Error('Le téléchargement a échoué.');
    } finally {
      window.clearInterval(progressTimer);
      control.abort.signal.removeEventListener('abort', onAbort);
      removeGlobalTransfer(transferId);
    }
  }

  const picker = (window as SavePickerWindow).showSaveFilePicker;
  let writable: WritableFile | null = null;
  const parts: Uint8Array[] = [];
  if (typeof picker === 'function') {
    const handle = await picker.call(window, { suggestedName: ticket.fileName });
    writable = await handle.createWritable();
  } else if (ticket.size > MEMORY_DOWNLOAD_LIMIT) {
    startNativeDownload(ticket);
    return { status: 'native', fileName: ticket.fileName, mimeType: guessedMime };
  }

  const transferId = `download-${createLocalId()}`;
  upsertGlobalTransfer({
    id: transferId,
    direction: 'download',
    fileName: ticket.fileName,
    transferred: 0,
    total: expected.size,
    speed: 0,
    status: 'active',
  });

  const verifySha = Boolean(expected.sha256);
  const hasher = verifySha ? await createSHA256() : null;
  hasher?.init();
  let received = 0;
  let retries = 0;
  let smoothedSpeed = 0;
  let lastTick = performance.now();
  let lastGlobalTick = 0;
  let lastBytes = 0;

  const discard = async () => {
    await writable?.abort?.().catch(() => undefined);
    parts.length = 0;
  };

  try {
    while (received < expected.size) {
      if (control.cancelled) {
        await discard();
        return { status: 'cancelled' };
      }
      if (control.paused) {
        onProgress(received, expected.size, 0);
        patchGlobalTransfer(transferId, {
          transferred: received,
          total: expected.size,
          speed: 0,
          status: 'paused',
        });
        await wait(250);
        continue;
      }

      let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
      try {
        const response = await fetch(ticket.url, {
          headers: received > 0 ? { Range: `bytes=${received}-` } : {},
          signal: control.abort.signal,
        });
        if (!response.ok) {
          const data = await response.json().catch(() => ({}));
          if (response.status === 404 && data.error === 'DOWNLOAD_EXPIRED') {
            // Le lien dure 10 minutes : on en demande un nouveau et on reprend à la même position.
            const fresh = await requestTicket(source, token);
            if (fresh.size !== expected.size || (expected.sha256 && fresh.sha256 && fresh.sha256 !== expected.sha256)) {
              throw new ApiError(409, 'FILE_CHANGED', 'Le fichier a été modifié sur le PC pendant le téléchargement.');
            }
            ticket = fresh;
            continue;
          }
          throw new ApiError(response.status, data.error ?? 'ERROR', data.message ?? 'Le téléchargement a été refusé par le PC.');
        }
        if (!response.body) throw new ApiError(0, 'NO_STREAM', 'Ce navigateur ne permet pas le téléchargement progressif.');
        if (received > 0 && response.status !== 206) {
          throw new ApiError(0, 'RANGE_IGNORED', 'Le PC n’a pas accepté la reprise du téléchargement. Relancez-le depuis le début.');
        }

        reader = response.body.getReader();
        for (;;) {
          if (control.cancelled || control.paused) {
            await reader.cancel().catch(() => undefined);
            break;
          }
          const { done, value } = await reader.read();
          if (done) break;
          received += value.byteLength;
          if (received > expected.size) throw new ApiError(0, 'TOO_LARGE', 'Le fichier reçu dépasse la taille annoncée.');
          hasher?.update(value);
          if (writable) await writable.write(value);
          else parts.push(value);
          retries = 0;

          const now = performance.now();
          if (now - lastTick >= 500) {
            const instant = ((received - lastBytes) / (now - lastTick)) * 1000;
            smoothedSpeed = smoothedSpeed === 0 ? instant : smoothedSpeed * 0.7 + instant * 0.3;
            lastTick = now;
            lastBytes = received;
          }
          if (now - lastGlobalTick >= 120 || received >= expected.size) {
            lastGlobalTick = now;
            patchGlobalTransfer(transferId, {
              transferred: received,
              total: expected.size,
              speed: smoothedSpeed,
              status: 'active',
            });
          }
          onProgress(received, expected.size, smoothedSpeed);
        }
      } catch (error) {
        await reader?.cancel().catch(() => undefined);
        if (control.cancelled) continue;
        if (error instanceof ApiError) throw error;
        // Coupure réseau : on reprend à la position déjà reçue, jusqu'à MAX_RETRIES fois de suite.
        retries += 1;
        smoothedSpeed = 0;
        if (retries > MAX_RETRIES) {
          throw new Error('Connexion perdue pendant le téléchargement. Relancez-le : la progression sera perdue.');
        }
        await wait(Math.min(1000 * 2 ** retries, 8000));
      }
    }

    if (received !== expected.size) throw new Error('Le fichier reçu est incomplet. Relancez le téléchargement.');
    if (hasher && expected.sha256 && hasher.digest('hex') !== expected.sha256) {
      throw new Error('La vérification SHA-256 a échoué. Le fichier n’a pas été enregistré.');
    }

    if (writable) {
      await writable.close();
      return { status: 'completed', fileName: ticket.fileName, mimeType: guessedMime };
    }
    const blob = new Blob(parts as BlobPart[], { type: guessedMime });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = ticket.fileName;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
    parts.length = 0;
    return { status: 'completed', fileName: ticket.fileName, mimeType: guessedMime };
  } catch (error) {
    await discard();
    throw error;
  } finally {
    removeGlobalTransfer(transferId);
  }
}

export interface FolderTreeEntry {
  path: string;
  relativeDir: string;
  name: string;
  size: number;
}

export interface FolderDownloadProgress {
  doneFiles: number;
  totalFiles: number;
  receivedBytes: number;
  totalBytes: number;
  currentFile: string;
}

export async function downloadFolderToDevice(
  rootId: string,
  folderPath: string,
  folderName: string,
  token: string,
  onProgress: (progress: FolderDownloadProgress) => void,
  control: DownloadControl = createDownloadControl(),
): Promise<{ status: 'completed' | 'cancelled'; filesCount: number; folderName: string; truncated: boolean }> {
  const tree = await apiRequest<{ files: FolderTreeEntry[]; totalBytes: number; truncated: boolean }>(
    `/api/device/files/tree?root=${encodeURIComponent(rootId)}&path=${encodeURIComponent(folderPath)}`,
    { token, signal: control.abort.signal },
  );

  const files = tree.files ?? [];
  if (files.length === 0) {
    return { status: 'completed', filesCount: 0, folderName, truncated: Boolean(tree.truncated) };
  }

  const cleanFolder = folderName.replace(/[\\/:*?"<>|]/g, '_').trim() || 'Dossier';
  let completedBytes = 0;
  let doneFiles = 0;

  for (const file of files) {
    if (control.cancelled) {
      return { status: 'cancelled', filesCount: doneFiles, folderName: cleanFolder, truncated: Boolean(tree.truncated) };
    }
    const subFolder = file.relativeDir ? `${cleanFolder}/${file.relativeDir}` : cleanFolder;
    onProgress({
      doneFiles,
      totalFiles: files.length,
      receivedBytes: completedBytes,
      totalBytes: tree.totalBytes,
      currentFile: file.name,
    });
    const outcome = await downloadToDevice(
      { source: 'folder', root: rootId, path: file.path },
      token,
      (received) => {
        onProgress({
          doneFiles,
          totalFiles: files.length,
          receivedBytes: completedBytes + received,
          totalBytes: tree.totalBytes,
          currentFile: file.name,
        });
      },
      control,
      subFolder,
    );
    if (outcome.status === 'cancelled') {
      return { status: 'cancelled', filesCount: doneFiles, folderName: cleanFolder, truncated: Boolean(tree.truncated) };
    }
    completedBytes += file.size;
    doneFiles += 1;
  }

  onProgress({
    doneFiles,
    totalFiles: files.length,
    receivedBytes: tree.totalBytes,
    totalBytes: tree.totalBytes,
    currentFile: '',
  });
  return { status: 'completed', filesCount: doneFiles, folderName: cleanFolder, truncated: Boolean(tree.truncated) };
}

