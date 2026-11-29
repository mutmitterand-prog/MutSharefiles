import { useCallback, useEffect, useState } from 'react';
import { ArrowLeftRight, FolderOpen, HardDrive, History, Home, Settings, Smartphone } from 'lucide-react';
import { AppShell, type NavItem } from '@/components/AppShell';
import { useRealtimeEvents } from '@/hooks/useRealtimeEvents';
import { useTheme } from '@/hooks/useTheme';
import { apiRequest, deviceSession, onUnauthorized } from '@/services/api';
import {
  clearPairedPcSession,
  hasNativeApp,
  openNativeLauncher,
  savePairedPcSession,
} from '@/services/nativeBridge';
import { registerBackHandler } from '@/utils/backHandler';
import PhonePairingPage from './PhonePairingPage';
import PhoneUnpairedPage from './PhoneUnpairedPage';
import PhoneHomePage from './PhoneHomePage';
import PhoneTransferPage from './PhoneTransferPage';
import PhoneFilesPage from './PhoneFilesPage';
import PhoneDevicePage from './PhoneDevicePage';
import PhoneHistoryPage from './PhoneHistoryPage';
import PhoneSettingsPage from './PhoneSettingsPage';

type PhonePage = 'home' | 'transfer' | 'files' | 'device' | 'history' | 'settings';

const NAV: NavItem<PhonePage>[] = [
  { id: 'home', label: 'Accueil', icon: Home },
  { id: 'transfer', label: 'Transfert', icon: ArrowLeftRight },
  { id: 'files', label: 'Fichiers', icon: FolderOpen },
  { id: 'device', label: 'Appareils', icon: Smartphone },
  { id: 'history', label: 'Historique', icon: History },
  { id: 'settings', label: 'Paramètres', icon: Settings },
];

type Session = { status: 'checking' } | { status: 'paired'; token: string; computerName: string } | { status: 'unpaired' };

export default function PhoneApp() {
  const { theme, toggleTheme } = useTheme();
  const [page, setPage] = useState<PhonePage>('home');
  const [session, setSession] = useState<Session>({ status: 'checking' });
  const [pairToken, setPairToken] = useState(() => new URLSearchParams(window.location.search).get('pair'));

  const disconnect = useCallback(() => {
    deviceSession.clear();
    void clearPairedPcSession();
    setSession({ status: 'unpaired' });
  }, []);

  useEffect(() => {
    return onUnauthorized(() => {
      void clearPairedPcSession();
      setSession({ status: 'unpaired' });
    });
  }, []);

  useEffect(() => {
    const token = deviceSession.getToken();
    if (!token) {
      setSession({ status: 'unpaired' });
      return;
    }
    apiRequest<{ computerName: string }>('/api/device/ping', { token })
      .then((data) => setSession({ status: 'paired', token, computerName: data.computerName }))
      .catch((error: { status?: number }) => {
        if (error.status === 401) deviceSession.clear();
        setSession({ status: 'unpaired' });
      });
  }, []);

  useEffect(() => {
    if (session.status === 'paired') {
      void savePairedPcSession(session.token, session.computerName);
    }
  }, [session]);

  useRealtimeEvents(
    session.status === 'paired' ? '/api/device/events' : null,
    session.status === 'paired' ? session.token : null,
    (eventName) => {
      if (eventName === 'device:revoked') {
        disconnect();
      }
    },
  );

  useEffect(() => {
    if (session.status !== 'paired') return;
    const verify = () => {
      apiRequest<{ computerName: string }>('/api/device/ping', { token: session.token }).catch(() => undefined);
    };
    const timer = window.setInterval(verify, 10000);
    const onFocus = () => verify();
    const onVisibility = () => {
      if (document.visibilityState === 'visible') verify();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [session]);

  const handlePaired = useCallback((token: string, computerName: string) => {
    setPairToken(null);
    window.history.replaceState(null, '', '/');
    setSession({ status: 'paired', token, computerName });
  }, []);

  useEffect(() => {
    if (pairToken || session.status !== 'paired') return;
    return registerBackHandler(() => {
      const ev = new CustomEvent('transfert:back', { cancelable: true });
      window.dispatchEvent(ev);
      if (ev.defaultPrevented) return true;
      if (page !== 'home') {
        setPage('home');
        return true;
      }
      if (hasNativeApp()) {
        void openNativeLauncher('home');
        return true;
      }
      return false;
    });
  }, [pairToken, session.status, page]);

  if (pairToken) {
    return (
      <PhonePairingPage
        pairToken={pairToken}
        onPaired={handlePaired}
      />
    );
  }

  if (session.status === 'checking') {
    return <div className="flex min-h-screen items-center justify-center text-sm text-slate-500">Vérification de la connexion...</div>;
  }

  if (session.status === 'unpaired') {
    return <PhoneUnpairedPage />;
  }

  const nativeApp = hasNativeApp();

  return (
    <AppShell
      brandName="TRANSFERT"
      brandIcon={Smartphone}
      items={NAV}
      active={page}
      onSelect={setPage}
      theme={theme}
      onToggleTheme={toggleTheme}
      headerRight={
        nativeApp ? (
          <button
            type="button"
            onClick={() => void openNativeLauncher('usb')}
            className="inline-flex min-h-[40px] items-center gap-1.5 whitespace-nowrap rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-semibold text-teal-700 transition hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-teal-300"
          >
            <HardDrive size={15} />
            <span>USB OTG</span>
          </button>
        ) : undefined
      }
      onOpenTransfer={page !== 'transfer' ? () => setPage('transfer') : undefined}
    >
      {page === 'home' && <PhoneHomePage token={session.token} computerName={session.computerName} onNavigate={setPage} />}
      {page === 'transfer' && <PhoneTransferPage token={session.token} />}
      {page === 'files' && <PhoneFilesPage token={session.token} />}
      {page === 'device' && <PhoneDevicePage token={session.token} computerName={session.computerName} onDisconnect={disconnect} />}
      {page === 'history' && <PhoneHistoryPage token={session.token} />}
      {page === 'settings' && <PhoneSettingsPage computerName={session.computerName} theme={theme} onToggleTheme={toggleTheme} />}
    </AppShell>
  );
}
