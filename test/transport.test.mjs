import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { assertSecureSite } from '../lib/auth.mjs';
import { checkedUrl, HttpClient, scrub } from '../lib/http.mjs';
import { MoodleWS } from '../lib/ws.mjs';
import { saveStream } from '../lib/storage.mjs';

const baseUrl = 'https://school.invalid/site';
const url = baseUrl + '/webservice/pluginfile.php/7/document.pdf';

test('only Moodle HTTPS file paths are accepted before calling the transport', async () => {
  const ws = new MoodleWS({ baseUrl, token: 'test', http: { request: assert.fail } });
  for (const bad of ['https://other.invalid/site/pluginfile.php/a', baseUrl + '/login/index.php',
    'https://school.invalid/pluginfile.php/a', 'http://school.invalid/site/pluginfile.php/a']) {
    await assert.rejects(ws.download(bad, 'unused'), /Refusing|Expected/);
  }
  assert.equal(checkedUrl(url, baseUrl, true).href, url);
  assert.throws(() => assertSecureSite('http://localhost'), /Refusing/);
  assert.throws(() => assertSecureSite(baseUrl + '?q=1'), /Expected/);
});

test('reject a foreign redirect before issuing another request and require trusted TLS', async (t) => {
  let count = 0;
  t.mock.method(https, 'request', (opts, callback) => {
    count++;
    assert.equal(opts.rejectUnauthorized, true);
    assert.equal(opts.ca, undefined);
    const req = new EventEmitter();
    req.setTimeout = req.write = () => {};
    req.end = () => {
      const res = Readable.from([]);
      res.statusCode = 307;
      res.headers = { location: 'https://other.invalid/', 'set-cookie': ['test=1'] };
      callback(res);
    };
    return req;
  });
  const client = new HttpClient({ baseUrl });
  await assert.rejects(client.postForm('/login/token.php', { id: 'example' }), /Refusing/);
  assert.equal(count, 1);
});

test('no TLS trust repair or retries on verification failure', async (t) => {
  const request = t.mock.method(https, 'request', () => {
    throw Object.assign(new Error('Untrusted'), { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' });
  });
  await assert.rejects(new HttpClient({ baseUrl }).request('/'), /Cannot verify/);
  assert.equal(request.mock.callCount(), 1);
});

test('failed transfers leave existing files intact and remove temporary files', async (t) => {
  const dir = await mkdtemp(tmpdir() + '/moodle-stream-');
  const dest = dir + '/file';
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(dest, 'original');
  const response = (headers = {}) => ({ headers, body: Readable.from([Buffer.from('abc')]) });
  await assert.rejects(saveStream(response({ 'content-type': 'text/html' }), dest), /page/);
  await assert.rejects(saveStream(response(), dest, 4), /mismatch/);
  process.env.MOODLE_MAX_FILE_BYTES = '2';
  try {
    await assert.rejects(saveStream(response(), dest), /limit/);
  } finally {
    delete process.env.MOODLE_MAX_FILE_BYTES;
  }
  assert.equal(await readFile(dest, 'utf8'), 'original');
  assert.deepEqual(await readdir(dir), ['file']);
  await saveStream(response(), dest, 3);
  assert.equal(await readFile(dest, 'utf8'), 'abc');
});

test('redact structured fields, URL credentials, encoded separators and plain errors', () => {
  const result = scrub({ token: 'marker', x: 'HTTPS://user:marker@school.invalid/?a=1&amp;token=marker',
    nested: ['error wstoken=marker', '/view.php?sesskey=marker'] });
  assert.doesNotMatch(JSON.stringify(result), /marker/);
});
