import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { alive, paths, readPid, syncAgentToken, watchdogDecision, writePid } from '../src/handsoff.js';

const p = () => paths(mkdtempSync(join(tmpdir(), 'handsoff-')));

describe('agent token', () => {
  it('is saved from the shell once, private, and filled in for starts without it', () => {
    const ps = p();
    syncAgentToken(ps, { CLAUDE_CODE_OAUTH_TOKEN: 'tok-1' });
    expect(readFileSync(ps.tokenFile, 'utf8').trim()).toBe('tok-1');
    expect(statSync(ps.tokenFile).mode & 0o777).toBe(0o600);
    expect(statSync(join(ps.tokenFile, '..')).mode & 0o777).toBe(0o700);
    expect(syncAgentToken(ps, { PATH: '/bin' })['CLAUDE_CODE_OAUTH_TOKEN']).toBe('tok-1');
    syncAgentToken(ps, { CLAUDE_CODE_OAUTH_TOKEN: 'tok-2' });
    expect(readFileSync(ps.tokenFile, 'utf8').trim()).toBe('tok-2');
  });

  it('leaves the environment alone when there is no token anywhere', () => {
    expect(syncAgentToken(p(), { PATH: '/bin' })['CLAUDE_CODE_OAUTH_TOKEN']).toBeUndefined();
  });
});

describe('watchdog', () => {
  it('starts the supervisor only when it is gone and nobody stopped it on purpose', () => {
    expect(watchdogDecision({ supervisorAlive: true, stopped: false, gaveUp: false })).toBe('ok');
    expect(watchdogDecision({ supervisorAlive: false, stopped: false, gaveUp: false })).toBe('start');
    expect(watchdogDecision({ supervisorAlive: false, stopped: true, gaveUp: false })).toBe('leave-stopped');
    expect(watchdogDecision({ supervisorAlive: false, stopped: false, gaveUp: true })).toBe('leave-gave-up');
  });

  it('tells a live pid from a dead one', () => {
    const ps = p();
    writePid(ps.supervisorPid);
    expect(alive(readPid(ps.supervisorPid))).toBe(true);
    expect(alive(2 ** 22 + 12345)).toBe(false);
    expect(alive(null)).toBe(false);
  });
});
