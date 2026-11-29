export interface PendingShareItem {
  name: string;
  size: number;
  mimeType: string;
  filePath: string;
}

interface NativeLanPlugin {
  openLauncher?: (options?: { action?: 'usb' | 'scan' | 'share' | 'home' | '' }) => Promise<void>;
  savePairedPc?: (options: { origin: string; token: string; computerName: string }) => Promise<void>;
  getPairedPc?: () => Promise<{ paired: boolean; origin?: string; token?: string; computerName?: string }>;
  clearPairedPc?: () => Promise<void>;
  getPendingShares?: () => Promise<{ items: PendingShareItem[] }>;
  clearPendingShares?: () => Promise<void>;
  sendSharedFilesToPc?: (options: { origin: string; deviceToken: string; rootId?: string }) => Promise<{ files: number; bytes: number }>;
  shareProgress?: () => Promise<{ sharing: boolean; done: number; total: number; name: string }>;
  cancelShareUpload?: () => Promise<void>;
}

interface NativeWindow extends Window {
  Capacitor?: {
    isNativePlatform?: () => boolean;
    Plugins?: {
      Lan?: NativeLanPlugin;
      UsbDirect?: unknown;
    };
  };
}

function getNativeWindow(): NativeWindow {
  return window as NativeWindow;
}

function getLan(): NativeLanPlugin | undefined {
  return getNativeWindow().Capacitor?.Plugins?.Lan;
}

export function hasNativeApp(): boolean {
  const cap = getNativeWindow().Capacitor;
  if (!cap) return false;
  if (typeof cap.isNativePlatform === 'function' && cap.isNativePlatform()) {
    return Boolean(cap.Plugins?.Lan?.openLauncher || cap.Plugins?.UsbDirect);
  }
  return Boolean(cap.Plugins?.Lan?.openLauncher);
}

export async function openNativeLauncher(action?: 'usb' | 'scan' | 'share' | 'home'): Promise<boolean> {
  const openLauncher = getLan()?.openLauncher;
  if (typeof openLauncher !== 'function') return false;
  await openLauncher({ action: action ?? '' });
  return true;
}

export async function savePairedPcSession(token: string, computerName: string): Promise<void> {
  const savePairedPc = getLan()?.savePairedPc;
  if (typeof savePairedPc !== 'function') return;
  await savePairedPc({ origin: window.location.origin, token, computerName }).catch(() => undefined);
}

export async function clearPairedPcSession(): Promise<void> {
  const clearPairedPc = getLan()?.clearPairedPc;
  if (typeof clearPairedPc !== 'function') return;
  await clearPairedPc().catch(() => undefined);
}

export async function getPendingAndroidShares(): Promise<PendingShareItem[]> {
  const getPendingShares = getLan()?.getPendingShares;
  if (typeof getPendingShares !== 'function') return [];
  const res = await getPendingShares().catch(() => ({ items: [] }));
  return Array.isArray(res?.items) ? res.items : [];
}

export async function clearPendingAndroidShares(): Promise<void> {
  const clearPendingShares = getLan()?.clearPendingShares;
  if (typeof clearPendingShares !== 'function') return;
  await clearPendingShares().catch(() => undefined);
}

export async function sendPendingAndroidSharesToPc(deviceToken: string, rootId?: string): Promise<{ files: number; bytes: number }> {
  const send = getLan()?.sendSharedFilesToPc;
  if (typeof send !== 'function') {
    throw new Error("Envoi direct disponible uniquement dans l'application Android.");
  }
  return send({ origin: window.location.origin, deviceToken, rootId: rootId ?? '' });
}

export async function getNativeShareProgress() {
  const fn = getLan()?.shareProgress;
  if (typeof fn !== 'function') return null;
  return fn().catch(() => null);
}

export async function cancelNativeShareUpload(): Promise<void> {
  await getLan()?.cancelShareUpload?.().catch(() => undefined);
}

export function isAndroidBrowser(): boolean {
  if (hasNativeApp()) return false;
  return /Android/i.test(navigator.userAgent);
}

export function buildNativeAppIntentUrl(targetUrl: string): string {
  const encodedUrl = encodeURIComponent(targetUrl);
  const fallback = encodeURIComponent(targetUrl);
  return `intent://open?url=${encodedUrl}#Intent;scheme=transfert;package=com.transfert.app;S.browser_fallback_url=${fallback};end`;
}
