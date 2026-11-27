import { useSyncExternalStore } from 'react';

export type TransferDirectionKind = 'upload' | 'download';
export type GlobalTransferStatus = 'waiting' | 'preparing' | 'active' | 'paused';

export interface GlobalTransferItem {
  id: string;
  direction: TransferDirectionKind;
  fileName: string;
  transferred: number;
  total: number;
  speed: number;
  status: GlobalTransferStatus;
  startedAt: number;
}

const activeTransfers = new Map<string, GlobalTransferItem>();
const listeners = new Set<() => void>();
let snapshot: GlobalTransferItem[] = [];

function emit() {
  snapshot = Array.from(activeTransfers.values()).sort((a, b) => a.startedAt - b.startedAt);
  for (const listener of listeners) {
    listener();
  }
}

export function upsertGlobalTransfer(item: Omit<GlobalTransferItem, 'startedAt'> & { startedAt?: number }) {
  const existing = activeTransfers.get(item.id);
  activeTransfers.set(item.id, {
    ...item,
    startedAt: existing?.startedAt ?? item.startedAt ?? Date.now(),
  });
  emit();
}

export function patchGlobalTransfer(
  id: string,
  changes: Partial<Omit<GlobalTransferItem, 'id' | 'startedAt'>>,
) {
  const existing = activeTransfers.get(id);
  if (!existing) return;
  activeTransfers.set(id, { ...existing, ...changes });
  emit();
}

export function removeGlobalTransfer(id: string) {
  if (!activeTransfers.delete(id)) return;
  emit();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot() {
  return snapshot;
}

export function useGlobalTransfers(): GlobalTransferItem[] {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
