'use client';

import { useCallback, useEffect, useState } from 'react';
import { API_URL, fetchEndpoints, type ShopEndpoint } from './api';

export type BackendState =
  | { status: 'connecting' | 'waking' }
  | { status: 'ready'; endpoints: ShopEndpoint[] }
  | { status: 'error'; message: string };

const WAKING_AFTER_MS = 4_000;
const RETRY_EVERY_MS = 3_000;
const GIVE_UP_AFTER_MS = 100_000;

/** Connects to the backend and keeps trying while a sleeping free host wakes up. */
export function useBackend() {
  const [state, setState] = useState<BackendState>({ status: 'connecting' });
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((current) => current + 1), []);

  useEffect(() => {
    if (!API_URL) {
      setState({ status: 'error', message: 'This website has no backend address configured.' });
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;

    setState({ status: 'connecting' });
    const wakingTimer = setTimeout(() => setState({ status: 'waking' }), WAKING_AFTER_MS);
    const giveUpTimer = setTimeout(() => {
      controller.abort();
      clearTimeout(retryTimer);
      setState({ status: 'error', message: 'The backend did not respond.' });
    }, GIVE_UP_AFTER_MS);
    const stopTimers = () => {
      clearTimeout(wakingTimer);
      clearTimeout(giveUpTimer);
      clearTimeout(retryTimer);
    };

    const connect = async () => {
      try {
        const endpoints = await fetchEndpoints(signal);
        stopTimers();
        setState({ status: 'ready', endpoints });
      } catch {
        if (!signal.aborted) retryTimer = setTimeout(connect, RETRY_EVERY_MS);
      }
    };
    void connect();

    return () => {
      controller.abort();
      stopTimers();
    };
  }, [attempt]);

  return { state, retry };
}
