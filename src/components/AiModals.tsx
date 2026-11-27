import { useEffect, useState } from 'react';
import { Check, FolderInput, Loader2, Sparkles, Stethoscope, Wand2 } from 'lucide-react';
import { Badge, Button, ErrorBanner, Modal } from '@/components/ui';
import { apiRequest, formatBytes } from '@/services/api';
import type {
  AiDiagnosticResult,
  AiFileAnalysis,
  AiOrganizationResult,
  AiOrganizationSuggestion,
} from '@/types';

const DIAGNOSTIC_PRESETS = [
  'Le téléphone ne trouve pas le PC sur le Wi-Fi',
  'Disque dur ou clé USB OTG non détecté ou bloqué en lecture seule',
  'Le transfert est très lent ou se coupe en cours de route',
  'Le scan du QR code échoue ou demande une nouvelle autorisation',
];

export function AiAnalyzeModal({
  rootId,
  filePath,
  fileName,
  token,
  onRename,
  onClose,
}: {
  rootId: string;
  filePath: string;
  fileName: string;
  token?: string;
  onRename?: (suggestedName: string) => Promise<void>;
  onClose: () => void;
}) {
  const [loading, setLoading] = useState(true);
  const [renaming, setRenaming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [analysis, setAnalysis] = useState<AiFileAnalysis | null>(null);

  useEffect(() => {
    let cancelled = false;
    const endpoint = token ? '/api/device/ai/analyze-file' : '/api/local/ai/analyze-file';
    setLoading(true);
    setError(null);
    apiRequest<AiFileAnalysis>(endpoint, {
      method: 'POST',
      token,
      body: { rootId, path: filePath },
    })
      .then((result) => {
        if (!cancelled) setAnalysis(result);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Analyse IA impossible.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [rootId, filePath, token]);

  const handleRename = async () => {
    if (!analysis || !onRename) return;
    setRenaming(true);
    setError(null);
    try {
      await onRename(analysis.suggestedName);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Renommage impossible.');
    } finally {
      setRenaming(false);
    }
  };

  return (
    <Modal title={`Analyse IA — ${fileName}`} maxWidth="xl" onClose={onClose}>
      <div className="space-y-4">
        {loading && (
          <div className="flex items-center gap-3 py-6 text-sm text-slate-500">
            <Loader2 size={18} className="animate-spin text-teal-600" />
            Lecture et analyse du fichier en cours...
          </div>
        )}
        <ErrorBanner message={error} />
        {analysis && (
          <>
            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
              <Badge tone="info">{analysis.suggestedCategory}</Badge>
              <span>{formatBytes(analysis.size)}</span>
              <span className="truncate font-mono text-slate-400">{analysis.suggestedName}</span>
            </div>

            <div className="rounded-xl bg-slate-50 p-4 text-sm leading-relaxed text-slate-700 dark:bg-slate-800/60 dark:text-slate-200">
              {analysis.summary}
            </div>

            {analysis.keyPoints.length > 0 && (
              <div>
                <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Points clés</p>
                <ul className="space-y-1.5 text-sm text-slate-700 dark:text-slate-300">
                  {analysis.keyPoints.map((point, idx) => (
                    <li key={idx} className="flex items-start gap-2">
                      <Sparkles size={14} className="mt-1 shrink-0 text-teal-600" />
                      <span>{point}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {analysis.extractedText.trim() && (
              <div>
                <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">
                  Texte / OCR extrait
                </p>
                <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-xl border border-slate-200 bg-slate-50 p-3 font-mono text-xs text-slate-700 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-300">
                  {analysis.extractedText}
                </pre>
              </div>
            )}

            <div className="flex flex-wrap justify-end gap-2 pt-2">
              {onRename && analysis.suggestedName !== analysis.fileName && (
                <Button onClick={handleRename} disabled={renaming}>
                  <Wand2 size={15} />
                  {renaming ? 'Renommage...' : `Renommer en « ${analysis.suggestedName} »`}
                </Button>
              )}
              <Button variant="secondary" onClick={onClose}>
                Fermer
              </Button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}

export function AiOrganizeModal({
  rootId,
  folderPath,
  onApplied,
  onClose,
}: {
  rootId: string;
  folderPath: string;
  onApplied: () => void;
  onClose: () => void;
}) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<AiOrganizationResult | null>(null);
  const [appliedPaths, setAppliedPaths] = useState<Record<string, boolean>>({});
  const [applyingPath, setApplyingPath] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    apiRequest<AiOrganizationResult>('/api/local/ai/organize', {
      method: 'POST',
      body: { rootId, path: folderPath },
    })
      .then((res) => {
        if (!cancelled) setResult(res);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Classement IA impossible.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [rootId, folderPath]);

  const applyOne = async (item: AiOrganizationSuggestion) => {
    setApplyingPath(item.sourcePath);
    setError(null);
    try {
      await apiRequest('/api/local/ai/organize/apply', {
        method: 'POST',
        body: {
          rootId,
          sourcePath: item.sourcePath,
          targetFolder: item.targetFolder,
          suggestedName: item.suggestedName,
        },
      });
      setAppliedPaths((prev) => ({ ...prev, [item.sourcePath]: true }));
      onApplied();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Impossible d\'appliquer cette suggestion.');
    } finally {
      setApplyingPath(null);
    }
  };

  const applyAll = async () => {
    if (!result) return;
    for (const item of result.suggestions) {
      if (appliedPaths[item.sourcePath]) continue;
      await applyOne(item);
    }
  };

  const pendingCount = result?.suggestions.filter((s) => !appliedPaths[s.sourcePath]).length ?? 0;

  return (
    <Modal title="Classement & renommage IA" maxWidth="xl" onClose={onClose}>
      <div className="space-y-4">
        {loading && (
          <div className="flex items-center gap-3 py-6 text-sm text-slate-500">
            <Loader2 size={18} className="animate-spin text-teal-600" />
            Analyse de l'arborescence et préparation des suggestions...
          </div>
        )}
        <ErrorBanner message={error} />
        {result && (
          <>
            <p className="text-sm text-slate-600 dark:text-slate-300">{result.summary}</p>
            {result.suggestions.length === 0 ? (
              <p className="rounded-xl bg-slate-50 p-4 text-sm text-slate-500 dark:bg-slate-800/60">
                Les fichiers de ce dossier sont déjà bien nommés et organisés.
              </p>
            ) : (
              <ul className="divide-y divide-slate-100 rounded-xl border border-slate-200 dark:divide-slate-800 dark:border-slate-800">
                {result.suggestions.map((item) => {
                  const done = Boolean(appliedPaths[item.sourcePath]);
                  const busy = applyingPath === item.sourcePath;
                  return (
                    <li key={item.sourcePath} className="flex flex-col gap-2 p-3 sm:flex-row sm:items-center sm:justify-between">
                      <div className="min-w-0 space-y-1">
                        <p className="truncate text-xs text-slate-400 line-through">{item.currentName}</p>
                        <p className="truncate text-sm font-medium text-slate-900 dark:text-slate-100">
                          {item.suggestedName}
                        </p>
                        <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
                          <span className="inline-flex items-center gap-1 rounded-md bg-teal-50 px-2 py-0.5 text-teal-700 dark:bg-teal-500/10 dark:text-teal-300">
                            <FolderInput size={12} />
                            {item.targetFolder || 'Racine'}
                          </span>
                          <span>{item.reason}</span>
                        </div>
                      </div>
                      <div className="shrink-0">
                        {done ? (
                          <Badge tone="success">
                            <Check size={12} className="mr-1" /> Appliqué
                          </Badge>
                        ) : (
                          <Button
                            variant="secondary"
                            className="px-3 py-1.5 text-xs"
                            disabled={Boolean(applyingPath)}
                            onClick={() => applyOne(item)}
                          >
                            {busy ? 'Application...' : 'Appliquer'}
                          </Button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}

            <div className="flex flex-wrap justify-end gap-2 pt-2">
              {pendingCount > 1 && (
                <Button onClick={applyAll} disabled={Boolean(applyingPath)}>
                  <Wand2 size={15} /> Tout appliquer ({pendingCount})
                </Button>
              )}
              <Button variant="secondary" onClick={onClose}>
                Fermer
              </Button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}

export function AiDiagnosticModal({
  token,
  context,
  onClose,
}: {
  token?: string;
  context?: Record<string, unknown>;
  onClose: () => void;
}) {
  const [issue, setIssue] = useState(DIAGNOSTIC_PRESETS[0]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<AiDiagnosticResult | null>(null);

  const runDiagnostic = async (problemText = issue) => {
    setLoading(true);
    setError(null);
    const endpoint = token ? '/api/device/ai/diagnose' : '/api/local/ai/diagnose';
    try {
      const res = await apiRequest<AiDiagnosticResult>(endpoint, {
        method: 'POST',
        token,
        body: { issue: problemText, context },
      });
      setResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Diagnostic impossible.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <Modal title="Assistant de diagnostic Wi-Fi & USB OTG" maxWidth="xl" onClose={onClose}>
      <div className="space-y-4">
        <div className="flex flex-wrap gap-2">
          {DIAGNOSTIC_PRESETS.map((preset) => (
            <button
              key={preset}
              type="button"
              onClick={() => {
                setIssue(preset);
                void runDiagnostic(preset);
              }}
              className={`rounded-xl border px-3 py-1.5 text-left text-xs transition ${
                issue === preset
                  ? 'border-teal-500 bg-teal-50 text-teal-800 dark:bg-teal-500/10 dark:text-teal-200'
                  : 'border-slate-200 text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800'
              }`}
            >
              {preset}
            </button>
          ))}
        </div>

        <div className="space-y-2">
          <label className="block text-xs font-medium text-slate-500">Décrivez votre problème</label>
          <textarea
            rows={3}
            value={issue}
            onChange={(e) => setIssue(e.target.value)}
            placeholder="Ex : mon téléphone affiche connexion perdue, ou mon disque dur OTG apparaît vide..."
            className="w-full rounded-xl border border-slate-200 bg-transparent px-3 py-2 text-sm outline-none focus:border-teal-500 dark:border-slate-700"
          />
          <div className="flex justify-end">
            <Button onClick={() => runDiagnostic()} disabled={loading || issue.trim().length < 4}>
              {loading ? <Loader2 size={15} className="animate-spin" /> : <Stethoscope size={15} />}
              {loading ? 'Analyse en cours...' : 'Lancer le diagnostic'}
            </Button>
          </div>
        </div>

        <ErrorBanner message={error} />

        {result && (
          <div className="space-y-3 rounded-xl border border-slate-200 bg-slate-50 p-4 dark:border-slate-800 dark:bg-slate-800/50">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Badge tone="info">{result.category}</Badge>
              <span className="font-mono text-xs text-slate-500">
                IP: {result.snapshot.primaryIp ?? 'inconnue'} · Port {result.snapshot.port} · {result.snapshot.pairedDevicesCount} appareil(s)
              </span>
            </div>
            <p className="text-sm leading-relaxed text-slate-800 dark:text-slate-100">{result.diagnosis}</p>
            {result.steps.length > 0 && (
              <ol className="list-decimal space-y-1.5 pl-5 text-sm text-slate-700 dark:text-slate-300">
                {result.steps.map((step, index) => (
                  <li key={index}>{step}</li>
                ))}
              </ol>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
