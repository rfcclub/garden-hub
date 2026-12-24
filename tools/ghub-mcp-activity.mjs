import { request } from 'node:http';

export function createActivityReporter(socketPath) {
  if (!socketPath || socketPath.toLowerCase().endsWith('.json')) return undefined;
  return (observation) => new Promise((resolve, reject) => {
    const body = JSON.stringify(observation);
    const req = request({
      socketPath, path: '/activity', method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    }, (res) => {
      res.destroy();
      if (res.statusCode === 200) resolve();
      else reject(new Error('activity rejected'));
    });
    req.setTimeout(1000, () => req.destroy(new Error('activity timeout')));
    req.on('error', reject);
    req.end(body);
  });
}
