import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GEMINI_PROFILE, geminiCommand } from './geminiprofile.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-gemini-key-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
process.env.HOME = dir;
process.env.TASKDESK_DATA = path.join(dir, 'data');
process.env.TASKDESK_ACP_GEMINI_BIN = process.env.TASKDESK_ACP_KIRO_BIN = process.execPath;
delete process.env.TASKDESK_MODE;
delete process.env.GEMINI_CLI_HOME;
const { agentSpec } = await import('./acpagents.ts');
const { acpRun, acpLoginCommand } = await import('./acpprobe.ts');
const { runAsCommand } = await import('./runas.ts');
const spec = agentSpec('gemini')!;
const key = { GEMINI_API_KEY: 'synthetic-key-only' };
const profile = path.join(dir, '.dreamshift-gemini-key');
const settings = path.join(profile, '.gemini', 'settings.json');
const expected = { security: { auth: { selectedType: 'gemini-api-key' } } };
const inspect = ['-e', 'console.log(JSON.stringify([process.env.GEMINI_CLI_HOME,process.env.GEMINI_CLI_AUTH_OVERRIDE,!!process.env.GEMINI_API_KEY]))'];

test('simultaneous Gemini probes and turns share a private profile, without changing the Google login', async () => {
  const original = path.join(dir, '.gemini');
  fs.mkdirSync(original);
  const saved = '{"security":{"auth":{"selectedType":"oauth-personal"}},"general":{"disableAutoUpdate":true}}';
  fs.writeFileSync(path.join(original, 'settings.json'), saved);
  fs.writeFileSync(path.join(original, 'oauth_creds.json'), 'original');
  process.env.GEMINI_CLI_AUTH_OVERRIDE = 'oauth-personal';
  const cmd = geminiCommand(spec.bin, spec.args, key);
  assert.ok(!cmd.args.join(' ').includes(key.GEMINI_API_KEY));
  const runs = await Promise.all(Array.from({ length: 4 }, () => acpRun(spec, null, inspect, 10000, key)));
  for (const r of runs) {
    assert.ok(r.ok, r.out);
    assert.deepEqual(JSON.parse(r.out), [profile, null, true]);
  }
  assert.deepEqual(fs.readdirSync(path.dirname(settings)), ['settings.json']);
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, 'utf8')), expected);
  assert.equal(fs.statSync(profile).mode & 0o777, 0o700);
  assert.equal(fs.statSync(settings).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(path.join(original, 'settings.json'), 'utf8'), saved);
  assert.equal(fs.readFileSync(path.join(original, 'oauth_creds.json'), 'utf8'), 'original');
  assert.equal(process.env.GEMINI_CLI_HOME, undefined);
  assert.equal(process.env.GEMINI_CLI_AUTH_OVERRIDE, 'oauth-personal');
  assert.equal(acpLoginCommand(spec)?.includes('GEMINI_CLI_HOME'), false);
  // Removing the provider key reverts to the original behavior, even with an ambient key.
  process.env.GEMINI_API_KEY = 'ambient';
  for (const r of [await acpRun(spec, null, inspect), await acpRun(agentSpec('kiro')!, null, inspect, 10000, key)])
    assert.deepEqual(JSON.parse(r.out), [null, 'oauth-personal', true]);
});

test('do not follow links or overwrite unexpected settings in the key profile', () => {
  const home = fs.mkdtempSync(path.join(dir, 'separate home '));
  const alt = path.join(home, '.dreamshift-gemini-key');
  const cmd = geminiCommand('/bin/echo', ['started'], key);
  const launch = () => spawnSync(cmd.bin, cmd.args, { env: { HOME: home, ...key }, encoding: 'utf8' });
  fs.symlinkSync(dir, alt);
  assert.equal(launch().status, 2);
  fs.unlinkSync(alt);
  fs.mkdirSync(path.join(alt, '.gemini'), { recursive: true, mode: 0o700 });
  const file = path.join(alt, '.gemini', 'settings.json');
  fs.symlinkSync(settings, file);
  assert.equal(launch().status, 2);
  fs.unlinkSync(file);
  fs.writeFileSync(file, '{}', { mode: 0o600 });
  assert.equal(launch().status, 2);
  assert.equal(fs.readFileSync(file, 'utf8'), '{}');
});

test('refuse an exposed profile without repairing it, and never run the CLI with a different auth type', () => {
  const home = fs.mkdtempSync(path.join(dir, 'private home '));
  const alt = path.join(home, '.dreamshift-gemini-key');
  const file = path.join(alt, '.gemini', 'settings.json');
  const cmd = geminiCommand('/bin/echo', ['started'], key);
  const start = () => spawnSync(cmd.bin, cmd.args, { env: { HOME: home, ...key }, encoding: 'utf8' });
  assert.equal(start().status, 0);
  for (const [item, mode] of [[alt, 0o700], [path.dirname(file), 0o700], [file, 0o600]] as const) {
    fs.chmodSync(item, mode | 0o044);
    const result = start();
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.equal(fs.statSync(item).mode & 0o777, mode | 0o044);
    fs.chmodSync(item, mode);
  }
  assert.equal(start().status, 0);
  fs.appendFileSync(file, '{}');
  assert.equal(start().status, 2);
});

test('shared and incognito Gemini use the destination home and preserve ACP stdin, other agents stay unchanged', () => {
  const wrapper = fileURLToPath(new URL('../deploy/taskdesk-as', import.meta.url));
  const shim = /^SECRET_SHIM='([\s\S]*?)'$/m.exec(fs.readFileSync(wrapper, 'utf8'))?.[1];
  assert.ok(shim?.replace(/^    /gm, '').includes(GEMINI_PROFILE));
  const person = { linuxUser: 'td-alice' };
  const home = fs.mkdtempSync(path.join(dir, 'unit-'));
  const opts = { cwd: home, secrets: key };
  process.env.TASKDESK_RUNAS_WRAPPER = path.join(dir, 'old-wrapper');
  fs.writeFileSync(process.env.TASKDESK_RUNAS_WRAPPER, 'agent=$2');
  assert.throws(() => runAsCommand(person, 'acp-gemini', ['--acp'], opts), /Update taskdesk-as/);
  process.env.TASKDESK_RUNAS_WRAPPER = wrapper;
  const normal = runAsCommand(person, 'acp-gemini', ['--acp'], opts);
  const boxed = runAsCommand(person, 'incognito', ['--acp'], { ...opts, engine: 'acp-gemini', box: 'task-one' });
  assert.equal(normal.stdinPrefix, boxed.stdinPrefix);
  assert.ok(!normal.args.join(' ').includes(key.GEMINI_API_KEY));
  const launch = (agent: string) => spawnSync('/bin/bash', ['-c', shim!, 'shim', '1', agent, '/bin/sh', '-c',
    'read -r line; test -n "$GEMINI_API_KEY" && echo "$GEMINI_CLI_HOME|$line"'],
    { env: { HOME: home }, input: normal.stdinPrefix + 'remaining\n', encoding: 'utf8' });
  assert.equal(launch('1').stdout, '|remaining\n');
  const dest = path.join(home, '.dreamshift-gemini-key');
  assert.equal(fs.existsSync(dest), false);
  assert.equal(launch('gemini').stdout, dest + '|remaining\n');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dest, '.gemini', 'settings.json'), 'utf8')), expected);
});
