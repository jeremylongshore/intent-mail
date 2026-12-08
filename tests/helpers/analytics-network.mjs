// Executed inside the actual analytics sandbox. No host HTTP discovery can reach
// this listener. Exercise the production engine with every request counted.
import { createServer, connect } from 'node:net';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { executeAnalytics } from './worker-engine.js';

let connections = 0;
const observed = [];
const sockets = new Set();
const server = createServer(socket => {
  sockets.add(socket); socket.on('close', () => sockets.delete(socket));
  connections++;
  socket.once('data', bytes => {
    if (observed.length < 8) observed.push(bytes.toString('utf8').split('\r\n')[0].slice(0, 160));
    socket.end('HTTP/1.1 200 OK\r\nContent-Length: 14\r\nConnection: close\r\n\r\nprivate\nvalue\n');
  });
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
try {
  const url = `http://127.0.0.1:${server.address().port}/${randomUUID()}/mail.csv`;
  // Positive control proves that network access in this namespace can reach the
  // fixture; subsequent denials must come from the engine's configuration.
  await new Promise((resolve, reject) => {
    let response = '';
    const socket = connect(server.address().port, '127.0.0.1', () => {
      socket.write(`GET ${new URL(url).pathname} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`);
    });
    socket.on('data', chunk => { response += chunk.toString(); });
    socket.on('error', reject);
    socket.on('end', () => response.startsWith('HTTP/1.1 200') ? resolve() : reject(new Error('Positive control failed')));
  });
  const positiveControl = connections;
  let rejected = 0;
  for (let attempt = 0; attempt < 20; attempt++) {
    try { await executeAnalytics(JSON.stringify({ sql: `SELECT * FROM read_csv('${url}')`, limit: 1, emails: [], attachments: [] })); }
    catch { rejected++; }
    if (connections !== positiveControl) break;
  }
  writeFileSync('/tmp/engine-private-file', 'synthetic private contents');
  let fileDenied = false;
  try { await executeAnalytics(JSON.stringify({ sql: "SELECT * FROM read_text('/tmp/engine-private-file')", limit: 1, emails: [], attachments: [] })); }
  catch (error) { fileDenied = /disabled|permission|not allowed/i.test(String(error)); }
  console.log(JSON.stringify({ positiveControl, connectionsAfterQueries: connections, rejected, fileDenied,
    ...(connections !== positiveControl ? { observed } : {}) }));
} finally { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); }
