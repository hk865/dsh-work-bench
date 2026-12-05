import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { wrapDatabaseSync } from '@dsh-workbench/workbench-graph';
import { EpicDagService } from '@dsh-workbench/roles-epic';

const { dbPath, epicId, oid, control } = workerData;
const sync = new Int32Array(control);
const db = new DatabaseSync(dbPath);
try {
  const epics = new EpicDagService(wrapDatabaseSync(db));
  parentPort.postMessage({ ready: true });
  Atomics.store(sync, 1, 1);
  Atomics.notify(sync, 1);
  while (Atomics.load(sync, 0) === 0) {
    Atomics.wait(sync, 0, 0);
  }
  const authoritativeOid = epics.setBaseCommitOidIfUnset(epicId, oid);
  db.close();
  parentPort.postMessage({ authoritativeOid });
} catch (error) {
  db.close();
  parentPort.postMessage({
    error: error instanceof Error ? { message: error.message, code: (error).code } : String(error),
  });
}
