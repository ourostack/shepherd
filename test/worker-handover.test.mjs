import './setup.mjs';
import { createFakeWorkerHost } from './fake-worker-handover.mjs';
import { workerHandoverContract } from './worker-handover-contract.mjs';

workerHandoverContract('proposed fake-app handover host', createFakeWorkerHost);
