import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';

import { browserDependencies, createRegisterClient } from '../net/index.js';
import { INITIAL_VIEW, type RegisterController, type RegisterView } from './view.js';

/** Rendered on a server, the register shows the view before anything happened. */
const getServerView = (): RegisterView => INITIAL_VIEW;

/**
 * The register's view and actions. Each mounted screen owns one client. Making it opens nothing;
 * the effect starts it, which tries the socket once to resume a session, and stops it on unmount,
 * which closes its socket and cancels its timers. StrictMode's mount, unmount and mount therefore
 * leave one socket and no stray timer.
 */
export function useRegister(): RegisterController {
  const [client] = useState(() => createRegisterClient(browserDependencies()));
  const view = useSyncExternalStore(client.subscribe, client.getView, getServerView);
  useEffect(() => {
    client.start();
    return client.stop;
  }, [client]);
  return useMemo(() => ({ view, actions: client.actions }), [view, client]);
}
