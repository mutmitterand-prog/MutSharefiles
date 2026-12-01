import { useCallback, useEffect, useSyncExternalStore } from 'react';
import {
  createDownloadControl,
  downloadToDevice,
  type DownloadControl,
} from '@/services/download';
import {
  removeGlobalTransfer,
  upsertGlobalTransfer,
} from '@/services/transferTracker';
import { createLocalId } from '@/utils/id';

export type DownloadQueueStatus =
  | 'waiting'
  | 'downloading'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'native';

export type DownloadQueueSource =
  | { source: 'outbox'; id: string }
  | { source: 'folder'; root: string; path: string };

export interface EnqueueDownloadRequest {
  dedupKey: string;
  source: DownloadQueueSource;
  fileName: string;
  total: number;
  subFolder?: string;
}

export interface DownloadQueueItem {
  key: string;
  dedupKey: string;
  source: DownloadQueueSource;
  fileName: string;
  total: number;
  received: number;
  speed: number;
  subFolder: string;
  status: DownloadQueueStatus;
  error: string | null;
  contentUri?: string;
  mimeType?: string;
  control: DownloadControl;
}

interface DownloadStore {
  token: string;
  items: DownloadQueueItem[];
  pending: DownloadQueueItem[];
  active: boolean;
  listeners: Set<() => void>;
}

const stores = new Map<string, DownloadStore>();
const EMPTY_ITEMS: DownloadQueueItem[] = [];

function getOrCreateStore(token: string): DownloadStore {
  let store = stores.get(token);
  if (!store) {
    store = {
      token,
      items: [],
      pending: [],
      active: false,
      listeners: new Set(),
    };
    stores.set(token, store);
  }
  return store;
}

function emitStore(store: DownloadStore) {
  for (const listener of store.listeners) {
    listener();
  }
}

function syncGlobal(item: DownloadQueueItem) {
  // Les éléments en file d'attente sont affichés dans l'indicateur global ; dès que
  // downloadToDevice démarre réellement, c'est lui qui pilote la ligne active dans transferTracker.
  if (item.status === 'waiting') {
    upsertGlobalTransfer({
      id: `dlqueue-${item.key}`,
      direction: 'download',
      fileName: item.fileName,
      transferred: 0,
      total: item.total,
      speed: 0,
      status: 'waiting',
    });
  } else {
    removeGlobalTransfer(`dlqueue-${item.key}`);
  }
}

function patchItem(store: DownloadStore, key: string, changes: Partial<DownloadQueueItem>) {
  store.items = store.items.map((item) => {
    if (item.key !== key) return item;
    const updated = { ...item, ...changes };
    syncGlobal(updated);
    return updated;
  });
  emitStore(store);
}

function toSourceRecord(source: DownloadQueueSource): Record<string, string> {
  if (source.source === 'outbox') {
    return { source: 'outbox', id: source.id };
  }
  return { source: 'folder', root: source.root, path: source.path };
}

async function runItem(store: DownloadStore, item: DownloadQueueItem) {
  patchItem(store, item.key, {
    status: item.control.paused ? 'paused' : 'downloading',
    received: 0,
    speed: 0,
    error: null,
  });

  try {
    const result = await downloadToDevice(
      toSourceRecord(item.source),
      store.token,
      (received, total, speed) => {
        patchItem(store, item.key, {
          status: item.control.paused ? 'paused' : 'downloading',
          received,
          total: total > 0 ? total : item.total,
          speed: item.control.paused ? 0 : speed,
        });
      },
      item.control,
      item.subFolder,
    );

    if (result.status === 'cancelled') {
      patchItem(store, item.key, { status: 'cancelled', speed: 0 });
    } else if (result.status === 'native') {
      patchItem(store, item.key, {
        status: 'native',
        speed: 0,
        fileName: result.fileName ?? item.fileName,
        mimeType: result.mimeType,
      });
    } else {
      patchItem(store, item.key, {
        status: 'completed',
        received: item.total,
        speed: 0,
        fileName: result.fileName ?? item.fileName,
        contentUri: result.contentUri,
        mimeType: result.mimeType,
      });
    }
  } catch (error) {
    if (item.control.cancelled) {
      patchItem(store, item.key, { status: 'cancelled', speed: 0 });
    } else {
      patchItem(store, item.key, {
        status: 'failed',
        speed: 0,
        error: error instanceof Error ? error.message : 'Le téléchargement a échoué.',
      });
    }
  }
}

function drainStore(store: DownloadStore) {
  if (store.active) return;
  while (store.pending.length > 0) {
    const next = store.pending.shift();
    if (!next || next.control.cancelled) continue;
    store.active = true;
    void runItem(store, next).finally(() => {
      store.active = false;
      drainStore(store);
    });
    break;
  }
}

export function useDownloadQueue(token: string) {
  const store = getOrCreateStore(token);

  useEffect(() => {
    store.token = token;
  }, [store, token]);

  const subscribe = useCallback(
    (listener: () => void) => {
      store.listeners.add(listener);
      return () => {
        store.listeners.delete(listener);
      };
    },
    [store],
  );

  const getSnapshot = useCallback(() => store.items ?? EMPTY_ITEMS, [store]);
  const items = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const enqueue = useCallback(
    (requests: EnqueueDownloadRequest[]) => {
      const added: DownloadQueueItem[] = [];
      for (const req of requests) {
        const existingActive = store.items.find(
          (entry) =>
            entry.dedupKey === req.dedupKey &&
            (entry.status === 'waiting' || entry.status === 'downloading' || entry.status === 'paused'),
        );
        if (existingActive) continue;

        store.items = store.items.filter((entry) => entry.dedupKey !== req.dedupKey);

        const created: DownloadQueueItem = {
          key: `dl-${createLocalId()}`,
          dedupKey: req.dedupKey,
          source: req.source,
          fileName: req.fileName,
          total: req.total,
          received: 0,
          speed: 0,
          subFolder: req.subFolder ?? '',
          status: 'waiting',
          error: null,
          control: createDownloadControl(),
        };
        syncGlobal(created);
        added.push(created);
      }

      if (added.length === 0) return;
      store.pending.push(...added);
      store.items = [...store.items, ...added];
      emitStore(store);
      drainStore(store);
    },
    [store],
  );

  const pause = useCallback(
    (key: string) => {
      const item = store.items.find((entry) => entry.key === key);
      if (!item || item.status !== 'downloading') return;
      item.control.paused = true;
      patchItem(store, key, { status: 'paused', speed: 0 });
    },
    [store],
  );

  const resume = useCallback(
    (key: string) => {
      const item = store.items.find((entry) => entry.key === key);
      if (!item || item.status !== 'paused') return;
      item.control.paused = false;
      patchItem(store, key, { status: 'downloading' });
    },
    [store],
  );

  const cancel = useCallback(
    (key: string) => {
      const item = store.items.find((entry) => entry.key === key);
      if (!item) return;
      item.control.cancelled = true;
      item.control.abort.abort();
      store.pending = store.pending.filter((entry) => entry.key !== key);
      if (item.status === 'waiting' || item.status === 'paused') {
        patchItem(store, key, { status: 'cancelled', speed: 0 });
      }
    },
    [store],
  );

  const retry = useCallback(
    (key: string) => {
      const item = store.items.find((entry) => entry.key === key);
      if (!item) return;
      const again: DownloadQueueItem = {
        ...item,
        status: 'waiting',
        received: 0,
        speed: 0,
        error: null,
        control: createDownloadControl(),
      };
      syncGlobal(again);
      store.items = store.items.map((entry) => (entry.key === key ? again : entry));
      store.pending.push(again);
      emitStore(store);
      drainStore(store);
    },
    [store],
  );

  const clearFinished = useCallback(() => {
    store.items = store.items.filter(
      (item) => !['completed', 'failed', 'cancelled', 'native'].includes(item.status),
    );
    emitStore(store);
  }, [store]);

  return { items, enqueue, pause, resume, cancel, retry, clearFinished };
}
