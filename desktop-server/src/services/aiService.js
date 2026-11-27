import fs from 'node:fs/promises';
import path from 'node:path';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { ApiError } from '../security/ApiError.js';
import { ensureDirectoryInside, normalizeRelativePath, resolveExistingInside, sanitizeFileName } from '../security/paths.js';
import { findSharedFolder, getSettings } from './settingsService.js';
import { listFolder, resolveFileInFolder } from './fileBrowserService.js';
import { getLocalIPv4Candidates } from './networkService.js';
import { listDevices } from './deviceService.js';
import { listPendingRequests } from './pairingService.js';
import { PORT } from '../config.js';

const MODEL = 'gemini-4-hydrogen';
const MAX_TEXT_BYTES = 128 * 1024;
const MAX_MEDIA_BYTES = 10 * 1024 * 1024;

const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.xml', '.yaml', '.yml',
  '.log', '.ini', '.conf', '.env', '.html', '.htm', '.css', '.js', '.ts', '.tsx',
  '.jsx', '.py', '.java', '.c', '.cpp', '.h', '.cs', '.sql', '.sh', '.bat', '.ps1',
]);

const MEDIA_MIME_BY_EXT = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

function getAiClient() {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new ApiError(
      503,
      'AI_NOT_CONFIGURED',
      'Le service IA nécessite une clé GEMINI_API_KEY côté serveur. Les transferts locaux fonctionnent normalement sans connexion Internet.',
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function mapGeminiError(error) {
  if (error instanceof ApiError) return error;
  const status = Number(error?.status ?? error?.code);
  const message = String(error?.message ?? error ?? 'Erreur inconnue');

  if (status === 403 || message.includes('PERMISSION_DENIED') || message.includes('API_KEY_INVALID') || status === 400) {
    if (message.includes('API_KEY_INVALID') || message.includes('PERMISSION_DENIED')) {
      return new ApiError(502, 'AI_AUTH_ERROR', 'Clé Gemini refusée ou invalide. Vérifiez GEMINI_API_KEY dans les paramètres du serveur.');
    }
  }
  if (status === 429 || message.includes('RESOURCE_EXHAUSTED')) {
    return new ApiError(429, 'AI_RATE_LIMIT', 'Quota Gemini temporairement atteint. Réessayez dans quelques instants.');
  }
  if (status === 404 || message.includes('NOT_FOUND')) {
    return new ApiError(502, 'AI_MODEL_ERROR', 'Modèle Gemini indisponible pour cette requête.');
  }
  return new ApiError(502, 'AI_UPSTREAM_ERROR', `Le service IA a rencontré une erreur : ${message}`);
}

async function generateStructuredJson({ systemInstruction, contents, responseSchema, thinkingLevel = ThinkingLevel.LOW }) {
  const ai = getAiClient();
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await ai.models.generateContent({
        model: MODEL,
        contents,
        config: {
          systemInstruction,
          thinkingConfig: { thinkingLevel },
          responseMimeType: 'application/json',
          responseSchema,
        },
      });
      const text = (response.text ?? '').trim();
      if (!text) throw new Error('Réponse vide du modèle.');
      return JSON.parse(text);
    } catch (error) {
      lastError = error;
      const status = Number(error?.status ?? error?.code);
      const retryable = status === 429 || status === 503 || status === 500 || /fetch failed|timeout|ECONNRESET/i.test(String(error?.message ?? ''));
      if (!retryable || attempt === 2) break;
      await new Promise((resolve) => setTimeout(resolve, 400 * 2 ** attempt));
    }
  }
  throw mapGeminiError(lastError);
}

async function collectCatalog(rootId, maxEntries = 400) {
  const folder = await findSharedFolder(rootId);
  const safeRoot = await resolveExistingInside(folder.path, '');
  const items = [];
  const folders = [];

  const walk = async (absolute, relative) => {
    if (items.length >= maxEntries) return;
    const dirents = await fs.readdir(absolute, { withFileTypes: true }).catch(() => []);
    for (const entry of dirents) {
      if (items.length >= maxEntries) break;
      if (entry.isSymbolicLink()) continue;
      const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
      const childAbsolute = path.join(absolute, entry.name);
      const stats = await fs.lstat(childAbsolute).catch(() => null);
      if (!stats || (!stats.isFile() && !stats.isDirectory())) continue;
      const isFolder = stats.isDirectory();
      const record = {
        name: entry.name,
        path: childRelative,
        type: isFolder ? 'folder' : 'file',
        size: isFolder ? null : stats.size,
        modifiedAt: stats.mtime.toISOString(),
      };
      items.push(record);
      if (isFolder) {
        folders.push(childRelative);
        await walk(childAbsolute, childRelative);
      }
    }
  };

  await walk(safeRoot, '');
  return { rootLabel: folder.label, items, folders };
}

/** 1. Recherche intelligente en langage naturel dans un dossier partagé. */
export async function smartSearchFiles(rootId, query) {
  const cleanQuery = String(query ?? '').trim();
  if (cleanQuery.length < 3) {
    throw new ApiError(400, 'QUERY_TOO_SHORT', 'Décrivez votre recherche en au moins 3 caractères.');
  }

  const catalog = await collectCatalog(rootId, 400);
  if (catalog.items.length === 0) {
    return {
      interpretation: 'Ce dossier partagé est actuellement vide.',
      items: [],
      catalogSize: 0,
    };
  }

  const compactCatalog = catalog.items.map((item) => ({
    path: item.path,
    type: item.type,
    size: item.size,
    modifiedAt: item.modifiedAt.slice(0, 10),
  }));

  const parsed = await generateStructuredJson({
    systemInstruction:
      'Tu es un assistant de recherche de fichiers en français. À partir du catalogue JSON fourni, sélectionne uniquement les chemins exacts présents dans le catalogue qui correspondent le mieux à la requête utilisateur (synonymes, types de fichiers, thèmes, périodes, factures, photos, cours, etc.). Ne invente jamais de chemin absent du catalogue. Retourne au maximum 25 correspondances triées par pertinence décroissante.',
    contents: `Requête utilisateur : "${cleanQuery}"\n\nCatalogue des fichiers du dossier "${catalog.rootLabel}" :\n${JSON.stringify(compactCatalog)}`,
    responseSchema: {
      type: Type.OBJECT,
      properties: {
        interpretation: {
          type: Type.STRING,
          description: 'Courte phrase en français résumant ce que tu as recherché.',
        },
        matches: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              path: { type: Type.STRING, description: 'Chemin exact provenant du catalogue.' },
              reason: { type: Type.STRING, description: 'Raison courte de la pertinence en français.' },
            },
            required: ['path', 'reason'],
          },
        },
      },
      required: ['interpretation', 'matches'],
    },
  });

  const byPath = new Map(catalog.items.map((item) => [item.path, item]));
  const seen = new Set();
  const matchedItems = [];
  for (const match of parsed.matches ?? []) {
    const entry = byPath.get(match.path);
    if (!entry || seen.has(entry.path)) continue;
    seen.add(entry.path);
    matchedItems.push({ ...entry, reason: String(match.reason ?? '').trim() });
  }

  return {
    interpretation: String(parsed.interpretation ?? ''),
    items: matchedItems,
    catalogSize: catalog.items.length,
  };
}

/** 2. Analyse, résumé et OCR rapide d'un fichier (texte, code, PDF ou image). */
export async function analyzeFileWithAi(rootId, relativePath) {
  const file = await resolveFileInFolder(rootId, String(relativePath ?? ''));
  const ext = path.extname(file.name).toLowerCase();
  const mediaMime = MEDIA_MIME_BY_EXT[ext] ?? null;
  const isText = TEXT_EXTENSIONS.has(ext) || ext === '';

  if (!mediaMime && !isText) {
    throw new ApiError(
      415,
      'UNSUPPORTED_FILE_TYPE',
      `L'analyse IA prend en charge les fichiers texte/code, PDF et images (${ext || 'format binaire'}).`,
    );
  }

  if (mediaMime && file.size > MAX_MEDIA_BYTES) {
    throw new ApiError(413, 'FILE_TOO_LARGE_FOR_AI', 'Fichier trop volumineux pour l\'analyse directe (limite : 10 Mo).');
  }

  const parts = [];
  if (mediaMime) {
    const buf = await fs.readFile(file.filePath);
    parts.push({
      inlineData: {
        mimeType: mediaMime,
        data: buf.toString('base64'),
      },
    });
    parts.push({
      text: `Analyse ce fichier nommé "${file.name}". Résume son contenu en français, extrais les points clés et le texte important visible (OCR si image/scan), et propose un nom de fichier propre conservant l'extension "${ext}" ainsi qu'une catégorie de classement.`,
    });
  } else {
    const handle = await fs.open(file.filePath, 'r');
    let textContent = '';
    try {
      const readLen = Math.min(file.size, MAX_TEXT_BYTES);
      const buf = Buffer.alloc(readLen);
      await handle.read(buf, 0, readLen, 0);
      if (buf.includes(0)) {
        throw new ApiError(415, 'BINARY_FILE', 'Ce fichier contient des données binaires non lisibles comme texte.');
      }
      textContent = buf.toString('utf8');
    } finally {
      await handle.close();
    }
    const truncatedNote = file.size > MAX_TEXT_BYTES ? '\n[Note : extrait limité aux 128 premiers Ko]' : '';
    parts.push({
      text: `Analyse ce fichier nommé "${file.name}" (${file.size} octets). Résume-le en français, relève les points essentiels et propose un nom de fichier propre conservant l'extension "${ext}".${truncatedNote}\n\nContenu :\n${textContent}`,
    });
  }

  const parsed = await generateStructuredJson({
    systemInstruction:
      'Tu es un assistant d\'analyse documentaire intégré à une application de transfert de fichiers. Réponds en français de manière claire, factuelle et concise.',
    contents: { parts },
    responseSchema: {
      type: Type.OBJECT,
      properties: {
        summary: { type: Type.STRING, description: 'Résumé clair en 2 à 5 phrases en français.' },
        keyPoints: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: 'Liste de 2 à 6 points clés (dates, montants, sujets, actions).',
        },
        extractedText: {
          type: Type.STRING,
          description: 'Court extrait ou transcription OCR des éléments utiles (vide si non pertinent).',
        },
        suggestedName: {
          type: Type.STRING,
          description: 'Nom de fichier propre et explicite conservant exactement l\'extension d\'origine.',
        },
        suggestedCategory: {
          type: Type.STRING,
          description: 'Nom court de dossier de classement suggéré (ex: Factures, Photos, Documents, Travail).',
        },
      },
      required: ['summary', 'keyPoints', 'extractedText', 'suggestedName', 'suggestedCategory'],
    },
  });

  const cleanSuggested = sanitizeFileName(parsed.suggestedName || file.name);
  const ensuredExtName = ext && !cleanSuggested.toLowerCase().endsWith(ext) ? `${cleanSuggested}${ext}` : cleanSuggested;

  return {
    fileName: file.name,
    size: file.size,
    summary: String(parsed.summary ?? ''),
    keyPoints: Array.isArray(parsed.keyPoints) ? parsed.keyPoints.map(String) : [],
    extractedText: String(parsed.extractedText ?? ''),
    suggestedName: ensuredExtName,
    suggestedCategory: sanitizeFileName(parsed.suggestedCategory || 'Documents'),
  };
}

/** 3. Suggestions de classement et renommage automatique d'un dossier. */
export async function suggestOrganization(rootId, folderPath = '') {
  const [listing, catalog] = await Promise.all([
    listFolder(rootId, folderPath),
    collectCatalog(rootId, 200),
  ]);

  const files = listing.entries.filter((entry) => entry.type === 'file').slice(0, 40);
  if (files.length === 0) {
    return {
      summary: 'Aucun fichier à classer ou renommer directement dans ce dossier.',
      suggestions: [],
    };
  }

  const existingFolders = catalog.folders.slice(0, 60);
  const fileList = files.map((file) => ({
    name: file.name,
    path: file.path,
    size: file.size,
    modifiedAt: file.modifiedAt.slice(0, 10),
  }));

  const parsed = await generateStructuredJson({
    systemInstruction:
      'Tu aides à organiser des fichiers reçus entre PC et téléphone. Pour chaque fichier dont le nom est générique (IMG_, Screenshot_, scan, WhatsApp, etc.) ou mal rangé, propose un renommage propre (en gardant l\'extension exacte) et/ou un sous-dossier cible pertinent (ex: Photos, Factures, Documents, Vidéos, Musique, Archives) en réutilisant si possible les sous-dossiers existants. Ne propose que des améliorations vraiment utiles.',
    contents: JSON.stringify({
      currentFolder: folderPath || '(racine)',
      existingSubfolders: existingFolders,
      files: fileList,
    }),
    responseSchema: {
      type: Type.OBJECT,
      properties: {
        summary: { type: Type.STRING, description: 'Résumé court des améliorations proposées.' },
        suggestions: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              sourcePath: { type: Type.STRING, description: 'Chemin exact du fichier source.' },
              suggestedName: { type: Type.STRING, description: 'Nouveau nom propre avec extension, ou nom actuel si déjà bon.' },
              targetFolder: { type: Type.STRING, description: 'Chemin du dossier cible relatif à la racine partagée (chaîne vide pour laisser à la racine).' },
              reason: { type: Type.STRING, description: 'Explication brève en français.' },
            },
            required: ['sourcePath', 'suggestedName', 'targetFolder', 'reason'],
          },
        },
      },
      required: ['summary', 'suggestions'],
    },
  });

  const validFiles = new Map(files.map((f) => [f.path, f]));
  const cleaned = [];
  for (const item of parsed.suggestions ?? []) {
    const src = validFiles.get(item.sourcePath);
    if (!src) continue;
    const ext = path.extname(src.name);
    let nextName = sanitizeFileName(item.suggestedName || src.name);
    if (ext && !nextName.toLowerCase().endsWith(ext.toLowerCase())) {
      nextName = `${nextName}${ext}`;
    }
    const rawDest = String(item.targetFolder ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const destSegments = rawDest
      .split('/')
      .map((seg) => seg.trim())
      .filter((seg) => seg && seg !== '.' && seg !== '..')
      .map((seg) => sanitizeFileName(seg));
    const safeDest = destSegments.join('/');
    const currentParent = src.path.includes('/') ? src.path.slice(0, src.path.lastIndexOf('/')) : '';
    if (nextName === src.name && safeDest === currentParent) continue;

    cleaned.push({
      sourcePath: src.path,
      currentName: src.name,
      currentFolder: currentParent,
      suggestedName: nextName,
      targetFolder: safeDest,
      reason: String(item.reason ?? ''),
    });
  }

  return {
    summary: String(parsed.summary ?? ''),
    suggestions: cleaned,
  };
}

/** 4. Assistant de diagnostic réseau Wi-Fi et USB OTG contextuel. */
export async function diagnoseTransferIssue(issue, extraContext = {}) {
  const cleanIssue = String(issue ?? '').trim();
  if (cleanIssue.length < 4) {
    throw new ApiError(400, 'ISSUE_TOO_SHORT', 'Décrivez le problème rencontré (Wi-Fi, pare-feu, câble ou disque USB OTG).');
  }

  const [settings, devices] = await Promise.all([getSettings(), listDevices()]);
  const ips = getLocalIPv4Candidates().map((item) => ({
    name: item.name,
    address: item.address,
    virtual: item.virtual,
    linkLocal: item.linkLocal,
  }));

  const serverSnapshot = {
    computerName: settings.computerName,
    port: PORT,
    sharedFoldersCount: settings.sharedFolders.length,
    pairedDevicesCount: devices.length,
    pendingPairingRequests: listPendingRequests().length,
    networkInterfaces: ips,
    userContext: typeof extraContext === 'object' && extraContext !== null ? extraContext : {},
  };

  const parsed = await generateStructuredJson({
    systemInstruction:
      'Tu es l\'assistant de diagnostic technique de TRANSFERT (serveur Windows sur ports 8787-8799/libre + application Android APK avec WifiBinder, LanPlugin, accès USB OTG direct FAT16/FAT32/exFAT en lecture-écriture et NTFS en lecture seule, et mode Android SAF). Analyse le problème décrit par l\'utilisateur à la lumière de l\'état réel du serveur et donne un diagnostic précis et des étapes concrètes en français. Ne demande jamais de saisir une clé API.',
    contents: `Problème signalé : "${cleanIssue}"\n\nÉtat actuel du serveur TRANSFERT :\n${JSON.stringify(serverSnapshot, null, 2)}`,
    responseSchema: {
      type: Type.OBJECT,
      properties: {
        diagnosis: { type: Type.STRING, description: 'Diagnostic probable clair en 2 à 4 phrases.' },
        category: {
          type: Type.STRING,
          description: 'Catégorie principale : wifi_reseau, pare_feu, jumelage, usb_otg, stockage ou transfert.',
        },
        steps: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: 'Liste ordonnée d\'actions concrètes à vérifier sur le PC, la box Wi-Fi ou le téléphone.',
        },
      },
      required: ['diagnosis', 'category', 'steps'],
    },
  });

  return {
    diagnosis: String(parsed.diagnosis ?? ''),
    category: String(parsed.category ?? 'transfert'),
    steps: Array.isArray(parsed.steps) ? parsed.steps.map(String) : [],
    snapshot: {
      port: PORT,
      primaryIp: ips[0]?.address ?? null,
      pairedDevicesCount: devices.length,
    },
  };
}

/** Applique une suggestion de classement / renommage sans jamais écraser un fichier existant. */
export async function applyOrganizationSuggestion(rootId, sourcePath, targetFolder = '', suggestedName = '') {
  const folder = await findSharedFolder(rootId);
  const file = await resolveFileInFolder(rootId, String(sourcePath ?? ''));
  const ext = path.extname(file.name);

  let nextName = sanitizeFileName(suggestedName || file.name);
  if (ext && !nextName.toLowerCase().endsWith(ext.toLowerCase())) {
    nextName = `${nextName}${ext}`;
  }

  const rawDest = normalizeRelativePath(targetFolder);
  const destSegments = rawDest
    .split('/')
    .map((seg) => seg.trim())
    .filter(Boolean);
  if (destSegments.some((seg) => seg === '.' || seg === '..')) {
    throw new ApiError(400, 'INVALID_PATH', 'Dossier cible invalide.');
  }
  const safeDest = destSegments.map((seg) => sanitizeFileName(seg)).join('/');
  const destDir = await ensureDirectoryInside(folder.path, safeDest);
  const destination = path.join(destDir, nextName);

  if (destination === file.filePath) {
    return {
      ok: true,
      unchanged: true,
      name: file.name,
      targetFolder: safeDest,
      path: safeDest ? `${safeDest}/${file.name}` : file.name,
    };
  }

  if (await fs.stat(destination).then(() => true).catch(() => false)) {
    throw new ApiError(409, 'DESTINATION_EXISTS', 'Un fichier portant ce nom existe déjà dans le dossier cible.');
  }

  await fs.rename(file.filePath, destination);
  return {
    ok: true,
    unchanged: false,
    name: nextName,
    targetFolder: safeDest,
    path: safeDest ? `${safeDest}/${nextName}` : nextName,
  };
}

