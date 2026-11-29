import { useState, type DragEvent, type InputHTMLAttributes, type ReactNode } from 'react';
import { Download, FileUp, FolderOpen, FolderUp, Trash2, Upload } from 'lucide-react';
import { Badge, Button, Card, EmptyState, ErrorBanner, PageHeader } from '@/components/ui';
import { UploadQueue } from '@/components/UploadQueue';
import { useUploadQueue } from '@/hooks/useUploadQueue';
import { usePolling } from '@/hooks/usePolling';
import { useRealtimeEvents } from '@/hooks/useRealtimeEvents';
import { apiRequest, formatBytes, formatDate } from '@/services/api';
import type { HistoryEntry, OutboxItem, Settings } from '@/types';

type Tab = 'send' | 'receive';

type FileEntryLike = {
  isFile: boolean;
  isDirectory: boolean;
  fullPath?: string;
  file?: (success: (file: File) => void, error?: (err: unknown) => void) => void;
  createReader?: () => { readEntries: (success: (entries: FileEntryLike[]) => void, error?: (err: unknown) => void) => void };
};

async function collectDroppedFiles(dataTransfer: DataTransfer): Promise<File[]> {
  const items = Array.from(dataTransfer.items ?? []);
  const entries = items
    .map((item) => (item as DataTransferItem & { webkitGetAsEntry?: () => FileEntryLike | null }).webkitGetAsEntry?.())
    .filter((entry): entry is FileEntryLike => Boolean(entry));

  if (entries.length === 0) {
    return Array.from(dataTransfer.files ?? []);
  }

  const collected: File[] = [];
  const walk = async (entry: FileEntryLike): Promise<void> => {
    if (entry.isFile && typeof entry.file === 'function') {
      const file = await new Promise<File | null>((resolve) => {
        entry.file?.((f) => resolve(f), () => resolve(null));
      });
      if (file) collected.push(file);
      return;
    }
    if (entry.isDirectory && typeof entry.createReader === 'function') {
      const reader = entry.createReader();
      for (;;) {
        const batch = await new Promise<FileEntryLike[]>((resolve) => {
          reader.readEntries((list) => resolve(list), () => resolve([]));
        });
        if (batch.length === 0) break;
        for (const child of batch) {
          await walk(child);
        }
      }
    }
  };

  for (const entry of entries) {
    await walk(entry);
  }
  return collected;
}

export default function PcTransferPage({ onOpenFiles }: { onOpenFiles?: (rootId?: string | null) => void } = {}) {
  const [tab, setTab] = useState<Tab>('send');
  return (
    <>
      <PageHeader title="Transfert" subtitle="Échangez des fichiers avec votre téléphone Android." />
      <div className="mb-6 grid grid-cols-2 gap-3 sm:max-w-md">
        <TabButton active={tab === 'send'} onClick={() => setTab('send')} icon={<Upload size={18} />} label="Envoyer vers téléphone" />
        <TabButton active={tab === 'receive'} onClick={() => setTab('receive')} icon={<Download size={18} />} label="Recevoir depuis téléphone" />
      </div>
      {tab === 'send' ? <SendToPhone /> : <ReceiveFromPhone onOpenFiles={onOpenFiles} />}
    </>
  );
}

function TabButton({ active, onClick, icon, label }: { active: boolean; onClick: () => void; icon: ReactNode; label: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex min-h-[44px] items-center justify-center gap-2 rounded-xl border px-4 py-3 text-sm font-medium transition ${
        active
          ? 'border-teal-500 bg-teal-50 text-teal-700 dark:bg-teal-500/10 dark:text-teal-300'
          : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300'
      }`}
    >
      {icon}
      {label}
    </button>
  );
}

function SendToPhone() {
  const directoryPickerProps = { webkitdirectory: '' } as InputHTMLAttributes<HTMLInputElement> & { webkitdirectory?: string };
  const [dragging, setDragging] = useState(false);
  const outbox = usePolling(() => apiRequest<{ items: OutboxItem[] }>('/api/local/outbox'), 10000);
  const queue = useUploadQueue({ basePath: '/api/local/uploads', meta: {}, onCompleted: () => void outbox.refresh() });

  useRealtimeEvents('/api/local/events', null, (eventName) => {
    if (eventName === 'outbox:updated') {
      void outbox.refresh();
    }
  });

  const removeItem = async (id: string) => {
    if (!window.confirm('Retirer ce fichier de la liste d\'envoi ? Le fichier original sur le PC n\'est pas supprimé.')) return;
    await apiRequest(`/api/local/outbox/${id}`, { method: 'DELETE' });
    void outbox.refresh();
  };

  const handleDrop = async (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setDragging(false);
    const files = await collectDroppedFiles(event.dataTransfer);
    if (files.length > 0) queue.enqueue(files);
  };

  return (
    <div className="space-y-5">
      <Card>
        <div
          onDragOver={(event) => {
            event.preventDefault();
            if (!dragging) setDragging(true);
          }}
          onDragLeave={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
              setDragging(false);
            }
          }}
          onDrop={(event) => void handleDrop(event)}
          className={`flex flex-col items-center gap-3 rounded-xl border-2 border-dashed px-6 py-10 text-center transition ${
            dragging
              ? 'border-teal-500 bg-teal-50/70 dark:bg-teal-500/10'
              : 'border-slate-300 hover:border-teal-500 hover:bg-teal-50/40 dark:border-slate-700 dark:hover:bg-teal-500/5'
          }`}
        >
          <FileUp size={32} className="text-teal-600 dark:text-teal-400" />
          <span className="font-medium">
            {dragging ? 'Déposez vos fichiers ou dossiers ici' : 'Glissez-déposez des fichiers ici ou sélectionnez-les'}
          </span>
          <span className="text-sm text-slate-500">
            Ils seront disponibles instantanément sur le téléphone. Le fichier original reste sur le PC.
          </span>
          <div className="mt-2 flex flex-wrap justify-center gap-3">
            <label className="inline-flex min-h-[44px] cursor-pointer items-center gap-2 rounded-xl bg-teal-600 px-4 py-2.5 text-sm font-medium text-white shadow-sm transition hover:bg-teal-500">
              <FileUp size={16} /> Choisir des fichiers
              <input
                type="file"
                multiple
                className="sr-only"
                onChange={(event) => {
                  const files = Array.from(event.target.files ?? []);
                  if (files.length > 0) queue.enqueue(files);
                  event.target.value = '';
                }}
              />
            </label>
            <label className="inline-flex min-h-[44px] cursor-pointer items-center gap-2 rounded-xl border border-slate-300 bg-white px-4 py-2.5 text-sm font-medium text-slate-700 transition hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700">
              <FolderUp size={16} /> Choisir un dossier
              <input
                type="file"
                multiple
                {...directoryPickerProps}
                className="sr-only"
                onChange={(event) => {
                  const files = Array.from(event.target.files ?? []);
                  if (files.length > 0) queue.enqueue(files);
                  event.target.value = '';
                }}
              />
            </label>
          </div>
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

      <Card>
        <h2 className="mb-4 font-semibold">Fichiers disponibles pour le téléphone</h2>
        {outbox.data && outbox.data.items.length > 0 ? (
          <ul className="divide-y divide-slate-100 dark:divide-slate-800">
            {outbox.data.items.map((item) => (
              <li key={item.id} className="flex items-center justify-between gap-3 py-3">
                <div className="min-w-0">
                  <p className="truncate font-medium">{item.name}</p>
                  <p className="text-xs text-slate-500 tabular-nums">{formatBytes(item.size)} · ajouté le {formatDate(item.createdAt)}</p>
                </div>
                <Button variant="ghost" onClick={() => void removeItem(item.id)} className="min-h-[44px] px-3 text-rose-600 dark:text-rose-400" aria-label="Retirer de la liste">
                  <Trash2 size={16} />
                </Button>
              </li>
            ))}
          </ul>
        ) : (
          <EmptyState icon={<Upload size={22} />} title="Aucun fichier en attente" text="Les fichiers ajoutés ici apparaissent sur le téléphone dès la fin de l'envoi." />
        )}
      </Card>
    </div>
  );
}

function ReceiveFromPhone({ onOpenFiles }: { onOpenFiles?: (rootId?: string | null) => void }) {
  const history = usePolling(() => apiRequest<{ items: HistoryEntry[] }>('/api/local/history'), 10000);
  const settings = usePolling(() => apiRequest<Settings>('/api/local/settings'), 60000);
  const [openError, setOpenError] = useState<string | null>(null);

  useRealtimeEvents('/api/local/events', null, (eventName) => {
    if (eventName === 'history:updated' || eventName === 'files:updated') {
      void history.refresh();
    }
    if (eventName === 'settings:updated') {
      void settings.refresh();
    }
  });

  const openOnPc = async (rootId: string, relPath = '', select = false) => {
    setOpenError(null);
    try {
      await apiRequest('/api/local/files/open-location', {
        method: 'POST',
        body: { rootId, path: relPath, select },
      });
    } catch (error) {
      setOpenError(error instanceof Error ? error.message : 'Impossible d’ouvrir le dossier sur le PC.');
    }
  };

  const defaultFolder = settings.data?.sharedFolders[0] ?? null;
  const received = history.data?.items.filter((entry) => entry.direction === 'android_to_pc') ?? [];

  return (
    <Card>
      {defaultFolder && (
        <div className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-slate-50 p-4 dark:border-slate-800 dark:bg-slate-800/50">
          <div className="min-w-0 flex-1 space-y-1">
            <p className="text-xs font-medium uppercase tracking-wide text-slate-500 dark:text-slate-400">
              Dossier de réception par défaut ({defaultFolder.label})
            </p>
            <p className="break-all font-mono text-xs text-slate-700 dark:text-slate-200">{defaultFolder.path}</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" onClick={() => void openOnPc(defaultFolder.id)}>
              <FolderOpen size={16} /> Ouvrir sur le PC
            </Button>
            {onOpenFiles && (
              <Button variant="ghost" onClick={() => onOpenFiles(defaultFolder.id)}>
                Voir dans Fichiers
              </Button>
            )}
          </div>
        </div>
      )}

      <p className="mb-5 text-sm text-slate-500 dark:text-slate-400">
        Depuis le téléphone, choisissez « Envoyer au PC ». Les fichiers arrivent dans le dossier sélectionné et peuvent aussi être téléchargés ci-dessous dans un autre dossier du PC.
      </p>

      <div className="mb-4"><ErrorBanner message={openError} /></div>

      {received.length > 0 ? (
        <ul className="divide-y divide-slate-100 dark:divide-slate-800">
          {received.map((entry) => {
            const canAccessFile = entry.status === 'completed' && Boolean(entry.rootId) && Boolean(entry.relativePath);
            return (
              <li key={entry.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium">{entry.fileName}</p>
                  <p className="text-xs text-slate-500 tabular-nums">
                    {entry.deviceName} · {formatBytes(entry.size)} · {formatDate(entry.endedAt)}
                  </p>
                  {entry.relativePath && (
                    <p className="truncate font-mono text-[11px] text-slate-400">{entry.relativePath}</p>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {canAccessFile && entry.rootId && entry.relativePath && (
                    <>
                      <a
                        href={`/api/local/files/download?root=${encodeURIComponent(entry.rootId)}&path=${encodeURIComponent(entry.relativePath)}`}
                        download={entry.fileName}
                        className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl bg-teal-600 px-3 py-2 text-xs font-medium text-white transition hover:bg-teal-500"
                      >
                        <Download size={14} /> Télécharger
                      </a>
                      <Button
                        variant="secondary"
                        onClick={() => void openOnPc(entry.rootId!, entry.relativePath!, true)}
                        className="min-h-[40px] px-3 py-2 text-xs"
                      >
                        <FolderOpen size={14} /> Dossier
                      </Button>
                    </>
                  )}
                  <Badge tone={entry.status === 'completed' ? 'success' : entry.status === 'failed' ? 'error' : 'neutral'}>
                    {entry.status === 'completed' ? 'Reçu' : entry.status === 'failed' ? 'Échec' : 'Annulé'}
                  </Badge>
                </div>
              </li>
            );
          })}
        </ul>
      ) : (
        <EmptyState icon={<Download size={22} />} title="Aucune réception pour le moment" />
      )}
    </Card>
  );
}
