import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  CheckCircle2,
  ChevronRight,
  Download,
  ExternalLink,
  Eye,
  File,
  Folder,
  FolderOpen,
  Loader2,
  RotateCcw,
  Sparkles,
  XCircle,
} from 'lucide-react';
import { AiAnalyzeModal } from '@/components/AiModals';
import { MediaPreviewModal, type PreviewTarget } from '@/components/MediaPreviewModal';
import { Badge, Button, Card, EmptyState, ErrorBanner, PageHeader, ProgressBar } from '@/components/ui';
import { useDownloadQueue, type DownloadQueueItem } from '@/hooks/useDownloadQueue';
import { usePolling } from '@/hooks/usePolling';
import { useRealtimeEvents } from '@/hooks/useRealtimeEvents';
import { apiRequest, formatBytes, formatSpeed } from '@/services/api';
import {
  createDownloadControl,
  createPreviewTicket,
  downloadFolderToDevice,
  openNativeDownloadedFile,
  type DownloadControl,
  type FolderDownloadProgress,
} from '@/services/download';
import type { AiSearchItem, AiSearchResult, FolderEntry, FolderListing, SharedFolder } from '@/types';

interface Props {
  token: string;
}

interface Location {
  rootId: string;
  rootLabel: string;
  path: string;
}

interface DownloadNotice {
  text: string;
  contentUri?: string;
  mimeType?: string;
}

export default function PhoneFilesPage({ token }: Props) {
  const [location, setLocation] = useState<Location | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<DownloadNotice | null>(null);
  const [busy, setBusy] = useState(false);
  const [folderProgress, setFolderProgress] = useState<(FolderDownloadProgress & { folderName: string }) | null>(null);
  const folderControlRef = useRef<DownloadControl | null>(null);
  const dlQueue = useDownloadQueue(token);
  const [aiQuery, setAiQuery] = useState('');
  const [aiSearching, setAiSearching] = useState(false);
  const [aiSearch, setAiSearch] = useState<AiSearchResult | null>(null);
  const [analyzingEntry, setAnalyzingEntry] = useState<FolderEntry | null>(null);
  const [previewTarget, setPreviewTarget] = useState<{ preview: PreviewTarget; entry: FolderEntry } | null>(null);
  const [previewLoadingPath, setPreviewLoadingPath] = useState<string | null>(null);

  const roots = usePolling(() => apiRequest<{ items: SharedFolder[] }>('/api/device/roots', { token }), 60000, [token]);
  const listing = usePolling(
    async (): Promise<FolderListing | null> =>
      location
        ? apiRequest<FolderListing>(
            `/api/device/files?root=${encodeURIComponent(location.rootId)}&path=${encodeURIComponent(location.path)}`,
            { token },
          )
        : null,
    60000,
    [token, location?.rootId, location?.path],
  );

  useRealtimeEvents('/api/device/events', token, (eventName) => {
    if (eventName === 'files:updated' && location) {
      void listing.refresh();
    }
  });

  const open = (entry: FolderEntry) => {
    if (!location) return;
    setAiSearch(null);
    setLocation({ ...location, path: entry.path });
  };

  const goUp = () => {
    if (!location) return;
    setAiSearch(null);
    const parts = location.path.split('/').filter(Boolean);
    parts.pop();
    setLocation({ ...location, path: parts.join('/') });
  };

  useEffect(() => {
    const onBack = (ev: Event) => {
      if (previewTarget) {
        ev.preventDefault();
        setPreviewTarget(null);
        return;
      }
      if (analyzingEntry) {
        ev.preventDefault();
        setAnalyzingEntry(null);
        return;
      }
      if (aiSearch) {
        ev.preventDefault();
        setAiSearch(null);
        setAiQuery('');
        return;
      }
      if (location) {
        ev.preventDefault();
        if (location.path) {
          const parts = location.path.split('/').filter(Boolean);
          parts.pop();
          setLocation({ ...location, path: parts.join('/') });
        } else {
          setLocation(null);
        }
      }
    };
    window.addEventListener('transfert:back', onBack);
    return () => window.removeEventListener('transfert:back', onBack);
  }, [previewTarget, analyzingEntry, aiSearch, location]);

  const receiveFile = (entry: FolderEntry) => {
    if (!location) return;
    setError(null);
    setNotice(null);
    dlQueue.enqueue([
      {
        dedupKey: `folder:${location.rootId}:${entry.path}`,
        source: { source: 'folder', root: location.rootId, path: entry.path },
        fileName: entry.name,
        total: entry.size,
      },
    ]);
  };

  const hasActiveQueueDl = dlQueue.items.some(
    (item) => item.status === 'waiting' || item.status === 'downloading' || item.status === 'paused',
  );

  const receiveFolder = async (entry: FolderEntry) => {
    if (!location || busy || hasActiveQueueDl) return;
    setError(null);
    setNotice(null);
    setBusy(true);
    const control = createDownloadControl();
    folderControlRef.current = control;
    setFolderProgress({
      folderName: entry.name,
      doneFiles: 0,
      totalFiles: 0,
      receivedBytes: 0,
      totalBytes: 0,
      currentFile: 'Analyse du dossier…',
    });
    try {
      const res = await downloadFolderToDevice(
        location.rootId,
        entry.path,
        entry.name,
        token,
        (prog) => setFolderProgress({ ...prog, folderName: entry.name }),
        control,
      );
      if (res.status === 'cancelled') {
        setNotice({ text: `Téléchargement du dossier « ${res.folderName} » annulé.` });
      } else if (res.filesCount === 0) {
        setNotice({ text: `Le dossier « ${res.folderName} » est vide.` });
      } else {
        setNotice({
          text: `Dossier « ${res.folderName} » enregistré (${res.filesCount} fichier(s) dans Téléchargements/TRANSFERT/${res.folderName})${
            res.truncated ? ' — limité aux 2000 premiers fichiers.' : '.'
          }`,
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Le téléchargement du dossier a échoué.');
    } finally {
      folderControlRef.current = null;
      setFolderProgress(null);
      setBusy(false);
    }
  };

  const cancelFolderDownload = () => {
    const control = folderControlRef.current;
    if (!control) return;
    control.cancelled = true;
    control.abort.abort();
  };

  const openPreview = async (entry: FolderEntry) => {
    if (!location) return;
    setError(null);
    setPreviewLoadingPath(entry.path);
    try {
      const ticket = await createPreviewTicket({ source: 'folder', root: location.rootId, path: entry.path }, token);
      setPreviewTarget({ preview: ticket, entry });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Impossible d'ouvrir l'aperçu.");
    } finally {
      setPreviewLoadingPath(null);
    }
  };

  const openFileUri = async (contentUri: string, mimeType?: string) => {
    setError(null);
    try {
      await openNativeDownloadedFile(contentUri, mimeType);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Impossible d'ouvrir ce fichier.");
    }
  };

  const openNoticeFile = async () => {
    if (!notice?.contentUri) return;
    await openFileUri(notice.contentUri, notice.mimeType);
  };

  const runAiSearch = async (event: FormEvent) => {
    event.preventDefault();
    if (!location) return;
    const clean = aiQuery.trim();
    if (clean.length < 3) {
      setError('Décrivez votre recherche en au moins 3 caractères.');
      return;
    }
    setError(null);
    setAiSearching(true);
    try {
      const result = await apiRequest<AiSearchResult>('/api/device/ai/search', {
        method: 'POST',
        token,
        body: { rootId: location.rootId, query: clean },
      });
      setAiSearch(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Recherche IA impossible.');
    } finally {
      setAiSearching(false);
    }
  };

  const rootList = roots.data?.items ?? [];
  const displayedEntries: (FolderEntry | AiSearchItem)[] = aiSearch
    ? aiSearch.items
    : (listing.data?.entries ?? []);

  return (
    <>
      <PageHeader title="Fichiers" subtitle="Parcourez, prévisualisez en direct ou récupérez fichiers et dossiers du PC." />
      <div className="space-y-4">
        <ErrorBanner message={error} />
        {notice && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-teal-200 bg-teal-50 px-4 py-3 text-sm text-teal-800 dark:border-teal-500/30 dark:bg-teal-500/10 dark:text-teal-200">
            <span className="min-w-0 flex-1 break-words">{notice.text}</span>
            {notice.contentUri && (
              <Button variant="secondary" onClick={() => void openNoticeFile()} className="min-h-[44px] shrink-0 px-3.5">
                <ExternalLink size={16} /> Ouvrir
              </Button>
            )}
          </div>
        )}
        {folderProgress && (
          <Card className="space-y-2 border-teal-200 bg-teal-50/40 dark:border-teal-800 dark:bg-teal-500/5">
            <div className="flex items-center justify-between gap-3">
              <p className="min-w-0 truncate text-sm font-semibold">
                Dossier : {folderProgress.folderName}
              </p>
              <Button variant="ghost" onClick={cancelFolderDownload} className="min-h-[44px] shrink-0 px-3 text-xs text-rose-600">
                <XCircle size={15} /> Annuler
              </Button>
            </div>
            <ProgressBar
              value={folderProgress.totalBytes > 0 ? (folderProgress.receivedBytes / folderProgress.totalBytes) * 100 : 0}
            />
            <div className="flex flex-wrap justify-between gap-2 text-xs text-slate-600 dark:text-slate-300 tabular-nums">
              <span className="truncate">{folderProgress.currentFile || 'Finalisation…'}</span>
              <span>
                {folderProgress.doneFiles}/{folderProgress.totalFiles || '…'} fichier(s) · {formatBytes(folderProgress.receivedBytes)} /{' '}
                {formatBytes(folderProgress.totalBytes)}
              </span>
            </div>
          </Card>
        )}

        {!location ? (
          <Card>
            <h2 className="mb-3 font-semibold">Dossiers partagés</h2>
            {rootList.length === 0 ? (
              <EmptyState icon={<Folder size={22} />} title="Aucun dossier partagé" />
            ) : (
              <ul className="divide-y divide-slate-100 dark:divide-slate-800">
                {rootList.map((root) => (
                  <li key={root.id}>
                    <button
                      type="button"
                      onClick={() => {
                        setAiSearch(null);
                        setAiQuery('');
                        setLocation({ rootId: root.id, rootLabel: root.label, path: '' });
                      }}
                      className="flex min-h-[48px] w-full items-center justify-between gap-3 py-3 text-left"
                    >
                      <span className="flex items-center gap-3 font-medium">
                        <FolderOpen size={20} className="text-teal-600 dark:text-teal-400" /> {root.label}
                      </span>
                      <ChevronRight size={18} className="text-slate-400" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        ) : (
          <Card>
            <div className="mb-3 flex items-center justify-between gap-3">
              <button
                type="button"
                onClick={() => {
                  setAiSearch(null);
                  setAiQuery('');
                  setLocation(null);
                }}
                className="min-h-[44px] text-sm font-medium text-teal-600 dark:text-teal-400"
              >
                Dossiers partagés
              </button>
              <span className="truncate text-sm text-slate-500">
                {location.rootLabel}
                {location.path ? ` / ${location.path}` : ''}
              </span>
            </div>

            <form onSubmit={runAiSearch} className="mb-3 flex gap-2">
              <div className="flex min-w-0 flex-1 items-center gap-2 rounded-xl border border-slate-200 px-3 dark:border-slate-700">
                <Sparkles size={15} className="shrink-0 text-teal-600" />
                <input
                  value={aiQuery}
                  onChange={(e) => {
                    setAiQuery(e.target.value);
                    if (!e.target.value.trim()) setAiSearch(null);
                  }}
                  placeholder="Recherche IA (ex : facture PDF, photo...)"
                  className="min-h-[44px] w-full bg-transparent py-2 text-sm outline-none"
                />
              </div>
              <Button type="submit" variant="secondary" disabled={aiSearching} className="min-h-[44px] shrink-0 px-3">
                {aiSearching ? <Loader2 size={15} className="animate-spin" /> : 'Chercher'}
              </Button>
            </form>

            {aiSearch && (
              <div className="mb-3 flex items-center justify-between gap-2 rounded-xl bg-teal-50 px-3 py-2 text-xs text-teal-900 dark:bg-teal-500/10 dark:text-teal-200">
                <span>{aiSearch.interpretation}</span>
                <button
                  type="button"
                  onClick={() => {
                    setAiSearch(null);
                    setAiQuery('');
                  }}
                  className="shrink-0 font-medium underline"
                >
                  Fermer
                </button>
              </div>
            )}

            {location.path && !aiSearch && (
              <Button variant="ghost" onClick={goUp} className="mb-2 min-h-[44px] px-3">
                Dossier parent
              </Button>
            )}
            {listing.error && <ErrorBanner message={listing.error.message} />}
            {((aiSearch && aiSearch.items.length === 0) || (!aiSearch && listing.data && listing.data.entries.length === 0)) && (
              <EmptyState icon={<Folder size={22} />} title={aiSearch ? 'Aucun résultat IA' : 'Dossier vide'} />
            )}

            <ul className="divide-y divide-slate-100 dark:divide-slate-800">
              {displayedEntries.map((entry) => {
                const reason = 'reason' in entry ? entry.reason : '';
                const isLoadingPreview = previewLoadingPath === entry.path;
                const qItem: DownloadQueueItem | undefined =
                  entry.type === 'file'
                    ? dlQueue.items.find((i) => i.dedupKey === `folder:${location.rootId}:${entry.path}`)
                    : undefined;
                const pct = qItem && qItem.total > 0 ? Math.min(100, (qItem.received / qItem.total) * 100) : 0;

                return (
                  <li key={entry.path} className="space-y-2 py-2.5">
                    {entry.type === 'folder' ? (
                      <div className="flex items-center justify-between gap-2">
                        <button
                          type="button"
                          onClick={() => open(entry)}
                          className="flex min-h-[44px] min-w-0 flex-1 items-center gap-3 text-left"
                        >
                          <Folder size={20} className="shrink-0 text-amber-500" />
                          <span className="min-w-0">
                            <span className="block truncate font-medium">{entry.name}</span>
                            {reason && <span className="block truncate text-xs text-teal-600">{reason}</span>}
                          </span>
                        </button>
                        <Button
                          variant="secondary"
                          onClick={() => void receiveFolder(entry)}
                          disabled={busy || hasActiveQueueDl}
                          className="min-h-[44px] shrink-0 px-3"
                          aria-label={`Télécharger le dossier ${entry.name}`}
                        >
                          <Download size={16} /> <span className="hidden sm:inline">Dossier</span>
                        </Button>
                      </div>
                    ) : (
                      <>
                        <div className="flex items-center justify-between gap-2">
                          <button
                            type="button"
                            onClick={() => void openPreview(entry)}
                            className="flex min-h-[44px] min-w-0 flex-1 items-center gap-3 text-left"
                          >
                            <File size={20} className="shrink-0 text-slate-400" />
                            <div className="min-w-0">
                              <p className="truncate font-medium">{entry.name}</p>
                              <p className="text-xs text-slate-500 tabular-nums">{formatBytes(entry.size)}</p>
                              {reason && <p className="truncate text-xs text-teal-600 dark:text-teal-300">{reason}</p>}
                            </div>
                          </button>
                          <button
                            type="button"
                            title="Aperçu sans télécharger"
                            onClick={() => void openPreview(entry)}
                            disabled={isLoadingPreview}
                            className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-xl text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
                          >
                            {isLoadingPreview ? <Loader2 size={18} className="animate-spin" /> : <Eye size={18} />}
                          </button>
                          <button
                            type="button"
                            title="Résumer avec l'IA"
                            onClick={() => setAnalyzingEntry(entry)}
                            className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-xl text-teal-600 hover:bg-teal-50 dark:text-teal-400 dark:hover:bg-teal-500/10"
                          >
                            <Sparkles size={18} />
                          </button>
                          {qItem?.status === 'waiting' ? (
                            <div className="flex shrink-0 items-center gap-1">
                              <Badge tone="info">En file</Badge>
                              <button
                                type="button"
                                title="Retirer de la file"
                                onClick={() => dlQueue.cancel(qItem.key)}
                                className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-500/10"
                              >
                                <XCircle size={17} />
                              </button>
                            </div>
                          ) : qItem && (qItem.status === 'downloading' || qItem.status === 'paused') ? (
                            <button
                              type="button"
                              title="Annuler"
                              onClick={() => dlQueue.cancel(qItem.key)}
                              className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-xl text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-500/10"
                            >
                              <XCircle size={18} />
                            </button>
                          ) : qItem?.status === 'completed' ? (
                            <div className="flex shrink-0 items-center gap-1">
                              {qItem.contentUri ? (
                                <Button
                                  variant="secondary"
                                  onClick={() => void openFileUri(qItem.contentUri!, qItem.mimeType)}
                                  className="min-h-[44px] px-3 text-xs"
                                >
                                  <ExternalLink size={15} /> Ouvrir
                                </Button>
                              ) : (
                                <CheckCircle2 size={18} className="text-emerald-600" />
                              )}
                            </div>
                          ) : qItem?.status === 'failed' ? (
                            <Button
                              variant="secondary"
                              onClick={() => dlQueue.retry(qItem.key)}
                              className="min-h-[44px] shrink-0 px-3 text-xs text-rose-600"
                            >
                              <RotateCcw size={15} />
                            </Button>
                          ) : (
                            <Button
                              variant="secondary"
                              onClick={() => receiveFile(entry)}
                              className="min-h-[44px] shrink-0 px-3"
                              aria-label={`Télécharger ${entry.name}`}
                            >
                              <Download size={16} />
                            </Button>
                          )}
                        </div>
                        {qItem && (qItem.status === 'downloading' || qItem.status === 'paused') && (
                          <div className="space-y-1 pl-8">
                            <ProgressBar value={pct} />
                            <div className="flex justify-between text-xs text-slate-500 tabular-nums">
                              <span>{pct.toFixed(0)} % · {formatBytes(qItem.received)} / {formatBytes(qItem.total)}</span>
                              <span>{qItem.speed > 0 ? formatSpeed(qItem.speed) : 'Démarrage…'}</span>
                            </div>
                          </div>
                        )}
                        {qItem?.status === 'failed' && qItem.error && (
                          <p className="pl-8 text-xs text-rose-600 dark:text-rose-400">{qItem.error}</p>
                        )}
                      </>
                    )}
                  </li>
                );
              })}
            </ul>
            {listing.data?.truncated && !aiSearch && (
              <p className="mt-3 text-xs text-slate-500">La liste est limitée aux 2000 premiers éléments.</p>
            )}
          </Card>
        )}
      </div>

      {analyzingEntry && location && (
        <AiAnalyzeModal
          token={token}
          rootId={location.rootId}
          filePath={analyzingEntry.path}
          fileName={analyzingEntry.name}
          onClose={() => setAnalyzingEntry(null)}
        />
      )}

      {previewTarget && (
        <MediaPreviewModal
          preview={previewTarget.preview}
          downloading={
            dlQueue.items.some(
              (i) =>
                i.dedupKey === `folder:${location?.rootId ?? ''}:${previewTarget.entry.path}` &&
                (i.status === 'waiting' || i.status === 'downloading'),
            )
          }
          onDownload={() => {
            const target = previewTarget.entry;
            setPreviewTarget(null);
            receiveFile(target);
          }}
          onClose={() => setPreviewTarget(null)}
        />
      )}
    </>
  );
}
