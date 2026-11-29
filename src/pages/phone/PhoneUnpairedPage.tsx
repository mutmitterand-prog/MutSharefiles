import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import jsQR from 'jsqr';
import { Camera, HardDrive, ImagePlus, Link2, Wifi } from 'lucide-react';
import { Button, Card, ErrorBanner } from '@/components/ui';
import { hasNativeApp, openNativeLauncher } from '@/services/nativeBridge';
import { parsePairingUrl, readPairingUrlFromImage } from '@/services/qrScan';
import { registerBackHandler } from '@/utils/backHandler';

export default function PhoneUnpairedPage() {
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const galleryInputRef = useRef<HTMLInputElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [scanning, setScanning] = useState(false);
  const [liveCamera, setLiveCamera] = useState(false);
  const [manualUrl, setManualUrl] = useState('');
  const [error, setError] = useState<string | null>(null);
  const nativeApp = hasNativeApp();

  const stopLiveCamera = () => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
    setLiveCamera(false);
  };

  useEffect(() => () => stopLiveCamera(), []);

  useEffect(() => {
    return registerBackHandler(() => {
      if (liveCamera) {
        stopLiveCamera();
        return true;
      }
      if (nativeApp) {
        void openNativeLauncher('home');
        return true;
      }
      return false;
    });
  }, [liveCamera, nativeApp]);

  const openPairingTarget = (raw: string) => {
    const parsed = parsePairingUrl(raw);
    // Conserve l'origine courante si le QR code pointe vers le même serveur sur une autre interface IP.
    window.location.assign(parsed.toString());
  };

  const handleFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setScanning(true);
    setError(null);
    try {
      const raw = await readPairingUrlFromImage(file);
      openPairingTarget(raw);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Lecture du QR code impossible.');
      setScanning(false);
    }
  };

  const startScan = async () => {
    setError(null);
    if (nativeApp) {
      await openNativeLauncher('scan');
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      cameraInputRef.current?.click();
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false,
      });
      streamRef.current = stream;
      setLiveCamera(true);
    } catch {
      // Sur HTTP local sans HTTPS, la WebView bloque parfois getUserMedia : repli sur l'appareil photo natif.
      cameraInputRef.current?.click();
    }
  };

  useEffect(() => {
    if (!liveCamera || !streamRef.current || !videoRef.current) return;
    const video = videoRef.current;
    video.srcObject = streamRef.current;
    void video.play();
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d', { willReadFrequently: true });
    let active = true;
    let rafId = 0;

    const tick = () => {
      if (!active) return;
      if (video.readyState === video.HAVE_ENOUGH_DATA && video.videoWidth > 0 && context) {
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        context.drawImage(video, 0, 0, canvas.width, canvas.height);
        const image = context.getImageData(0, 0, canvas.width, canvas.height);
        const code = jsQR(image.data, image.width, image.height, { inversionAttempts: 'attemptBoth' });
        if (code?.data) {
          try {
            stopLiveCamera();
            openPairingTarget(code.data);
            return;
          } catch (err) {
            setError(err instanceof Error ? err.message : 'QR code invalide.');
          }
        }
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);

    return () => {
      active = false;
      cancelAnimationFrame(rafId);
    };
  }, [liveCamera]);

  const submitManual = (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    try {
      openPairingTarget(manualUrl);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Lien invalide.');
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-slate-100 px-5 py-10 text-slate-900 dark:bg-slate-950 dark:text-slate-100">
      <div className="w-full max-w-sm space-y-6">
        <div className="flex flex-col items-center gap-3 text-center">
          <div className="rounded-2xl bg-teal-600 p-3 text-white">
            <Wifi size={28} />
          </div>
          <h1 className="text-2xl font-semibold tracking-tight">Téléphone non connecté</h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Affichez le QR code sur votre ordinateur, puis scannez-le pour vous connecter.
          </p>
        </div>

        <Card>
          <div className="flex flex-col gap-3">
            {liveCamera ? (
              <div className="space-y-3">
                <video ref={videoRef} playsInline muted className="w-full rounded-xl bg-black" />
                <Button variant="secondary" className="w-full" onClick={stopLiveCamera}>
                  Annuler la caméra
                </Button>
              </div>
            ) : (
              <>
                <Button className="w-full py-3" disabled={scanning} onClick={startScan}>
                  <Camera size={18} /> {scanning ? 'Lecture du QR code...' : 'Scanner le QR code'}
                </Button>
                <Button
                  variant="secondary"
                  className="w-full py-2.5"
                  disabled={scanning}
                  onClick={() => galleryInputRef.current?.click()}
                >
                  <ImagePlus size={18} /> Choisir une photo / capture
                </Button>
                {nativeApp && (
                  <Button
                    variant="secondary"
                    className="w-full py-2.5"
                    onClick={() => void openNativeLauncher('usb')}
                  >
                    <HardDrive size={18} /> Explorer un disque USB (OTG)
                  </Button>
                )}
              </>
            )}

            <input
              ref={cameraInputRef}
              type="file"
              accept="image/*"
              capture="environment"
              className="hidden"
              onChange={handleFile}
            />
            <input
              ref={galleryInputRef}
              type="file"
              accept="image/*"
              className="hidden"
              onChange={handleFile}
            />

            <ol className="list-decimal space-y-1.5 pl-5 pt-1 text-xs text-slate-500 dark:text-slate-400">
              <li>Touchez « Scanner le QR code » ou utilisez directement l'appareil photo du téléphone.</li>
              <li>Vous pouvez aussi renouveler le QR code sur l'écran du PC s'il a expiré (5 min).</li>
            </ol>

            <details className="pt-1">
              <summary className="flex cursor-pointer items-center gap-1.5 text-xs font-medium text-teal-600 dark:text-teal-400">
                <Link2 size={14} /> Coller le lien de jumelage manuellement
              </summary>
              <form onSubmit={submitManual} className="mt-2 flex gap-2">
                <input
                  value={manualUrl}
                  onChange={(e) => setManualUrl(e.target.value)}
                  placeholder="http://192.168.1.x:PORT/?pair=..."
                  className="min-w-0 flex-1 rounded-xl border border-slate-200 bg-transparent px-3 py-2 text-xs outline-none focus:border-teal-500 dark:border-slate-700"
                />
                <Button type="submit" variant="secondary" className="px-3 py-2 text-xs">
                  Ouvrir
                </Button>
              </form>
            </details>

            <ErrorBanner message={error} />
          </div>
        </Card>
      </div>
    </div>
  );
}
