import jsQR from 'jsqr';

interface BarcodeDetectorResult {
  rawValue?: string;
}

interface NativeBarcodeDetector {
  detect(source: ImageBitmapSource): Promise<BarcodeDetectorResult[]>;
}

type BarcodeDetectorCtor = new (options?: { formats?: string[] }) => NativeBarcodeDetector;

function getBarcodeDetector(): NativeBarcodeDetector | null {
  const ctor = (window as Window & { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector;
  if (typeof ctor !== 'function') return null;
  try {
    return new ctor({ formats: ['qr_code'] });
  } catch {
    return null;
  }
}

async function decodeBitmap(file: File): Promise<ImageBitmap> {
  try {
    return await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    return createImageBitmap(file);
  }
}

function scanCanvas(
  canvas: HTMLCanvasElement,
  context: CanvasRenderingContext2D,
  bitmap: ImageBitmap,
  sx: number,
  sy: number,
  sw: number,
  sh: number,
  targetMaxSide: number,
  enhanceContrast = false,
): string | null {
  const scale = Math.min(1, targetMaxSide / Math.max(sw, sh));
  const width = Math.max(1, Math.round(sw * scale));
  const height = Math.max(1, Math.round(sh * scale));
  canvas.width = width;
  canvas.height = height;
  context.imageSmoothingEnabled = true;
  context.drawImage(bitmap, sx, sy, sw, sh, 0, 0, width, height);

  const imageData = context.getImageData(0, 0, width, height);
  const direct = jsQR(imageData.data, width, height, { inversionAttempts: 'attemptBoth' });
  if (direct?.data) return direct.data;

  if (!enhanceContrast) return null;

  // Améliore le contraste des photos d'écran (reflets / sous-pixels LCD) par seuillage adaptatif global.
  const pixels = imageData.data;
  let minLum = 255;
  let maxLum = 0;
  const lum = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < pixels.length; i += 4, p += 1) {
    const l = Math.round(pixels[i] * 0.299 + pixels[i + 1] * 0.587 + pixels[i + 2] * 0.114);
    lum[p] = l;
    if (l < minLum) minLum = l;
    if (l > maxLum) maxLum = l;
  }
  const span = Math.max(1, maxLum - minLum);
  const mid = (minLum + maxLum) / 2;
  for (let i = 0, p = 0; i < pixels.length; i += 4, p += 1) {
    const normalized = ((lum[p] - minLum) * 255) / span;
    const v = normalized >= mid - minLum ? 255 : 0;
    pixels[i] = v;
    pixels[i + 1] = v;
    pixels[i + 2] = v;
    pixels[i + 3] = 255;
  }
  const boosted = jsQR(pixels, width, height, { inversionAttempts: 'attemptBoth' });
  return boosted?.data ?? null;
}

export async function readPairingUrlFromImage(file: File): Promise<string> {
  const bitmap = await decodeBitmap(file);
  try {
    const detector = getBarcodeDetector();
    if (detector) {
      try {
        const found = await detector.detect(bitmap);
        const match = found.find((item) => typeof item.rawValue === 'string' && item.rawValue.trim().length > 0);
        if (match?.rawValue) return match.rawValue.trim();
      } catch {
        // Poursuit avec jsQR multi-échelles ci-dessous.
      }
    }

    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('Impossible de lire la photo.');

    const w = bitmap.width;
    const h = bitmap.height;
    const minDim = Math.min(w, h);

    // 1. Image complète à plusieurs résolutions
    for (const size of [1200, 1800, 2400]) {
      const hit = scanCanvas(canvas, context, bitmap, 0, 0, w, h, size, false);
      if (hit) return hit;
    }

    // 2. Recadrages centrés (réduit le moiré d'écran et le bruit d'arrière-plan) + renforcement du contraste
    for (const ratio of [0.68, 0.48]) {
      const side = Math.round(minDim * ratio);
      const sx = Math.max(0, Math.round((w - side) / 2));
      const sy = Math.max(0, Math.round((h - side) / 2));
      const hit = scanCanvas(canvas, context, bitmap, sx, sy, side, side, 1000, true);
      if (hit) return hit;
    }

    // 3. Dernier essai avec contraste renforcé sur l'image complète
    const fullContrast = scanCanvas(canvas, context, bitmap, 0, 0, w, h, 1400, true);
    if (fullContrast) return fullContrast;

    throw new Error('Aucun QR code détecté. Rapprochez-vous du QR code ou collez son lien manuellement.');
  } finally {
    bitmap.close();
  }
}

export function parsePairingUrl(raw: string): URL {
  const trimmed = raw.trim();
  const embedded = trimmed.match(/https?:\/\/[^\s]+/i)?.[0] ?? trimmed;
  let url: URL;
  try {
    url = new URL(embedded);
  } catch {
    throw new Error('Ce QR code n\'est pas celui de TRANSFERT.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Ce QR code n\'est pas celui de TRANSFERT.');
  }
  if (!url.searchParams.get('pair')) {
    throw new Error('Ce QR code n\'est pas celui de TRANSFERT.');
  }
  return url;
}
