import { useState } from 'react';
import { ArrowDown, ArrowUp, ChevronDown, ChevronUp, Loader2, Pause } from 'lucide-react';
import { Badge, ProgressBar } from '@/components/ui';
import { formatBytes, formatEta, formatSpeed } from '@/services/api';
import { useGlobalTransfers, type GlobalTransferItem } from '@/services/transferTracker';

interface GlobalTransferIndicatorProps {
  onOpenTransfer?: () => void;
}

function computeTotals(transfers: GlobalTransferItem[]) {
  const totalBytes = transfers.reduce((sum, item) => sum + Math.max(0, item.total), 0);
  const transferredBytes = transfers.reduce(
    (sum, item) => sum + Math.min(Math.max(0, item.transferred), Math.max(0, item.total)),
    0,
  );
  const activeItems = transfers.filter((item) => item.status === 'active');
  const preparingCount = transfers.filter((item) => item.status === 'preparing').length;
  const pausedCount = transfers.filter((item) => item.status === 'paused').length;
  const waitingCount = transfers.filter((item) => item.status === 'waiting').length;
  const totalSpeed = activeItems.reduce((sum, item) => sum + Math.max(0, item.speed), 0);
  const percent = totalBytes > 0 ? Math.min(100, (transferredBytes / totalBytes) * 100) : 0;

  return {
    totalBytes,
    transferredBytes,
    activeCount: activeItems.length,
    preparingCount,
    pausedCount,
    waitingCount,
    totalSpeed,
    percent,
    allPaused: pausedCount === transfers.length,
    allPreparing: preparingCount > 0 && activeItems.length === 0 && pausedCount === 0,
  };
}

export function GlobalTransferIndicator({ onOpenTransfer }: GlobalTransferIndicatorProps) {
  const transfers = useGlobalTransfers();
  const [expanded, setExpanded] = useState(false);

  if (transfers.length === 0) return null;

  const stats = computeTotals(transfers);
  const hasUpload = transfers.some((item) => item.direction === 'upload');
  const hasDownload = transfers.some((item) => item.direction === 'download');
  const single = transfers.length === 1 ? transfers[0] : null;
  const remainingBytes = Math.max(0, stats.totalBytes - stats.transferredBytes);
  const eta = !stats.allPaused ? formatEta(remainingBytes, stats.totalSpeed) : '';

  const headline = single
    ? `${single.direction === 'upload' ? 'Envoi' : 'Réception'} · ${single.fileName}`
    : `${transfers.length} transferts en cours`;

  const statusLabel = stats.allPaused
    ? 'En pause'
    : stats.allPreparing
      ? 'Préparation (SHA-256)...'
      : stats.totalSpeed > 0
        ? formatSpeed(stats.totalSpeed)
        : 'Démarrage...';

  return (
    <div
      role="status"
      aria-live="polite"
      className="border-b border-teal-200/80 bg-teal-50/95 px-4 py-2.5 text-slate-900 backdrop-blur dark:border-teal-500/20 dark:bg-slate-900/95 dark:text-slate-100 sm:px-6 md:px-10"
    >
      <div className="mx-auto w-full max-w-5xl space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-teal-600 text-white">
              {stats.allPaused ? (
                <Pause size={15} />
              ) : stats.allPreparing ? (
                <Loader2 size={15} className="animate-spin" />
              ) : hasUpload && !hasDownload ? (
                <ArrowUp size={15} />
              ) : (
                <ArrowDown size={15} />
              )}
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <p className="truncate text-sm font-medium">{headline}</p>
                {stats.allPaused ? (
                  <Badge tone="warning">En pause</Badge>
                ) : (
                  <Badge tone="info">{Math.round(stats.percent)} %</Badge>
                )}
              </div>
              <p className="truncate text-xs text-slate-600 dark:text-slate-400">
                {formatBytes(stats.transferredBytes)} / {formatBytes(stats.totalBytes)} · {statusLabel}
                {eta ? ` · ${eta}` : ''}
                {transfers.length > 1 && stats.waitingCount > 0 ? ` · ${stats.waitingCount} en attente` : ''}
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {onOpenTransfer && (
              <button
                type="button"
                onClick={onOpenTransfer}
                className="rounded-lg bg-teal-600 px-2.5 py-1 text-xs font-medium text-white transition hover:bg-teal-500"
              >
                Voir
              </button>
            )}
            {transfers.length > 1 && (
              <button
                type="button"
                onClick={() => setExpanded((value) => !value)}
                aria-label={expanded ? 'Masquer le détail des transferts' : 'Afficher le détail des transferts'}
                className="rounded-lg p-1.5 text-slate-600 transition hover:bg-teal-100 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                {expanded ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
              </button>
            )}
          </div>
        </div>

        <ProgressBar value={stats.percent} tone={stats.allPaused ? 'primary' : 'primary'} />

        {expanded && transfers.length > 1 && (
          <ul className="max-h-40 space-y-1.5 overflow-y-auto pt-1 text-xs">
            {transfers.map((item) => {
              const itemPercent = item.total > 0 ? Math.min(100, (item.transferred / item.total) * 100) : 0;
              return (
                <li
                  key={item.id}
                  className="flex items-center justify-between gap-3 rounded-lg bg-white/70 px-2.5 py-1.5 dark:bg-slate-800/70"
                >
                  <span className="flex min-w-0 items-center gap-1.5 truncate font-medium">
                    {item.direction === 'upload' ? (
                      <ArrowUp size={12} className="shrink-0 text-teal-600" />
                    ) : (
                      <ArrowDown size={12} className="shrink-0 text-teal-600" />
                    )}
                    <span className="truncate">{item.fileName}</span>
                  </span>
                  <span className="shrink-0 text-slate-500 dark:text-slate-400">
                    {item.status === 'preparing'
                      ? 'SHA-256...'
                      : item.status === 'waiting'
                        ? 'En attente'
                        : item.status === 'paused'
                          ? 'En pause'
                          : `${Math.round(itemPercent)} %${item.speed > 0 ? ` · ${formatSpeed(item.speed)}` : ''}`}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
