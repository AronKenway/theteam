import { describe, expect, it } from 'vitest';
import { parseVpsInspectionPayload } from '../src/bridge/vps-provisioner.js';
import { extractClaudeAuthUrl } from '../src/bridge/vps-claude-login.js';
import { loadRemoteBrowserHostSource } from '../src/bridge/vps-browser.js';

describe('VPS Provisioner, Browser Host & Claude OAuth Login', () => {
  it('reuses existing logged-in Claude user and browser without recommending duplicate installs', () => {
    const res = parseVpsInspectionPayload({
      osName: 'Debian GNU/Linux 12 (bookworm)',
      osId: 'debian',
      osVersion: '12',
      arch: 'x86_64',
      sshUser: 'root',
      isRoot: true,
      memTotalMb: 2971,
      swapTotalMb: 2970,
      python3Path: '/usr/bin/python3',
      allowTcpForwardingOk: true,
      allowTcpForwardingDetail: 'allowtcpforwarding yes',
      existingClaudeUsers: [
        {
          username: 'claudeweb',
          claudeBin: '/home/claudeweb/.local/bin/claude',
          claudeVersion: '2.1.332 (Claude Code)',
          loggedIn: true,
        },
      ],
      userExistsMap: { claudeweb: true },
      vncPath: '/usr/bin/Xtigervnc',
      openboxPath: '/usr/bin/openbox',
      xclipPath: '/usr/bin/xclip',
      browserPath: '/home/claudeweb/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome',
      hasCjkFont: true,
    });

    expect(res.supported).toBe(true);
    expect(res.recommendedRunAsUser).toBe('claudeweb');
    expect(res.checks.claudeCli.ok).toBe(true);
    expect(res.checks.claudeCli.loggedIn).toBe(true);
    expect(res.checks.swap.needed).toBe(false);
    expect(res.checks.browser.ok).toBe(true);
    expect(res.checks.browser.missingItems).toEqual([]);
  });

  it('detects missing base & browser components on a fresh bare Ubuntu VPS', () => {
    const res = parseVpsInspectionPayload({
      osName: 'Ubuntu 24.04.1 LTS',
      osId: 'ubuntu',
      osVersion: '24.04',
      arch: 'x86_64',
      sshUser: 'root',
      isRoot: true,
      memTotalMb: 2048,
      swapTotalMb: 0,
      python3Path: '/usr/bin/python3',
      allowTcpForwardingOk: false,
      allowTcpForwardingDetail: 'allowtcpforwarding no',
      existingClaudeUsers: [],
      userExistsMap: { theteam: false },
      vncPath: null,
      openboxPath: null,
      xclipPath: null,
      browserPath: null,
      hasCjkFont: false,
    });

    expect(res.supported).toBe(true);
    expect(res.recommendedRunAsUser).toBe('theteam');
    expect(res.checks.runAsUserExists).toBe(false);
    expect(res.checks.swap.needed).toBe(true);
    expect(res.checks.allowTcpForwarding.ok).toBe(false);
    expect(res.checks.claudeCli.ok).toBe(false);
    expect(res.checks.browser.ok).toBe(false);
    expect(res.checks.browser.missingItems).toEqual([
      'Xtigervnc',
      'openbox',
      'Chromium/Chrome',
      'xclip',
      '中文字体',
    ]);
  });

  it('extracts Claude OAuth URLs cleanly from BROWSER hooks and ANSI-colored PTY output', () => {
    expect(
      extractClaudeAuthUrl('THETEAM_OAUTH_URL:https://claude.ai/oauth/authorize?code=123&state=abc\n'),
    ).toBe('https://claude.ai/oauth/authorize?code=123&state=abc');

    expect(
      extractClaudeAuthUrl('\x1b[32mOpen this URL:\x1b[0m https://claude.ai/oauth/authorize?client_id=xyz.\r\n'),
    ).toBe('https://claude.ai/oauth/authorize?client_id=xyz');
  });

  it('loads remote-browser-host.py and enforces human-only mode without remote debugging port', () => {
    const src = loadRemoteBrowserHostSource();
    expect(src).toContain('Xtigervnc');
    expect(src).toContain('-localhost');
    expect(src).not.toContain('--remote-debugging-port');
  });
});
