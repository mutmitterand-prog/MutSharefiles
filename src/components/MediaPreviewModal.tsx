import { useEffect, useState } from 'react';
import { Download, ExternalLink, FileText, Music } from 'lucide-react';
import { Button, Modal } from '@/components/ui';
import { formatBytes } from '@/services/api';

export interface PreviewTarget {
  url: string;
  fileName: string;
  mimeType: string;
  size: number;
}

interface Props {
  preview: PreviewTarget;
  onClose: () => void;
  onDownload?: () => void;
  downloading?: boolean;
}

const TEXT_EXTENSIONS = new Set(['txt', 'md', 'log', 'csv', 'json', 'xml', 'yml', 'yaml', 'ini', 'conf']);

export function MediaPreviewModal({ preview, onClose, onDownload, downloading }: Props) {
  const ext = preview.fileName.split('.').pop()?.toLowerCase() ?? '';
  const isImage = preview.mimeType.startsWith('image/') && preview.mimeType !== 'image/svg+xml';
  const isVideo = preview.mimeType.startsWith('video/');
  const isAudio = preview.mimeType.startsWith('audio/');
  const isPdf = preview.mimeType === 'application/pdf';
  const isText = preview.mimeType.startsWith('text/') || preview.mimeType === 'application/json' || TEXT_EXTENSIONS.has(ext);

  const [textContent, setTextContent] = useState<string | null>(null);
  const [textError, setTextError] = useState<string | null>(null);

  useEffect(() => {
    if (!isText) return;
    const abort = new AbortController();
    setTextContent(null);
    setTextError(null);
    fetch(preview.url, { signal: abort.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const raw = await res.text();
        setTextContent(raw.length > 250_000 ? `${raw.slice(0, 250_000)}\n\n… (aperçu tronqué à 250 000 caractères)` : raw);
      })
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setTextError('Impossible de charger le contenu texte.');
      });
    return () => abort.abort();
  }, [isText, preview.url]);

  return (
    <Modal title={preview.fileName} onClose={onClose} maxWidth="xl">
      <div className="space-y-4">
        <p className="text-xs text-slate-500 tabular-nums">
          {formatBytes(preview.size)} · {preview.mimeType}
        </p>

        {isImage && (
          <div className="flex justify-center rounded-xl bg-slate-100 p-2 dark:bg-slate-950">
            <img src={preview.url} alt={preview.fileName} className="max-h-[62vh] w-auto rounded-lg object-contain" />
          </div>
        )}

        {isVideo && (
          <video
            src={preview.url}
            controls
            autoPlay
            playsInline
            className="max-h-[62vh] w-full rounded-xl bg-black"
          />
        )}

        {isAudio && (
          <div className="flex flex-col items-center gap-4 rounded-xl border border-slate-200 bg-slate-50 p-6 dark:border-slate-800 dark:bg-slate-950">
            <div className="rounded-2xl bg-teal-50 p-4 text-teal-600 dark:bg-teal-500/10 dark:text-teal-300">
              <Music size={28} />
            </div>
            <audio src={preview.url} controls autoPlay className="w-full" />
          </div>
        )}

        {isPdf && (
          <iframe
            src={preview.url}
            title={preview.fileName}
            className="h-[60vh] w-full rounded-xl border border-slate-200 bg-white dark:border-slate-800"
          />
        )}

        {isText && (
          <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 dark:border-slate-800 dark:bg-slate-950">
            {textError ? (
              <p className="text-sm text-rose-600">{textError}</p>
            ) : textContent === null ? (
              <p className="text-sm text-slate-500">Chargement de l'aperçu…</p>
            ) : (
              <pre className="max-h-[55vh] overflow-auto whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-slate-800 dark:text-slate-200">
                {textContent}
              </pre>
            )}
          </div>
        )}

        {!isImage && !isVideo && !isAudio && !isPdf && !isText && (
          <div className="flex flex-col items-center gap-3 rounded-xl border border-slate-200 bg-slate-50 p-6 text-center dark:border-slate-800 dark:bg-slate-950">
            <FileText size={32} className="text-slate-400" />
            <p className="text-sm text-slate-600 dark:text-slate-300">
              L'aperçu direct n'est pas disponible pour ce format. Vous pouvez le télécharger ou l'ouvrir dans une autre application.
            </p>
            <a
              href={preview.url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <ExternalLink size={16} /> Ouvrir dans le navigateur
            </a>
          </div>
        )}

        <div className="flex flex-wrap justify-end gap-2 pt-2">
          {onDownload && (
            <Button onClick={onDownload} disabled={downloading} className="min-h-[44px]">
              <Download size={16} /> Télécharger sur le téléphone
            </Button>
          )}
          <Button variant="secondary" onClick={onClose} className="min-h-[44px]">
            Fermer
          </Button>
        </div>
      </div>
    </Modal>
  );
}
