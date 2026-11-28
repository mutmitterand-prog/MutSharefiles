interface NativeLanPlugin {
  openLauncher?: (options?: { action?: 'usb' | 'scan' | '' }) => Promise<void>;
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

export function hasNativeApp(): boolean {
  const cap = getNativeWindow().Capacitor;
  if (!cap) return false;
  if (typeof cap.isNativePlatform === 'function' && cap.isNativePlatform()) {
    return Boolean(cap.Plugins?.Lan?.openLauncher || cap.Plugins?.UsbDirect);
  }
  return Boolean(cap.Plugins?.Lan?.openLauncher);
}

export async function openNativeLauncher(action?: 'usb' | 'scan'): Promise<boolean> {
  const openLauncher = getNativeWindow().Capacitor?.Plugins?.Lan?.openLauncher;
  if (typeof openLauncher !== 'function') return false;
  await openLauncher({ action: action ?? '' });
  return true;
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
