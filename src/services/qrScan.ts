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

type DecodableImage = {
  width: number;
  height: number;
  source: CanvasImageSource;
  close: () => void;
};

async function decodeImage(file: File): Promise<DecodableImage> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
      return { width: bmp.width, height: bmp.height, source: bmp, close: () => bmp.close() };
    } catch {
      try {
        const bmp = await createImageBitmap(file);
        return { width: bmp.width, height: bmp.height, source: bmp, close: () => bmp.close() };
      } catch {
        // Repli sur HTMLImageElement ci-dessous.
      }
    }
  }
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Impossible de charger cette image.'));
      el.src = objectUrl;
    });
    return {
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      source: img,
      close: () => URL.revokeObjectURL(objectUrl),
    };
  } catch (err) {
    URL.revokeObjectURL(objectUrl);
    throw err;
  }
}

function applyBradleyAdaptiveThreshold(imageData: ImageData): string | null {
  const w = imageData.width;
  const h = imageData.height;
  const src = imageData.data;
  const lum = new Uint8Array(w * h);
  const integral = new Uint32Array((w + 1) * (h + 1));
  const stride = w + 1;

  for (let y = 0; y < h; y += 1) {
    let rowSum = 0;
    for (let x = 0; x < w; x += 1) {
      const idx = (y * w + x) * 4;
      const l = Math.round(src[idx] * 0.299 + src[idx + 1] * 0.587 + src[idx + 2] * 0.114);
      lum[y * w + x] = l;
      rowSum += l;
      integral[(y + 1) * stride + (x + 1)] = integral[y * stride + (x + 1)] + rowSum;
    }
  }

  const radius = Math.max(8, Math.round(Math.min(w, h) / 14));
  for (let py = 0; py < h; py += 1) {
    const y1 = Math.max(0, py - radius);
    const y2 = Math.min(h - 1, py + radius);
    for (let px = 0; px < w; px += 1) {
      const x1 = Math.max(0, px - radius);
      const x2 = Math.min(w - 1, px + radius);
      const area = (x2 - x1 + 1) * (y2 - y1 + 1);
      const sum =
        integral[(y2 + 1) * stride + (x2 + 1)] -
        integral[y1 * stride + (x2 + 1)] -
        integral[(y2 + 1) * stride + x1] +
        integral[y1 * stride + x1];
      const v = lum[py * w + px] * area < sum * 0.88 ? 0 : 255;
      const outIdx = (py * w + px) * 4;
      src[outIdx] = v;
      src[outIdx + 1] = v;
      src[outIdx + 2] = v;
      src[outIdx + 3] = 255;
    }
  }

  const hit = jsQR(src, w, h, { inversionAttempts: 'attemptBoth' });
  return hit?.data ?? null;
}

function scanCanvas(
  canvas: HTMLCanvasElement,
  context: CanvasRenderingContext2D,
  source: CanvasImageSource,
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
  context.drawImage(source, sx, sy, sw, sh, 0, 0, width, height);

  const imageData = context.getImageData(0, 0, width, height);
  const direct = jsQR(imageData.data, width, height, { inversionAttempts: 'attemptBoth' });
  if (direct?.data) return direct.data;

  if (!enhanceContrast) return null;
  return applyBradleyAdaptiveThreshold(imageData);
}

export async function readPairingUrlFromImage(file: File): Promise<string> {
  const image = await decodeImage(file);
  try {
    const detector = getBarcodeDetector();
    if (detector && typeof ImageBitmap !== 'undefined' && image.source instanceof ImageBitmap) {
      try {
        const found = await detector.detect(image.source);
        const match = found.find((item) => typeof item.rawValue === 'string' && item.rawValue.trim().length > 0);
        if (match?.rawValue) return match.rawValue.trim();
      } catch {
        // Poursuit avec jsQR multi-échelles ci-dessous.
      }
    }

    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('Impossible de lire la photo.');

    const w = image.width;
    const h = image.height;
    const minDim = Math.min(w, h);

    // 1. Image complète à plusieurs résolutions (700/1000 lissent le moiré des écrans LCD)
    for (const size of [700, 1000, 1400, 2000]) {
      const hit = scanCanvas(canvas, context, image.source, 0, 0, w, h, size, false);
      if (hit) return hit;
    }

    // 2. Recadrages centrés + seuillage adaptatif local (gère les reflets et écrans brillants)
    for (const ratio of [0.72, 0.52, 0.36]) {
      const side = Math.round(minDim * ratio);
      const sx = Math.max(0, Math.round((w - side) / 2));
      const sy = Math.max(0, Math.round((h - side) / 2));
      const hit = scanCanvas(canvas, context, image.source, sx, sy, side, side, 900, true);
      if (hit) return hit;
    }

    // 3. Dernier essai avec seuillage adaptatif local sur l'image complète
    const fullAdaptive = scanCanvas(canvas, context, image.source, 0, 0, w, h, 1100, true);
    if (fullAdaptive) return fullAdaptive;

    throw new Error('Aucun QR code détecté. Rapprochez-vous du QR code ou collez son lien manuellement.');
  } finally {
    image.close();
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
