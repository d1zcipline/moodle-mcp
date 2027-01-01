import { lstat, mkdir, open, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { Transform } from 'node:stream';
import { harden } from './vault.mjs';
import { pipeline } from 'node:stream/promises';

export async function privateDir(dir) {
  const created = await mkdir(dir, { recursive: true, mode: 0o700 });
  if (created && process.platform === 'win32') await harden(dir, true);
  if (!(await lstat(dir)).isDirectory()) throw new Error('Expected a local directory');
}

export async function atomicWrite(dest, writer) {
  await privateDir(path.dirname(dest));
  const tmp = path.join(path.dirname(dest), '.' + randomUUID() + '.part');
  const handle = await open(tmp, 'wx', 0o600);
  try {
    try {
      if (process.platform === 'win32') await harden(tmp);
      if (typeof writer === 'function') await writer(handle);
      else await handle.writeFile(writer);
    } finally {
      await handle.close();
    }
    await rename(tmp, dest);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

export async function saveStream(res, dest, expectedSize) {
  const limit = Number(process.env.MOODLE_MAX_FILE_BYTES ?? 2 ** 31);
  const length = Number(res.headers['content-length']);
  let bytes = 0;
  try {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid MOODLE_MAX_FILE_BYTES');
    if (length > limit || expectedSize > limit) throw new Error('File exceeds download limit');
    if (/^(text\/html|application\/(?:json|xhtml\+xml))/i.test(res.headers['content-type'] || '') &&
        !/^attachment\b/i.test(res.headers['content-disposition'] || '')) {
      throw new Error('Moodle returned a page or API response instead of a file');
    }
    await atomicWrite(dest, async (handle) => {
      const meter = new Transform({
        transform(chunk, encoding, done) {
          bytes += chunk.length;
          if (bytes > limit) return done(new Error('File exceeds download limit'));
          done(null, chunk);
        },
      });
      await pipeline(res.body, meter, handle.createWriteStream());
      if ((Number.isFinite(length) && length !== bytes) ||
          (expectedSize != null && Number(expectedSize) !== bytes)) {
        throw new Error('Download size mismatch');
      }
    });
    return { path: dest, bytes };
  } finally {
    res.body.destroy();
  }
}
