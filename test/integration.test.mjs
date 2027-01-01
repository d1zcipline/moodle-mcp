import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

test('CLI and stdio share a verified profile and export complete, filtered data', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'moodle-integration-'));
  const env = {
    MOODLE_SECRETS_DIR: path.join(dir, 'profile'), MOODLE_DATA_DIR: path.join(dir, 'data'),
    MOODLE_VAULT_BACKEND: 'aes-gcm', MOODLE_NO_BIND: '1',
  };
  const loader = ['--import', './test/fixtures/site.mjs'];
  const cli = (args, input) => spawnSync(process.execPath, [...loader, 'cli.mjs', ...args], {
    input, env, encoding: 'utf8', timeout: 10000,
  });
  const init = (user) => cli(['vault', 'init', '--stdin'], 'school.invalid/site\n' + user + '\nexample\n');
  const client = new Client({ name: 'offline', version: '1' });
  t.after(async () => {
    await client.close();
    await rm(dir, { recursive: true, force: true });
  });
  await client.connect(new StdioClientTransport({ command: process.execPath,
    args: [...loader, 'mcp-server.mjs'], env, stderr: 'ignore' }));
  assert.equal((await client.listTools()).tools.length, 8);
  const call = (name, args = {}) => client.callTool({ name: 'moodle_' + name, arguments: args });
  for (const [tool, args] of [['assignment', {}], ['assignment', { cmid: 5, courseid: 7 }],
    ['courses', { extra: true }], ['dump_course', { courseid: 1.5 }], ['list_files', { courseid: '7' }]]) {
    const bad = await call(tool, args);
    assert.equal(bad.isError, true);
    assert.doesNotMatch(bad.content[0].text, /No Moodle credentials/);
  }
  assert.equal(init('alice').status, 0);
  assert.equal(init('bad').status, 1);
  assert.match((await call('whoami')).content[0].text, /alice/);
  for (const [tool, args] of [['courses', {}], ['course_structure', { courseid: 7 }],
    ['course_module', { cmid: 5 }], ['assignment', { assignid: 8, courseid: 7 }],
    ['list_files', { courseid: 7 }], ['download_file', { url: 'https://school.invalid/site/pluginfile.php/1/a' }]]) {
    const result = await call(tool, args);
    assert.ok(!result.isError, result.content[0].text);
    assert.doesNotMatch(result.content[0].text, /marker/);
  }
  const dump = (...flags) => {
    const result = cli(['dump', '7', '--json', ...flags]);
    assert.doesNotMatch(result.stderr + result.stdout, /marker/);
    const summary = JSON.parse(result.stdout);
    assert.equal(result.status, summary.failed ? 1 : 0);
    return summary;
  };
  const metadata = dump('--no-download');
  assert.equal(metadata.failed, 0);
  assert.equal(metadata.downloaded, 0);
  const root = path.join(env.MOODLE_DATA_DIR, '7');
  const details = async () => JSON.parse(await readFile(path.join(root, 'assignments/5-Lab/assignment.json')));
  assert.ok(!('status' in await details()));
  const first = dump('--include-status');
  assert.equal(first.downloaded, 2);
  assert.equal(first.failed, 1);
  assert.equal(first.attachmentsFailed, 1);
  assert.equal((await details()).status.lastattempt.graded, true);
  assert.equal(dump().skipped, 2);
  assert.doesNotMatch(cli(['cm', '5', '--json']).stdout, /marker/);
  const files = await readdir(root, { recursive: true });
  assert.equal(files.filter((file) => file.endsWith('notes.txt')).length, 2);
  for (const file of files) {
    const dest = path.join(root, file);
    const info = await stat(dest);
    if (!info.isFile()) continue;
    if (process.platform !== 'win32') assert.equal(info.mode & 0o077, 0);
    assert.doesNotMatch(await readFile(dest, 'utf8'), /marker/);
  }
  const result = await call('dump_course', { courseid: 7, download: false });
  assert.match(result.content[0].text, /failed: 0/);
  assert.equal(init('bob').status, 0);
  assert.match((await call('whoami')).content[0].text, /bob/);
});
