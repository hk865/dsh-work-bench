/**
 * The gate every page route sits behind: without a token the whole app is `NotConnected`; otherwise the
 * bootstrap is read first (loading, or its failure with "重试"), and its first success opens the change
 * stream from its `changesHead` (foundation §3.4 rule 3). `hub.start` is idempotent, so StrictMode's second
 * effect run opens nothing.
 */
import { useEffect, type ReactNode } from 'react';
import { useApi, useBootstrap } from '../../api/hooks.js';
import { NotConnected, PageLoading, PageReadError } from './PageStates.js';

function Connected({ children }: { children: ReactNode }) {
  const { hub } = useApi();
  const bootstrap = useBootstrap();
  const ready = bootstrap.data !== undefined;
  const cursor = bootstrap.data?.changesHead ?? null;
  useEffect(() => { if (ready) hub.start(cursor); }, [hub, ready, cursor]);
  if (bootstrap.data !== undefined) return children;
  if (bootstrap.isError) return <PageReadError error={bootstrap.error} onRetry={() => void bootstrap.refetch()} />;
  return <PageLoading />;
}

export function HostGate({ children }: { children: ReactNode }) {
  const { token } = useApi();
  return token.current() === null ? <NotConnected /> : <Connected>{children}</Connected>;
}
