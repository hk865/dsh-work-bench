import { createBrowserRouter, RouterProvider } from 'react-router';
import { WORKBENCH_PATH } from '@dsh-workbench/workbench-contracts/host-http';
import { ApiProvider } from './api/hooks.js';
import type { ApiRuntime } from './api/runtime.js';
import { appRoutes } from './routes.js';

/** The workbench routes under `/workbench` (ruling 3), inside the api layer's provider. */
const router = createBrowserRouter(appRoutes, { basename: WORKBENCH_PATH.slice(0, -1) });

export function App({ runtime }: { runtime: ApiRuntime }) {
  return <ApiProvider runtime={runtime}><RouterProvider router={router} /></ApiProvider>;
}
