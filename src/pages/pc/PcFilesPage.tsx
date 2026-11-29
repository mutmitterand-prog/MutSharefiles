import { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  ArrowUpDown,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  Eye,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  Loader2,
  MoveRight,
  Pencil,
  Search,
  Sparkles,
  Trash2,
  Wand2,
} from 'lucide-react';
import { AiAnalyzeModal, AiOrganizeModal } from '@/components/AiModals';
import { Button, Card, EmptyState, PageHeader } from '@/components/ui';
import { usePolling } from '@/hooks/usePolling';
import { useRealtimeEvents } from '@/hooks/useRealtimeEvents';
import { apiRequest, formatBytes, formatDate } from '@/services/api';
import type { AiSearchItem, AiSearchResult, FolderEntry, FolderListing, Overview, Settings } from '@/types';

type SortMode = 'name' | 'size' | 'date';
type SearchMode = 'name' | 'ai';

interface Props {
  initialRootId?: string | null;
}

export default function PcFilesPage({ initialRootId = null }: Props) {
  const settings = usePolling(() => apiRequest<Settings>('/api/local/settings'), 60000);
  const overview = usePolling(() => apiRequest<Overview>('/api/local/overview'), 30000);
  const [rootId, setRootId] = useState<string | null>(initialRootId);
  const [path, setPath] = useState('');
  const [search, setSearch] = useState('');
  const [searchMode, setSearchMode] = useState<SearchMode>('name');
  const [aiSearch, setAiSearch] = useState<AiSearchResult | null>(null);
  const [aiSearchLoading, setAiSearchLoading] = useState(false);
  const [aiSearchError, setAiSearchError] = useState<string | null>(null);
  const [sort, setSort] = useState<SortMode>('name');
  const [refreshKey, setRefreshKey] = useState(0);
  const [notice, setNotice] = useState('');
  const [analyzingEntry, setAnalyzingEntry] = useState<FolderEntry | null>(null);
  const [showOrganize, setShowOrganize] = useState(false);

  useEffect(() => {
    if (initialRootId) {
      setRootId(initialRootId);
      setPath('');
    }
  }, [initialRootId]);

  const activeRoot = rootId ?? settings.data?.sharedFolders[0]?.id ?? null;

  useRealtimeEvents('/api/local/events', null, (eventName) => {
    if (eventName === 'files:updated') {
      setRefreshKey((value) => value + 1);
    }
  });

  const listing = usePolling<FolderListing | null>(
    () =>
      activeRoot
        ? apiRequest<FolderListing>(
            `/api/local/files?root=${encodeURIComponent(activeRoot)}&path=${encodeURIComponent(path)}`,
          )
        : Promise.resolve(null),
    10000,
    [activeRoot, path, refreshKey],
  );

  const results = usePolling<{ items: FolderEntry[]; truncated: boolean } | null>(
    () =>
      activeRoot && searchMode === 'name' && search.trim().length >= 2
        ? apiRequest<{ items: FolderEntry[]; truncated: boolean }>(
            `/api/local/files/search?root=${encodeURIComponent(activeRoot)}&q=${encodeURIComponent(search.trim())}`,
          )
        : Promise.resolve(null),
    15000,
    [activeRoot, search, searchMode],
  );

  const isAiSearchActive = searchMode === 'ai' && aiSearch !== null;
  const isNameSearchActive = searchMode === 'name' && search.trim().length >= 2;

  const entries = useMemo<(FolderEntry | AiSearchItem)[]>(() => {
    if (isAiSearchActive && aiSearch) {
      return aiSearch.items;
    }
    const source = isNameSearchActive ? (results.data?.items ?? []) : (listing.data?.entries ?? []);
    return [...source].sort((a, b) => {
      if (a.type !== b.type && !isNameSearchActive) return a.type === 'folder' ? -1 : 1;
      if (sort === 'size') return (b.size ?? -1) - (a.size ?? -1);
      if (sort === 'date') return new Date(b.modifiedAt).getTime() - new Date(a.modifiedAt).getTime();
      return a.name.localeCompare(b.name, 'fr', { numeric: true, sensitivity: 'base' });
    });
  }, [aiSearch, isAiSearchActive, isNameSearchActive, listing.data, results.data, sort]);

  const segments = path ? path.split('/') : [];
  const activeDisk = overview.data?.disks.find((disk) => disk.id === activeRoot);

  const operate = async (operation: string, payload: Record<string, unknown> = {}) => {
    if (!activeRoot) return;
    setNotice('');
    try {
      await apiRequest('/api/local/files/operations', {
        method: 'POST',
        body: { rootId: activeRoot, operation, path, ...payload },
      });
      setRefreshKey((value) => value + 1);
      setNotice('Opération effectuée.');
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Opération impossible.');
    }
  };

  const renameFromAi = async (sourcePath: string, suggestedName: string) => {
    if (!activeRoot) return;
    await apiRequest('/api/local/files/operations', {
      method: 'POST',
      body: { rootId: activeRoot, operation: 'rename', path: sourcePath, name: suggestedName },
    });
    setRefreshKey((value) => value + 1);
    setNotice(`Fichier renommé en « ${suggestedName} ».`);
  };

  const runAiSearch = async (event: FormEvent) => {
    event.preventDefault();
    if (!activeRoot || searchMode !== 'ai') return;
    const cleanQuery = search.trim();
    if (cleanQuery.length < 3) {
      setAiSearchError('Décrivez votre recherche en au moins 3 caractères.');
      return;
    }
    setAiSearchLoading(true);
    setAiSearchError(null);
    try {
      const result = await apiRequest<AiSearchResult>('/api/local/ai/search', {
        method: 'POST',
        body: { rootId: activeRoot, query: cleanQuery },
      });
      setAiSearch(result);
    } catch (error) {
      setAiSearchError(error instanceof Error ? error.message : 'Recherche IA impossible.');
    } finally {
      setAiSearchLoading(false);
    }
  };

  const createFolder = () => {
    const name = window.prompt('Nom du nouveau dossier');
    if (name?.trim()) void operate('mkdir', { name: name.trim() });
  };

  const openOnPc = async (targetPath: string, select = false) => {
    if (!activeRoot) return;
    setNotice('');
    try {
      await apiRequest('/api/local/files/open-location', {
        method: 'POST',
        body: { rootId: activeRoot, path: targetPath, select },
      });
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Impossible d’ouvrir le dossier sur le PC.');
    }
  };

  const entryActions = (entry: FolderEntry) => {
    const parent = entry.path.includes('/') ? entry.path.slice(0, entry.path.lastIndexOf('/')) : '';
    const source = entry.path;
    return (
      <div className="flex items-center gap-1">
        {entry.type === 'file' && (
          <a
            href={`/api/local/files/download?root=${encodeURIComponent(activeRoot ?? '')}&path=${encodeURIComponent(source)}`}
            download={entry.name}
            title="Télécharger / Enregistrer dans un dossier"
            className="inline-flex rounded-lg p-2 text-teal-600 hover:bg-teal-50 dark:text-teal-400 dark:hover:bg-teal-500/10"
          >
            <Download size={16} />
          </a>
        )}
        <button
          type="button"
          title="Afficher sur le PC"
          onClick={() => void openOnPc(source, entry.type === 'file')}
          className="rounded-lg p-2 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
        >
          <ExternalLink size={16} />
        </button>
        {entry.type === 'file' && (
          <button
            type="button"
            title="Résumer / analyser avec l'IA"
            onClick={() => setAnalyzingEntry(entry)}
            className="rounded-lg p-2 text-teal-600 hover:bg-teal-50 dark:text-teal-400 dark:hover:bg-teal-500/10"
          >
            <Sparkles size={16} />
          </button>
        )}
        {entry.type === 'file' && (
          <button
            type="button"
            title="Prévisualiser"
            onClick={() =>
              window.open(
                `/api/local/files/preview?root=${encodeURIComponent(activeRoot ?? '')}&path=${encodeURIComponent(source)}`,
                '_blank',
                'noopener',
              )
            }
            className="rounded-lg p-2 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            <Eye size={16} />
          </button>
        )}
        <button
          type="button"
          title="Renommer"
          onClick={() => {
            const name = window.prompt('Nouveau nom', entry.name);
            if (name?.trim()) void operate('rename', { path: source, name: name.trim() });
          }}
          className="rounded-lg p-2 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
        >
          <Pencil size={16} />
        </button>
        <button
          type="button"
          title="Copier vers un dossier"
          onClick={() => {
            const destination = window.prompt('Chemin du dossier de destination, relatif à la racine', parent);
            if (destination !== null) void operate('copy', { path: source, destination });
          }}
          className="rounded-lg p-2 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
        >
          <Copy size={16} />
        </button>
        <button
          type="button"
          title="Déplacer vers un dossier"
          onClick={() => {
            const destination = window.prompt('Chemin du dossier de destination, relatif à la racine', parent);
            if (destination !== null) void operate('move', { path: source, destination });
          }}
          className="rounded-lg p-2 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
        >
          <MoveRight size={16} />
        </button>
        <button
          type="button"
          title="Supprimer"
          onClick={() => {
            if (
              window.confirm(
                `Supprimer définitivement « ${entry.name} »${entry.type === 'folder' ? ' et tout son contenu' : ''} ?`,
              )
            ) {
              void operate('delete', { path: source });
            }
          }}
          className="rounded-lg p-2 text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-500/10"
        >
          <Trash2 size={16} />
        </button>
      </div>
    );
  };

  return (
    <>
      <PageHeader
        title="Gestion des fichiers"
        subtitle="Explorez, recherchez, analysez et organisez les fichiers de vos dossiers partagés."
        actions={
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" disabled={!activeRoot} onClick={() => setShowOrganize(true)}>
              <Wand2 size={16} /> Classer (IA)
            </Button>
            <Button onClick={createFolder}>
              <FolderPlus size={16} /> Nouveau dossier
            </Button>
          </div>
        }
      />

      <div className="grid gap-5 md:grid-cols-[220px_1fr]">
        <Card className="h-fit p-3">
          <p className="px-2 pb-2 text-xs font-medium uppercase tracking-wide text-slate-500">Dossiers partagés</p>
          <ul className="space-y-1">
            {settings.data?.sharedFolders.map((folder, index) => (
              <li key={folder.id}>
                <button
                  type="button"
                  onClick={() => {
                    setRootId(folder.id);
                    setPath('');
                    setSearch('');
                    setAiSearch(null);
                    setAiSearchError(null);
                  }}
                  className={`flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-sm ${
                    activeRoot === folder.id
                      ? 'bg-teal-50 text-teal-700 dark:bg-teal-500/10 dark:text-teal-300'
                      : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800'
                  }`}
                >
                  <Folder size={16} className="shrink-0" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{folder.label}</span>
                    {index === 0 && (
                      <span className="block text-[11px] font-normal text-slate-500 dark:text-slate-400">
                        Réception par défaut
                      </span>
                    )}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          {listing.data && (
            <p className="mt-4 px-2 text-xs text-slate-500">{listing.data.entries.length} élément(s) dans ce dossier</p>
          )}
        </Card>

        <Card className="min-w-0">
          <form onSubmit={runAiSearch} className="mb-4 flex flex-wrap items-center gap-2">
            <div className="flex min-w-[200px] flex-1 items-center gap-2 rounded-xl border border-slate-200 px-3 dark:border-slate-700">
              {searchMode === 'ai' ? (
                <Sparkles size={16} className="shrink-0 text-teal-600" />
              ) : (
                <Search size={16} className="shrink-0 text-slate-400" />
              )}
              <input
                value={search}
                onChange={(e) => {
                  const val = e.target.value;
                  setSearch(val);
                  if (!val.trim()) {
                    setAiSearch(null);
                    setAiSearchError(null);
                  }
                }}
                placeholder={
                  searchMode === 'ai'
                    ? 'Ex : factures PDF récentes, photos de vacances...'
                    : 'Rechercher par nom (2 caractères minimum)'
                }
                className="w-full bg-transparent py-2 text-sm outline-none"
              />
            </div>

            <div className="inline-flex rounded-xl border border-slate-200 p-0.5 text-xs dark:border-slate-700">
              <button
                type="button"
                onClick={() => {
                  setSearchMode('name');
                  setAiSearch(null);
                  setAiSearchError(null);
                }}
                className={`rounded-lg px-2.5 py-1.5 font-medium transition ${
                  searchMode === 'name'
                    ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                    : 'text-slate-500 hover:text-slate-800 dark:text-slate-400'
                }`}
              >
                Nom
              </button>
              <button
                type="button"
                onClick={() => setSearchMode('ai')}
                className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 font-medium transition ${
                  searchMode === 'ai'
                    ? 'bg-teal-600 text-white'
                    : 'text-slate-500 hover:text-slate-800 dark:text-slate-400'
                }`}
              >
                <Sparkles size={12} /> Recherche IA
              </button>
            </div>

            {searchMode === 'ai' ? (
              <Button type="submit" disabled={aiSearchLoading || !activeRoot} className="py-2">
                {aiSearchLoading ? <Loader2 size={15} className="animate-spin" /> : <Sparkles size={15} />}
                Rechercher
              </Button>
            ) : (
              <label className="flex items-center gap-2 text-xs text-slate-500">
                <ArrowUpDown size={14} /> Trier
                <select
                  value={sort}
                  onChange={(e) => setSort(e.target.value as SortMode)}
                  className="rounded-lg border border-slate-200 bg-transparent px-2 py-2 text-sm dark:border-slate-700"
                >
                  <option value="name">Nom</option>
                  <option value="size">Taille</option>
                  <option value="date">Date</option>
                </select>
              </label>
            )}
          </form>

          {(listing.data?.root.diskPath || activeDisk) && (
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-slate-50 px-3 py-2.5 text-xs text-slate-600 dark:bg-slate-800/60 dark:text-slate-300">
              <div className="min-w-0 space-y-0.5">
                {listing.data?.root.diskPath && (
                  <p className="break-all font-mono text-slate-700 dark:text-slate-200">
                    Emplacement PC : {listing.data.root.diskPath}
                  </p>
                )}
                {activeDisk && (
                  <p>
                    Espace disponible : <strong>{formatBytes(activeDisk.free)}</strong>
                    {activeDisk.total ? ` sur ${formatBytes(activeDisk.total)}` : ''}
                  </p>
                )}
              </div>
              {activeRoot && (
                <Button variant="secondary" onClick={() => void openOnPc(path)} className="shrink-0 py-1.5 text-xs">
                  <FolderOpen size={14} /> Ouvrir sur le PC
                </Button>
              )}
            </div>
          )}

          {aiSearch && (
            <div className="mb-3 flex items-center justify-between gap-3 rounded-xl border border-teal-200 bg-teal-50/70 px-3 py-2 text-xs text-teal-900 dark:border-teal-500/30 dark:bg-teal-500/10 dark:text-teal-200">
              <span>
                <strong>Recherche IA :</strong> {aiSearch.interpretation} ({aiSearch.items.length} résultat(s) sur{' '}
                {aiSearch.catalogSize} analysés)
              </span>
              <button
                type="button"
                onClick={() => {
                  setAiSearch(null);
                  setSearch('');
                }}
                className="shrink-0 font-medium underline"
              >
                Effacer
              </button>
            </div>
          )}

          {!isNameSearchActive && !isAiSearchActive && (
            <nav className="mb-4 flex flex-wrap items-center gap-1 text-sm text-slate-500">
              <button
                type="button"
                onClick={() => setPath('')}
                className="font-medium text-teal-600 hover:underline dark:text-teal-400"
              >
                {listing.data?.root.label ?? 'Racine'}
              </button>
              {segments.map((segment, index) => (
                <span key={`${segment}-${index}`} className="flex items-center gap-1">
                  <ChevronRight size={14} />
                  <button
                    type="button"
                    onClick={() => setPath(segments.slice(0, index + 1).join('/'))}
                    className="hover:underline"
                  >
                    {segment}
                  </button>
                </span>
              ))}
            </nav>
          )}

          {notice && <p className="mb-3 text-sm text-teal-700 dark:text-teal-300">{notice}</p>}
          {(listing.error || results.error || aiSearchError) && (
            <p className="mb-3 text-sm text-rose-600">
              {aiSearchError ?? (listing.error || results.error)?.message}
            </p>
          )}

          {entries.length ? (
            <ul className="divide-y divide-slate-100 dark:divide-slate-800">
              {entries.map((entry) => {
                const aiReason = 'reason' in entry ? entry.reason : '';
                return (
                  <li key={entry.path} className="flex items-center gap-2 py-2">
                    <button
                      type="button"
                      disabled={entry.type === 'file' || isNameSearchActive || isAiSearchActive}
                      onClick={() => setPath(entry.path)}
                      className="flex min-w-0 flex-1 items-center gap-3 py-1 text-left disabled:cursor-default"
                    >
                      {entry.type === 'folder' ? (
                        <FolderOpen size={18} className="shrink-0 text-teal-600" />
                      ) : (
                        <FileText size={18} className="shrink-0 text-slate-400" />
                      )}
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium">
                          {entry.name}
                          {(isNameSearchActive || isAiSearchActive) && (
                            <span className="ml-2 text-xs font-normal text-slate-400">{entry.path}</span>
                          )}
                        </span>
                        {aiReason && (
                          <span className="block truncate text-xs text-teal-700 dark:text-teal-300">{aiReason}</span>
                        )}
                      </span>
                      <span className="hidden text-xs text-slate-500 sm:block">{formatBytes(entry.size)}</span>
                      <span className="hidden text-xs text-slate-500 md:block">{formatDate(entry.modifiedAt)}</span>
                    </button>
                    {entryActions(entry)}
                  </li>
                );
              })}
            </ul>
          ) : isNameSearchActive || isAiSearchActive || listing.data ? (
            <EmptyState
              icon={<Folder size={22} />}
              title="Aucun élément"
              text="Ce dossier ou cette recherche ne contient aucun résultat."
            />
          ) : null}

          {listing.data?.truncated || results.data?.truncated ? (
            <p className="mt-3 text-xs text-amber-600">Affichage limité aux 500/2000 premiers éléments.</p>
          ) : null}
          {listing.data?.entries.some((entry) => entry.type === 'file') && (
            <p className="mt-4 text-xs text-slate-500">
              Astuce : cliquez sur <Sparkles size={12} className="inline text-teal-600" /> pour résumer un document,
              extraire le texte d'une image/PDF (OCR) ou obtenir une suggestion de renommage.
            </p>
          )}
        </Card>
      </div>

      {analyzingEntry && activeRoot && (
        <AiAnalyzeModal
          rootId={activeRoot}
          filePath={analyzingEntry.path}
          fileName={analyzingEntry.name}
          onRename={(suggestedName) => renameFromAi(analyzingEntry.path, suggestedName)}
          onClose={() => setAnalyzingEntry(null)}
        />
      )}

      {showOrganize && activeRoot && (
        <AiOrganizeModal
          rootId={activeRoot}
          folderPath={path}
          onApplied={() => setRefreshKey((value) => value + 1)}
          onClose={() => setShowOrganize(false)}
        />
      )}
    </>
  );
}
