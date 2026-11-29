import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { ApiError } from '@/services/api';
import {
  patchGlobalTransfer,
  removeGlobalTransfer,
  upsertGlobalTransfer,
} from '@/services/transferTracker';
import { createControl, uploadFile, type UploadControl } from '@/services/uploader';
import { createLocalId } from '@/utils/id';

const MAX_PARALLEL = 2;

export type UploadPolicy = 'ask' | 'rename' | 'overwrite';
export type QueueStatus =
  | 'waiting'
  | 'preparing'
  | 'uploading'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'duplicate';

export interface QueueItem {
  key: string;
  file: File;
  status: QueueStatus;
  sent: number;
  speed: number;
  error: string | null;
  policy: UploadPolicy;
  resultName: string | null;
  control: UploadControl;
}

interface QueueConfig {
  basePath: string;
  token?: string | null;
  meta: { rootId?: string; folder?: string };
  onCompleted?: () => void;
}

interface QueueStore {
  items: QueueItem[];
  pending: QueueItem[];
  activeCount: number;
  config: QueueConfig;
  listeners: Set<() => void>;
}

const stores = new Map<string, QueueStore>();
const EMPTY_ITEMS: QueueItem[] = [];

function getOrCreateStore(config: QueueConfig): QueueStore {
  let store = stores.get(config.basePath);
  if (!store) {
    store = {
      items: [],
      pending: [],
      activeCount: 0,
      config,
      listeners: new Set(),
    };
    stores.set(config.basePath, store);
  }
  return store;
}

function emitStore(store: QueueStore) {
  for (const listener of store.listeners) {
    listener();
  }
}

function syncItemToGlobal(item: QueueItem) {
  if (
    item.status === 'waiting' ||
    item.status === 'preparing' ||
    item.status === 'uploading' ||
    item.status === 'paused'
  ) {
    upsertGlobalTransfer({
      id: item.key,
      direction: 'upload',
      fileName: item.resultName ?? item.file.name,
      transferred: item.sent,
      total: item.file.size,
      speed: item.speed,
      status: item.status === 'uploading' ? 'active' : item.status,
    });
  } else {
    removeGlobalTransfer(item.key);
  }
}

function patchStoreItem(store: QueueStore, key: string, changes: Partial<QueueItem>) {
  store.items = store.items.map((item) => {
    if (item.key !== key) return item;
    const updated = { ...item, ...changes };
    syncItemToGlobal(updated);
    return updated;
  });
  emitStore(store);
}

async function runStoreItem(store: QueueStore, item: QueueItem) {
  const { basePath, token, meta } = store.config;
  const relativePath = (item.file as File & { webkitRelativePath?: string }).webkitRelativePath ?? '';
  const relativeFolder = relativePath.includes('/') ? relativePath.split('/').slice(0, -1).join('/') : '';
  const destinationFolder = [meta.folder, relativeFolder].filter(Boolean).join('/');
  patchStoreItem(store, item.key, { status: 'preparing', error: null, sent: 0, speed: 0 });
  try {
    const result = await uploadFile(item.file, {
      basePath,
      token,
      meta: { ...meta, folder: destinationFolder, policy: item.policy },
      control: item.control,
      onPreparing: () => patchStoreItem(store, item.key, { status: 'preparing' }),
      onProgress: ({ sent, speedBytesPerSec }) => {
        patchStoreItem(store, item.key, { status: 'uploading', sent, speed: speedBytesPerSec });
        patchGlobalTransfer(item.key, {
          status: 'active',
          transferred: sent,
          total: item.file.size,
          speed: speedBytesPerSec,
        });
      },
      onResumed: () => patchStoreItem(store, item.key, { status: 'paused', speed: 0 }),
    });
    if (result === 'cancelled') {
      patchStoreItem(store, item.key, { status: 'cancelled' });
    } else {
      patchStoreItem(store, item.key, {
        status: 'completed',
        sent: item.file.size,
        speed: 0,
        resultName: result.fileName,
      });
      store.config.onCompleted?.();
    }
  } catch (error) {
    if (item.control.cancelled) {
      patchStoreItem(store, item.key, { status: 'cancelled' });
    } else if (error instanceof ApiError && error.code === 'DUPLICATE') {
      patchStoreItem(store, item.key, {
        status: 'duplicate',
        error: 'Un fichier portant ce nom existe déjà à cet emplacement.',
      });
    } else {
      patchStoreItem(store, item.key, {
        status: 'failed',
        error: error instanceof Error ? error.message : 'Échec du transfert.',
      });
    }
  }
}

function drainStore(store: QueueStore) {
  while (store.activeCount < MAX_PARALLEL && store.pending.length > 0) {
    const next = store.pending.shift();
    if (!next || next.control.cancelled) continue;
    store.activeCount += 1;
    void runStoreItem(store, next).finally(() => {
      store.activeCount -= 1;
      drainStore(store);
    });
  }
}

export function useUploadQueue(config: QueueConfig) {
  const store = getOrCreateStore(config);

  useEffect(() => {
    store.config = config;
  }, [store, config]);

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
    (files: File[], policy: UploadPolicy = 'ask') => {
      const created = files.map<QueueItem>((file) => ({
        key: `${file.name}-${file.size}-${createLocalId()}`,
        file,
        status: 'waiting',
        sent: 0,
        speed: 0,
        error: null,
        policy,
        resultName: null,
        control: createControl(),
      }));
      created.forEach(syncItemToGlobal);
      store.pending.push(...created);
      store.items = [...store.items, ...created];
      emitStore(store);
      drainStore(store);
    },
    [store],
  );

  const pause = useCallback(
    (key: string) => {
      const item = store.items.find((entry) => entry.key === key);
      if (!item) return;
      item.control.paused = true;
      patchStoreItem(store, key, { status: 'paused', speed: 0 });
    },
    [store],
  );

  const resume = useCallback(
    (key: string) => {
      const item = store.items.find((entry) => entry.key === key);
      if (!item) return;
      item.control.paused = false;
      patchStoreItem(store, key, { status: 'uploading' });
    },
    [store],
  );

  const cancel = useCallback(
    (key: string) => {
      const item = store.items.find((entry) => entry.key === key);
      if (!item) return;
      item.control.cancelled = true;
      item.control.abort.abort();
      if (item.status === 'waiting' || item.status === 'duplicate') {
        patchStoreItem(store, key, { status: 'cancelled' });
      }
    },
    [store],
  );

  const resolveDuplicate = useCallback(
    (key: string, policy: Exclude<UploadPolicy, 'ask'>) => {
      const item = store.items.find((entry) => entry.key === key);
      if (!item) return;
      const retryItem: QueueItem = {
        ...item,
        policy,
        status: 'waiting',
        error: null,
        control: createControl(),
      };
      syncItemToGlobal(retryItem);
      store.items = store.items.map((entry) => (entry.key === key ? retryItem : entry));
      emitStore(store);
      store.pending.push(retryItem);
      drainStore(store);
    },
    [store],
  );

  // Réessayer après un échec (coupure Wi-Fi...) : le PC reprend le transfert à l'octet déjà reçu.
  const retry = useCallback(
    (key: string) => {
      const item = store.items.find((entry) => entry.key === key);
      if (!item) return;
      const again: QueueItem = {
        ...item,
        status: 'waiting',
        error: null,
        speed: 0,
        control: createControl(),
      };
      syncItemToGlobal(again);
      store.items = store.items.map((entry) => (entry.key === key ? again : entry));
      emitStore(store);
      store.pending.push(again);
      drainStore(store);
    },
    [store],
  );

  const clearFinished = useCallback(() => {
    store.items = store.items.filter(
      (item) => !['completed', 'failed', 'cancelled'].includes(item.status),
    );
    emitStore(store);
  }, [store]);

  return { items, enqueue, pause, resume, cancel, retry, resolveDuplicate, clearFinished };
}
