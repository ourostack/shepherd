// One read connection, reused for the lifetime of a resident's healthy listing socket.
import { parentPort, workerData } from 'node:worker_threads';

const socket = new WebSocket(workerData);
socket.addEventListener('open', () => parentPort.postMessage({ type: 'open' }));
socket.addEventListener('message', ({ data }) => parentPort.postMessage({ type: 'message', data }));
socket.addEventListener('error', () => parentPort.postMessage({ type: 'error' }));
socket.addEventListener('close', () => parentPort.close());
parentPort.on('message', (text) => {
  if (text === null) socket.close();
  else socket.send(text);
});
