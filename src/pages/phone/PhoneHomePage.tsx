import { useState } from 'react';
import { ArrowLeftRight, ArrowRight, FolderOpen, HardDrive, Monitor, Stethoscope } from 'lucide-react';
import { AiDiagnosticModal } from '@/components/AiModals';
import { Badge, Button, Card, EmptyState, PageHeader } from '@/components/ui';
import { usePolling } from '@/hooks/usePolling';
import { useRealtimeEvents } from '@/hooks/useRealtimeEvents';
import { apiRequest, formatBytes, formatDate } from '@/services/api';
import { hasNativeApp, openNativeLauncher } from '@/services/nativeBridge';
import type { HistoryEntry } from '@/types';

interface Props {
  token: string;
  computerName: string;
  onNavigate: (page: 'transfer' | 'files') => void;
}

export default function PhoneHomePage({ token, computerName, onNavigate }: Props) {
  const history = usePolling(() => apiRequest<{ items: HistoryEntry[] }>('/api/device/history', { token }), 12000, [token]);
  const [showDiagnostic, setShowDiagnostic] = useState(false);

  useRealtimeEvents('/api/device/events', token, (eventName) => {
    if (eventName === 'history:updated') {
      void history.refresh();
    }
  });
  const items = history.data?.items ?? [];
  const nativeApp = hasNativeApp();

  return (
    <>
      <PageHeader title="Accueil" subtitle="Votre téléphone est connecté." />
      <div className="space-y-5">
        <Card>
          <div className="flex items-center gap-3">
            <div className="rounded-xl bg-teal-50 p-2.5 text-teal-600 dark:bg-teal-500/10 dark:text-teal-300">
              <Monitor size={20} />
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-sm text-slate-500 dark:text-slate-400">Ordinateur connecté</p>
              <p className="truncate font-semibold">{computerName}</p>
            </div>
            <Badge tone="success">Connecté</Badge>
          </div>
        </Card>

        <div className="grid grid-cols-2 gap-3">
          <button
            type="button"
            onClick={() => onNavigate('transfer')}
            className="flex flex-col items-start gap-3 rounded-2xl border border-slate-200 bg-white p-4 text-left shadow-sm transition active:scale-[0.98] dark:border-slate-800 dark:bg-slate-900"
          >
            <ArrowLeftRight size={22} className="text-teal-600 dark:text-teal-400" />
            <span className="font-medium">Transférer</span>
          </button>
          <button
            type="button"
            onClick={() => onNavigate('files')}
            className="flex flex-col items-start gap-3 rounded-2xl border border-slate-200 bg-white p-4 text-left shadow-sm transition active:scale-[0.98] dark:border-slate-800 dark:bg-slate-900"
          >
            <FolderOpen size={22} className="text-teal-600 dark:text-teal-400" />
            <span className="font-medium">Parcourir le PC</span>
          </button>
        </div>

        {nativeApp && (
          <button
            type="button"
            onClick={() => void openNativeLauncher('usb')}
            className="flex w-full items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white p-4 text-left shadow-sm transition active:scale-[0.99] dark:border-slate-800 dark:bg-slate-900"
          >
            <div className="flex items-center gap-3">
              <div className="rounded-xl bg-teal-50 p-2.5 text-teal-600 dark:bg-teal-500/10 dark:text-teal-300">
                <HardDrive size={20} />
              </div>
              <div>
                <p className="font-medium">Disque dur / Clé USB (OTG)</p>
                <p className="text-xs text-slate-500 dark:text-slate-400">Revenir à l'explorateur USB sans déconnecter le PC</p>
              </div>
            </div>
            <ArrowRight size={16} className="shrink-0 text-slate-400" />
          </button>
        )}

        <Card>
          <div className="mb-3 flex items-center justify-between">
            <h2 className="font-semibold">Derniers transferts</h2>
            <ArrowRight size={16} className="text-slate-400" />
          </div>
          {items.length === 0 ? (
            <EmptyState icon={<ArrowLeftRight size={20} />} title="Aucun transfert" text="Vos envois et réceptions apparaîtront ici." />
          ) : (
            <ul className="divide-y divide-slate-100 dark:divide-slate-800">
              {items.slice(0, 5).map((entry) => (
                <li key={entry.id} className="flex items-center justify-between gap-3 py-3 text-sm">
                  <span className="truncate font-medium">{entry.fileName}</span>
                  <span className="shrink-0 text-xs text-slate-500">{formatBytes(entry.size)} · {formatDate(entry.endedAt)}</span>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <div className="grid grid-cols-2 gap-3">
          <Button variant="ghost" className="w-full" onClick={() => history.refresh()}>
            Actualiser
          </Button>
          <Button variant="secondary" className="w-full" onClick={() => setShowDiagnostic(true)}>
            <Stethoscope size={16} /> Diagnostic IA
          </Button>
        </div>
      </div>

      {showDiagnostic && (
        <AiDiagnosticModal
          token={token}
          context={{ computerName }}
          onClose={() => setShowDiagnostic(false)}
        />
      )}
    </>
  );
}
