/**
 * The browser entry of the new workbench (foundation §5.2): makes the tab's one api runtime (token, Host
 * client, query cache, change hub) outside React, then mounts `App` into `#root`.
 */
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createBrowserRuntime } from './api/runtime.js';
import { App } from './App.js';
import './styles/kit.css';
import './styles/shared.css';

const runtime = createBrowserRuntime(document);
const root = document.getElementById('root');
if (root === null) throw new Error('the workbench page has no #root element');
createRoot(root).render(<StrictMode><App runtime={runtime} /></StrictMode>);
