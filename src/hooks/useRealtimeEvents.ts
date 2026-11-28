import { useEffect, useRef } from 'react';
import { triggerUnauthorized } from '@/services/api';

const SSE_EVENT_NAMES = [
  'connected',
  'pairing:request',
  'pairing:decided',
  'devices:updated',
  'device:revoked',
  'outbox:updated',
  'files:updated',
  'history:updated',
] as const;

export function useRealtimeEvents(
  url: string | null,
  token: string | null | undefined,
  onEvent: (eventName: string, payload: unknown) => void,
) {
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;

  useEffect(() => {
    if (!url) return;

    if (!token) {
      const es = new EventSource(url);
      const handlers = SSE_EVENT_NAMES.map((name) => {
        const handler = (ev: MessageEvent) => {
          let parsed: unknown = null;
          try {
            parsed = ev.data ? JSON.parse(ev.data) : null;
          } catch {
            parsed = ev.data;
          }
          onEventRef.current(name, parsed);
        };
        es.addEventListener(name, handler);
        return [name, handler] as const;
      });
      return () => {
        for (const [name, handler] of handlers) {
          es.removeEventListener(name, handler);
        }
        es.close();
      };
    }

    let cancelled = false;
    let activeAbort: AbortController | null = null;
    let reconnectTimer: number | null = null;
    let attempt = 0;

    const dispatchBlock = (block: string) => {
      let eventName = 'message';
      const dataLines: string[] = [];
      for (const rawLine of block.split(/\r?\n/)) {
        if (!rawLine || rawLine.startsWith(':')) continue;
        if (rawLine.startsWith('event:')) {
          eventName = rawLine.slice(6).trim();
        } else if (rawLine.startsWith('data:')) {
          dataLines.push(rawLine.slice(5).trimStart());
        }
      }
      if (dataLines.length === 0) return;
      const rawData = dataLines.join('\n');
      let parsed: unknown = rawData;
      try {
        parsed = JSON.parse(rawData);
      } catch {
        // Garde le texte brut si ce n'est pas du JSON.
      }
      onEventRef.current(eventName, parsed);
    };

    const connect = async () => {
      if (cancelled) return;
      activeAbort = new AbortController();
      try {
        const res = await fetch(url, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'text/event-stream',
          },
          signal: activeAbort.signal,
        });
        if (res.status === 401) {
          triggerUnauthorized();
          return;
        }
        if (!res.ok || !res.body) {
          throw new Error(`SSE ${res.status}`);
        }
        attempt = 0;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done || cancelled) break;
          buffer += decoder.decode(value, { stream: true });
          const parts = buffer.split(/\r?\n\r?\n/);
          buffer = parts.pop() ?? '';
          for (const block of parts) {
            if (block.trim()) dispatchBlock(block);
          }
        }
      } catch {
        // Reconnexion automatique sur coupure réseau.
      }
      if (!cancelled) {
        attempt += 1;
        const delay = Math.min(1000 * 2 ** Math.min(attempt, 3), 8000);
        reconnectTimer = window.setTimeout(() => {
          void connect();
        }, delay);
      }
    };

    void connect();

    return () => {
      cancelled = true;
      activeAbort?.abort();
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
    };
  }, [url, token]);
}
