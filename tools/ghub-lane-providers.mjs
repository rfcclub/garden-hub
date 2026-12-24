// Which provider ran each work order, and how many slots the work lane has, read from its log.
// Only the order id, provider, model and slot total leave this module; other log content never does.
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

const FIRST_READ = 64 * 1024 * 1024;
const CHUNK = 1024 * 1024;
const MAX_ORDERS = 500;
const MARK = '"msg":"work order session"';
const LAYOUT = '"msg":"order lane providers"';
const MAX_SLOTS = 32;
const SLOT = /^[^\s,=]+=([0-9]{1,2})$/;
const ORDER = /^ord_[A-Za-z0-9]{1,64}$/;
const PROVIDER = /^[A-Za-z0-9._-]{1,40}$/;
const MODEL = /^[A-Za-z0-9._:/-]{1,80}$/;

export function createLaneProviderSource(path) {
  const seen = new Map();
  let offset = null, inode = null, rest = '', decoder = new StringDecoder('utf8');
  let slots = null;

  const takeLayout = line => {
    let row;
    try { row = JSON.parse(line); } catch { return; }
    if (row?.msg !== 'order lane providers' || typeof row.slots !== 'string') return;
    const counts = row.slots.split(',').map(entry => Number(SLOT.exec(entry)?.[1]));
    const total = counts.reduce((sum, count) => sum + count, 0);
    if (total >= 1 && total <= MAX_SLOTS) slots = total;
  };

  const take = line => {
    if (line.includes(LAYOUT)) takeLayout(line);
    if (!line.includes(MARK)) return;
    let row;
    try { row = JSON.parse(line); } catch { return; }
    if (row?.msg !== 'work order session' || !ORDER.test(row.orderId) || !PROVIDER.test(row.provider)) return;
    seen.delete(row.orderId);
    seen.set(row.orderId, { provider: row.provider, ...(MODEL.test(row.model) ? { model: row.model } : {}) });
    if (seen.size > MAX_ORDERS) seen.delete(seen.keys().next().value);
  };

  const follow = () => {
    const stat = statSync(path);
    // A smaller or replaced file is a rotated log: start over from its tail.
    if (offset === null || stat.size < offset || stat.ino !== inode) {
      offset = Math.max(0, stat.size - FIRST_READ);
      inode = stat.ino;
      rest = '';
      decoder = new StringDecoder('utf8');
    }
    if (stat.size === offset) return;
    const file = openSync(path, 'r');
    try {
      const buffer = Buffer.alloc(CHUNK);
      while (offset < stat.size) {
        const count = readSync(file, buffer, 0, Math.min(CHUNK, stat.size - offset), offset);
        if (!count) break;
        offset += count;
        const lines = (rest + decoder.write(buffer.subarray(0, count))).split('\n');
        rest = lines.pop();
        if (rest.length > CHUNK) rest = '';
        lines.forEach(take);
      }
    } finally {
      closeSync(file);
    }
  };

  const refresh = () => { try { follow(); } catch { /* an unreadable log leaves what was already known */ } };
  const read = orderIds => {
    refresh();
    return Object.fromEntries(orderIds.filter(id => seen.has(id)).map(id => [id, seen.get(id)]));
  };
  read.slots = () => { refresh(); return slots; };
  return read;
}
