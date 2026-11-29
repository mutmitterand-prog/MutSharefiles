declare global {
  interface Window {
    __transfertHandleBack?: () => boolean;
  }
}

export function registerBackHandler(handler: () => boolean): () => void {
  window.__transfertHandleBack = handler;
  return () => {
    if (window.__transfertHandleBack === handler) {
      delete window.__transfertHandleBack;
    }
  };
}
