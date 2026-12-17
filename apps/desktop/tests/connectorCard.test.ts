import { describe, expect, it } from 'vitest';
import { parseConnectorCardJson } from '../src/lib/connectorCardParser';
import { stripMarkdownForPreview } from '../src/lib/turnNavigator';

describe('parseConnectorCardJson', () => {
  it('parses valid github and cloudflare connector cards with reason', () => {
    const cf = parseConnectorCardJson(
      '{"id":"cloudflare","reason":"绑定后可直接查看并修改域名 DNS 与 Pages 部署状态"}',
    );
    expect(cf).toEqual({
      id: 'cloudflare',
      reason: '绑定后可直接查看并修改域名 DNS 与 Pages 部署状态',
    });

    const gh = parseConnectorCardJson('  {"id": "GitHub"}  ');
    expect(gh).toEqual({ id: 'github', reason: undefined });
  });

  it('handles surrounding prose and rejects unknown IDs or partial streaming JSON', () => {
    expect(parseConnectorCardJson('{"id":"cloudflare","reason":"未完')).toBeNull();
    expect(parseConnectorCardJson('{"id":"notion","reason":"暂未上架"}')).toBeNull();
    expect(parseConnectorCardJson('')).toBeNull();
    expect(parseConnectorCardJson('prefix {"id":"github","reason":"查看 PR"} suffix')).toEqual({
      id: 'github',
      reason: '查看 PR',
    });
  });

  it('strips connector-card fenced blocks from turn-rail hover previews', () => {
    const md = [
      '我可以帮你直接排查 Cloudflare DNS 解析：',
      '```connector-card',
      '{"id":"cloudflare","reason":"一键读取域名配置"}',
      '```',
      '授权完成后我立刻核对。',
    ].join('\n');
    const preview = stripMarkdownForPreview(md);
    expect(preview).toContain('我可以帮你直接排查 Cloudflare DNS 解析');
    expect(preview).toContain('授权完成后我立刻核对');
    expect(preview).not.toContain('connector-card');
    expect(preview).not.toContain('一键读取域名配置');
  });
});
