import { useState, type FormEvent } from 'react';
import { ChevronRight, ExternalLink, File, Folder, FolderOpen, Loader2, Sparkles } from 'lucide-react';
import { AiAnalyzeModal } from '@/components/AiModals';
import { Button, Card, EmptyState, ErrorBanner, PageHeader } from '@/components/ui';
import { usePolling } from '@/hooks/usePolling';
import { apiRequest, formatBytes } from '@/services/api';
import { downloadToDevice, openNativeDownloadedFile } from '@/services/download';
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
  const [aiQuery, setAiQuery] = useState('');
  const [aiSearching, setAiSearching] = useState(false);
  const [aiSearch, setAiSearch] = useState<AiSearchResult | null>(null);
  const [analyzingEntry, setAnalyzingEntry] = useState<FolderEntry | null>(null);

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

  const receive = async (entry: FolderEntry) => {
    if (!location) return;
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const res = await downloadToDevice({ source: 'folder', root: location.rootId, path: entry.path }, token, () => undefined);
      if (res.status === 'completed') {
        setNotice({
          text: `Enregistré dans Téléchargements : ${res.fileName ?? entry.name}`,
          contentUri: res.contentUri,
          mimeType: res.mimeType,
        });
      } else if (res.status === 'native') {
        setNotice({ text: 'Téléchargement confié au navigateur (voir la barre de notifications).' });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Le téléchargement a échoué.');
    } finally {
      setBusy(false);
    }
  };

  const openNoticeFile = async () => {
    if (!notice?.contentUri) return;
    setError(null);
    try {
      await openNativeDownloadedFile(notice.contentUri, notice.mimeType);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Impossible d'ouvrir ce fichier.");
    }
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
      <PageHeader title="Fichiers" subtitle="Parcourez les dossiers partagés du PC et récupérez un fichier." />
      <div className="space-y-4">
        <ErrorBanner message={error} />
        {notice && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-teal-200 bg-teal-50 px-4 py-3 text-sm text-teal-800 dark:border-teal-500/30 dark:bg-teal-500/10 dark:text-teal-200">
            <span className="min-w-0 flex-1 break-words">{notice.text}</span>
            {notice.contentUri && (
              <Button variant="secondary" onClick={openNoticeFile} className="min-h-[44px] shrink-0 px-3.5">
                <ExternalLink size={16} /> Ouvrir
              </Button>
            )}
          </div>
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
                      className="flex w-full items-center justify-between gap-3 py-3.5 text-left"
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
                className="text-sm text-teal-600 dark:text-teal-400"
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
                  className="w-full bg-transparent py-2 text-sm outline-none"
                />
              </div>
              <Button type="submit" variant="secondary" disabled={aiSearching} className="shrink-0 px-3">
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
              <Button variant="ghost" onClick={goUp} className="mb-2 px-2">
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
                return (
                  <li key={entry.path} className="flex items-center justify-between gap-2 py-3">
                    {entry.type === 'folder' ? (
                      <button
                        type="button"
                        onClick={() => open(entry)}
                        className="flex min-w-0 flex-1 items-center gap-3 text-left"
                      >
                        <Folder size={20} className="shrink-0 text-amber-500" />
                        <span className="min-w-0">
                          <span className="block truncate font-medium">{entry.name}</span>
                          {reason && <span className="block truncate text-xs text-teal-600">{reason}</span>}
                        </span>
                      </button>
                    ) : (
                      <>
                        <div className="flex min-w-0 flex-1 items-center gap-3">
                          <File size={20} className="shrink-0 text-slate-400" />
                          <div className="min-w-0">
                            <p className="truncate font-medium">{entry.name}</p>
                            <p className="text-xs text-slate-500">{formatBytes(entry.size)}</p>
                            {reason && <p className="truncate text-xs text-teal-600 dark:text-teal-300">{reason}</p>}
                          </div>
                        </div>
                        <button
                          type="button"
                          title="Résumer avec l'IA"
                          onClick={() => setAnalyzingEntry(entry)}
                          className="shrink-0 rounded-xl p-2 text-teal-600 hover:bg-teal-50 dark:text-teal-400 dark:hover:bg-teal-500/10"
                        >
                          <Sparkles size={18} />
                        </button>
                        <Button
                          variant="secondary"
                          onClick={() => receive(entry)}
                          disabled={busy}
                          className="shrink-0 px-3"
                        >
                          Télécharger
                        </Button>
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
    </>
  );
}
