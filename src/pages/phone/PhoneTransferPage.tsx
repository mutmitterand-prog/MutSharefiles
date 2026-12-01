import { useEffect, useState } from 'react';
import type { InputHTMLAttributes } from 'react';
import { CheckCircle2, Download, ExternalLink, Eye, FileUp, Loader2, Pause, Play, RotateCcw, Share2, Upload, XCircle } from 'lucide-react';
import { MediaPreviewModal, type PreviewTarget } from '@/components/MediaPreviewModal';
import { Badge, Button, Card, EmptyState, PageHeader, ProgressBar, ErrorBanner } from '@/components/ui';
import { UploadQueue } from '@/components/UploadQueue';
import { useDownloadQueue, type DownloadQueueItem } from '@/hooks/useDownloadQueue';
import { usePolling } from '@/hooks/usePolling';
import { useRealtimeEvents } from '@/hooks/useRealtimeEvents';
import { useUploadQueue } from '@/hooks/useUploadQueue';
import { apiRequest, formatBytes, formatDate, formatEta, formatSpeed } from '@/services/api';
import {
  createPreviewTicket,
  openNativeDownloadedFile,
} from '@/services/download';
import {
  cancelNativeShareUpload,
  clearPendingAndroidShares,
  getNativeShareProgress,
  getPendingAndroidShares,
  hasNativeApp,
  sendPendingAndroidSharesToPc,
  type PendingShareItem,
} from '@/services/nativeBridge';
import type { OutboxItem, SharedFolder } from '@/types';

type Tab = 'send' | 'receive';

interface Props {
  token: string;
}

export default function PhoneTransferPage({ token }: Props) {
  const [tab, setTab] = useState<Tab>('send');
  return (
    <>
      <PageHeader title="Transfert" subtitle="Envoyez vers le PC ou récupérez les fichiers mis à disposition." />
      <div className="mb-6 grid grid-cols-2 gap-3">
        <TabButton active={tab === 'send'} onClick={() => setTab('send')} label="Envoyer au PC" />
        <TabButton active={tab === 'receive'} onClick={() => setTab('receive')} label="Recevoir du PC" />
      </div>
      {tab === 'send' ? <SendToPc token={token} /> : <ReceiveFromPc token={token} />}
    </>
  );
}

function TabButton({ active, onClick, label }: { active: boolean; onClick: () => void; label: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`min-h-[44px] rounded-xl border px-4 py-3 text-sm font-medium transition ${
        active
          ? 'border-teal-500 bg-teal-50 text-teal-700 dark:bg-teal-500/10 dark:text-teal-300'
          : 'border-slate-200 bg-white text-slate-600 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300'
      }`}
    >
      {label}
    </button>
  );
}

function SendToPc({ token }: Props) {
  const directoryPickerProps = { webkitdirectory: '' } as InputHTMLAttributes<HTMLInputElement> & { webkitdirectory?: string };
  const roots = usePolling(() => apiRequest<{ items: SharedFolder[] }>('/api/device/roots', { token }), 60000, [token]);
  const [selectedRootId, setSelectedRootId] = useState<string>('');
  const [targetSubfolder, setTargetSubfolder] = useState<string>('');
  const availableRoots = roots.data?.items ?? [];
  const activeRoot = availableRoots.find((r) => r.id === selectedRootId) ?? availableRoots[0];
  const rootId = activeRoot?.id;
  const cleanFolder = targetSubfolder.trim().replace(/^[/\\]+|[/\\]+$/g, '');
  const queue = useUploadQueue({
    basePath: '/api/device/uploads',
    token,
    meta: { rootId, folder: cleanFolder },
  });

  const [pendingShares, setPendingShares] = useState<PendingShareItem[]>([]);
  const [shareSending, setShareSending] = useState(false);
  const [shareStatus, setShareStatus] = useState<{ done: number; total: number; name: string } | null>(null);
  const [shareMessage, setShareMessage] = useState<string | null>(null);
  const [shareError, setShareError] = useState<string | null>(null);

  useEffect(() => {
    if (!hasNativeApp()) return;
    void getPendingAndroidShares().then(setPendingShares);
  }, []);

  const sendShares = async () => {
    if (!rootId || shareSending) return;
    setShareSending(true);
    setShareError(null);
    setShareMessage(null);
    const timer = window.setInterval(() => {
      void getNativeShareProgress().then((p) => {
        if (p?.sharing) setShareStatus({ done: p.done, total: p.total, name: p.name });
      });
    }, 300);
    try {
      const res = await sendPendingAndroidSharesToPc(token, rootId);
      setPendingShares([]);
      const destName = activeRoot ? ` dans « ${activeRoot.label} »` : '';
      setShareMessage(`${res.files} fichier(s) partagé(s) envoyé(s) sur le PC${destName} (${formatBytes(res.bytes)}).`);
    } catch (err) {
      setShareError(err instanceof Error ? err.message : "Échec de l'envoi des fichiers partagés.");
    } finally {
      window.clearInterval(timer);
      setShareSending(false);
      setShareStatus(null);
    }
  };

  const dismissShares = async () => {
    await clearPendingAndroidShares();
    setPendingShares([]);
  };

  return (
    <div className="space-y-5">
      {pendingShares.length > 0 && (
        <Card className="border-teal-200 bg-teal-50/50 dark:border-teal-800 dark:bg-teal-500/5">
          <div className="mb-3 flex items-center gap-2 text-teal-800 dark:text-teal-200">
            <Share2 size={18} />
            <h2 className="font-semibold">Fichiers partagés vers TRANSFERT ({pendingShares.length})</h2>
          </div>
          <ul className="mb-4 max-h-36 space-y-1 overflow-y-auto text-xs text-slate-600 dark:text-slate-300">
            {pendingShares.map((item) => (
              <li key={item.filePath} className="flex justify-between gap-2">
                <span className="truncate font-medium">{item.name}</span>
                <span className="shrink-0 tabular-nums">{formatBytes(item.size)}</span>
              </li>
            ))}
          </ul>
          {shareError && <div className="mb-3"><ErrorBanner message={shareError} /></div>}
          {shareStatus && (
            <div className="mb-3 space-y-1.5">
              <ProgressBar value={shareStatus.total > 0 ? (shareStatus.done / shareStatus.total) * 100 : 0} />
              <div className="flex justify-between text-xs text-slate-500 tabular-nums">
                <span className="truncate">{shareStatus.name}</span>
                <span>{formatBytes(shareStatus.done)} / {formatBytes(shareStatus.total)}</span>
              </div>
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => void sendShares()} disabled={!rootId || shareSending} className="min-h-[44px]">
              {shareSending ? <Loader2 size={16} className="animate-spin" /> : <Upload size={16} />}
              {shareSending ? 'Envoi en cours…' : 'Envoyer au PC'}
            </Button>
            {shareSending ? (
              <Button variant="ghost" onClick={() => void cancelNativeShareUpload()} className="min-h-[44px] text-rose-600">
                <XCircle size={16} /> Annuler
              </Button>
            ) : (
              <Button variant="secondary" onClick={() => void dismissShares()} className="min-h-[44px]">
                Ignorer
              </Button>
            )}
          </div>
        </Card>
      )}

      {shareMessage && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800 dark:border-emerald-800 dark:bg-emerald-500/10 dark:text-emerald-200">
          {shareMessage}
        </div>
      )}

      <Card>
        {activeRoot && (
          <div className="mb-4 space-y-3 rounded-xl border border-slate-200 bg-slate-50 p-3.5 text-sm dark:border-slate-800 dark:bg-slate-800/50">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-slate-600 dark:text-slate-300">Dossier de destination sur le PC :</span>
              {availableRoots.length > 1 ? (
                <select
                  value={activeRoot.id}
                  onChange={(event) => setSelectedRootId(event.target.value)}
                  className="min-h-[40px] rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium dark:border-slate-700 dark:bg-slate-900"
                >
                  {availableRoots.map((root) => (
                    <option key={root.id} value={root.id}>{root.label}</option>
                  ))}
                </select>
              ) : (
                <strong className="text-teal-700 dark:text-teal-300">{activeRoot.label}</strong>
              )}
            </div>
            <label className="block space-y-1">
              <span className="text-xs text-slate-500 dark:text-slate-400">Sous-dossier sur le PC (facultatif)</span>
              <input
                type="text"
                value={targetSubfolder}
                onChange={(event) => setTargetSubfolder(event.target.value)}
                placeholder="Ex : Photos ou Documents/2026"
                className="min-h-[40px] w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm outline-none focus:border-teal-500 dark:border-slate-700 dark:bg-slate-900"
              />
            </label>
          </div>
        )}
        <label className="flex cursor-pointer flex-col items-center gap-3 rounded-xl border-2 border-dashed border-slate-300 px-5 py-10 text-center transition active:bg-teal-50 dark:border-slate-700 dark:active:bg-teal-500/5">
          <FileUp size={36} className="text-teal-600 dark:text-teal-400" />
          <span className="font-medium">Choisir des fichiers</span>
          <span className="text-sm text-slate-500 dark:text-slate-400">
            Ils seront enregistrés sur le PC dans « {activeRoot?.label ?? 'Reçus'}{cleanFolder ? `/${cleanFolder}` : ''} ».
          </span>
          <input
            type="file"
            multiple
            className="sr-only"
            disabled={!rootId}
            onChange={(event) => {
              const files = Array.from(event.target.files ?? []);
              if (files.length > 0) queue.enqueue(files);
              event.target.value = '';
            }}
          />
        </label>
        {roots.error && (
          <div className="mt-4"><ErrorBanner message={roots.error.message} /></div>
        )}
        {!roots.data && !roots.error && (
          <p className="mt-3 text-center text-xs text-slate-500">Préparation du dossier de réception sur le PC…</p>
        )}
        {roots.data && !rootId && (
          <div className="mt-4"><ErrorBanner message="Aucun dossier partagé n'est configuré sur le PC." /></div>
        )}
        <div className="mt-3 text-center">
          <label className="inline-flex min-h-[44px] cursor-pointer items-center gap-2 rounded-xl border border-teal-200 px-4 py-2.5 text-sm font-medium text-teal-700 hover:bg-teal-50 dark:border-teal-900 dark:text-teal-300 dark:hover:bg-teal-500/10">
            <Upload size={16} /> Envoyer un dossier complet
            <input
              type="file"
              multiple
              {...directoryPickerProps}
              className="sr-only"
              disabled={!rootId}
              onChange={(event) => {
                const files = Array.from(event.target.files ?? []);
                if (files.length > 0) queue.enqueue(files);
                event.target.value = '';
              }}
            />
          </label>
          <p className="mt-2 text-xs text-slate-500">L'arborescence et les noms sont conservés lorsque le navigateur prend en charge la sélection de dossiers. Sinon, utilisez « Choisir des fichiers ».</p>
        </div>
      </Card>

      <UploadQueue
        items={queue.items}
        onPause={queue.pause}
        onResume={queue.resume}
        onRetry={queue.retry}
        onCancel={queue.cancel}
        onReplace={(key) => queue.resolveDuplicate(key, 'overwrite')}
        onKeepBoth={(key) => queue.resolveDuplicate(key, 'rename')}
        onClear={queue.clearFinished}
      />
    </div>
  );
}

function ReceiveFromPc({ token }: Props) {
  const outbox = usePolling(() => apiRequest<{ items: OutboxItem[] }>('/api/device/outbox', { token }), 12000, [token]);
  const dlQueue = useDownloadQueue(token);
  const [error, setError] = useState<string | null>(null);
  const [previewTarget, setPreviewTarget] = useState<{ preview: PreviewTarget; item: OutboxItem } | null>(null);
  const [previewLoadingId, setPreviewLoadingId] = useState<string | null>(null);

  useRealtimeEvents('/api/device/events', token, (eventName) => {
    if (eventName === 'outbox:updated') {
      void outbox.refresh();
    }
  });

  useEffect(() => {
    const onBack = (ev: Event) => {
      if (previewTarget) {
        ev.preventDefault();
        setPreviewTarget(null);
      }
    };
    window.addEventListener('transfert:back', onBack);
    return () => window.removeEventListener('transfert:back', onBack);
  }, [previewTarget]);

  const queueByKey = new Map<string, DownloadQueueItem>();
  for (const qItem of dlQueue.items) {
    queueByKey.set(qItem.dedupKey, qItem);
  }

  const receive = (item: OutboxItem) => {
    setError(null);
    dlQueue.enqueue([
      {
        dedupKey: `outbox:${item.id}`,
        source: { source: 'outbox', id: item.id },
        fileName: item.name,
        total: item.size,
      },
    ]);
  };

  const receiveAll = () => {
    const items = outbox.data?.items ?? [];
    if (items.length === 0) return;
    setError(null);
    dlQueue.enqueue(
      items.map((item) => ({
        dedupKey: `outbox:${item.id}`,
        source: { source: 'outbox' as const, id: item.id },
        fileName: item.name,
        total: item.size,
      })),
    );
  };

  const openPreview = async (item: OutboxItem) => {
    setError(null);
    setPreviewLoadingId(item.id);
    try {
      const ticket = await createPreviewTicket({ source: 'outbox', id: item.id }, token);
      setPreviewTarget({ preview: ticket, item });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Impossible d'ouvrir l'aperçu.");
    } finally {
      setPreviewLoadingId(null);
    }
  };

  const openFile = async (contentUri: string, mimeType?: string) => {
    setError(null);
    try {
      await openNativeDownloadedFile(contentUri, mimeType);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Impossible d'ouvrir ce fichier.");
    }
  };

  const outboxItems = outbox.data?.items ?? [];
  const hasQueuedOrActive = outboxItems.some((item) => {
    const q = queueByKey.get(`outbox:${item.id}`);
    return q && (q.status === 'waiting' || q.status === 'downloading' || q.status === 'paused');
  });

  return (
    <>
      <Card>
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <p className="min-w-0 flex-1 text-sm text-slate-500 dark:text-slate-400">
            Fichiers mis à disposition par le PC. Enregistrés dans Téléchargements/TRANSFERT.
          </p>
          {outboxItems.length > 1 && (
            <Button variant="secondary" onClick={receiveAll} className="min-h-[44px] shrink-0 px-3.5 text-xs">
              <Download size={15} /> Tout recevoir ({outboxItems.length})
            </Button>
          )}
        </div>
        <div className="mb-4"><ErrorBanner message={error} /></div>
        {outboxItems.length > 0 ? (
          <ul className="divide-y divide-slate-100 dark:divide-slate-800">
            {outboxItems.map((item) => {
              const qItem = queueByKey.get(`outbox:${item.id}`);
              const isDownloading = qItem?.status === 'downloading' || qItem?.status === 'paused';
              const isWaiting = qItem?.status === 'waiting';
              const isCompleted = qItem?.status === 'completed';
              const isNative = qItem?.status === 'native';
              const isFailed = qItem?.status === 'failed';
              const pct = qItem && qItem.total > 0 ? Math.min(100, (qItem.received / qItem.total) * 100) : 0;

              return (
                <li key={item.id} className="space-y-2 py-3">
                  <div className="flex items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => void openPreview(item)}
                      className="min-h-[44px] min-w-0 flex-1 text-left"
                    >
                      <p className="truncate font-medium">{item.name}</p>
                      <p className="text-xs text-slate-500 tabular-nums">{formatBytes(item.size)} · {formatDate(item.createdAt)}</p>
                    </button>
                    <button
                      type="button"
                      title="Aperçu sans télécharger"
                      onClick={() => void openPreview(item)}
                      disabled={previewLoadingId === item.id}
                      className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-xl text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
                    >
                      {previewLoadingId === item.id ? <Loader2 size={18} className="animate-spin" /> : <Eye size={18} />}
                    </button>
                    {isWaiting ? (
                      <div className="flex shrink-0 items-center gap-1.5">
                        <Badge tone="info">En file</Badge>
                        <button
                          type="button"
                          title="Retirer de la file"
                          onClick={() => qItem && dlQueue.cancel(qItem.key)}
                          className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-500/10"
                        >
                          <XCircle size={18} />
                        </button>
                      </div>
                    ) : isDownloading && qItem ? (
                      <Badge tone={qItem.status === 'paused' ? 'warning' : 'info'}>
                        {qItem.status === 'paused' ? 'Pause' : `${Math.round(pct)} %`}
                      </Badge>
                    ) : isCompleted && qItem ? (
                      <div className="flex shrink-0 items-center gap-1.5">
                        {qItem.contentUri ? (
                          <Button variant="secondary" onClick={() => void openFile(qItem.contentUri!, qItem.mimeType)} className="min-h-[44px] px-3">
                            <ExternalLink size={15} /> Ouvrir
                          </Button>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-600 dark:text-emerald-400">
                            <CheckCircle2 size={15} /> Reçu
                          </span>
                        )}
                        <button
                          type="button"
                          title="Télécharger à nouveau"
                          onClick={() => receive(item)}
                          className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
                        >
                          <Download size={16} />
                        </button>
                      </div>
                    ) : isFailed && qItem ? (
                      <Button variant="secondary" onClick={() => dlQueue.retry(qItem.key)} className="min-h-[44px] shrink-0 px-3 text-rose-600">
                        <RotateCcw size={15} /> Réessayer
                      </Button>
                    ) : (
                      <Button variant="secondary" onClick={() => receive(item)} className="min-h-[44px] shrink-0 px-3">
                        <Download size={16} /> Recevoir
                      </Button>
                    )}
                  </div>

                  {isDownloading && qItem && (
                    <div className="space-y-2">
                      <ProgressBar value={pct} />
                      <div className="flex flex-wrap justify-between gap-2 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                        <span>{formatBytes(qItem.received)} / {formatBytes(qItem.total)} ({pct.toFixed(0)} %)</span>
                        <span>{qItem.status === 'paused' ? 'En pause' : qItem.speed > 0 ? formatSpeed(qItem.speed) : 'Démarrage…'}</span>
                        {qItem.status !== 'paused' && formatEta(qItem.total - qItem.received, qItem.speed) && (
                          <span>Environ {formatEta(qItem.total - qItem.received, qItem.speed)}</span>
                        )}
                      </div>
                      <div className="flex gap-2">
                        <Button
                          variant="secondary"
                          onClick={() => (qItem.status === 'paused' ? dlQueue.resume(qItem.key) : dlQueue.pause(qItem.key))}
                          className="min-h-[44px] py-1.5 text-xs"
                        >
                          {qItem.status === 'paused' ? <Play size={14} /> : <Pause size={14} />} {qItem.status === 'paused' ? 'Reprendre' : 'Pause'}
                        </Button>
                        <Button variant="ghost" onClick={() => dlQueue.cancel(qItem.key)} className="min-h-[44px] py-1.5 text-xs">
                          <XCircle size={14} /> Annuler
                        </Button>
                      </div>
                    </div>
                  )}

                  {isNative && (
                    <p className="text-xs text-teal-700 dark:text-teal-300">
                      Téléchargement volumineux confié au navigateur (voir la barre de notifications).
                    </p>
                  )}

                  {isFailed && qItem?.error && (
                    <p className="text-xs text-rose-600 dark:text-rose-400">{qItem.error}</p>
                  )}
                </li>
              );
            })}
          </ul>
        ) : (
          <EmptyState icon={<Upload size={22} />} title="Rien à recevoir" text="Le PC n'a mis aucun fichier à disposition pour le moment." />
        )}
        {!hasQueuedOrActive && dlQueue.items.some((i) => i.source.source === 'outbox' && ['completed', 'failed', 'cancelled', 'native'].includes(i.status)) && (
          <div className="mt-3 flex justify-end">
            <button type="button" onClick={dlQueue.clearFinished} className="text-xs text-slate-500 underline hover:text-slate-700 dark:hover:text-slate-300">
              Effacer les états terminés
            </button>
          </div>
        )}
      </Card>

      {previewTarget && (
        <MediaPreviewModal
          preview={previewTarget.preview}
          downloading={
            queueByKey.get(`outbox:${previewTarget.item.id}`)?.status === 'downloading' ||
            queueByKey.get(`outbox:${previewTarget.item.id}`)?.status === 'waiting'
          }
          onDownload={() => {
            const target = previewTarget.item;
            setPreviewTarget(null);
            receive(target);
          }}
          onClose={() => setPreviewTarget(null)}
        />
      )}
    </>
  );
}
