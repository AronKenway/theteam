import { describe, expect, it } from 'vitest';
import {
  extractHudSummary,
  extractSopStepsFromMarkdown,
  parseDynamicSopDirectives,
} from './miracle-session.js';

describe('miracle-session helpers', () => {
  it('extracts explicit 【镜显】 HUD text first', () => {
    const reply = `【镜显】光斑偏左，请将右侧位移台顺时针微调半圈，再测基线。

详细分析：
1. 当前光斑质心偏移 -14px
2. 顺时针半圈约对应 +0.25mm`;
    expect(extractHudSummary(reply)).toBe('光斑偏左，请将右侧位移台顺时针微调半圈，再测基线。');
  });

  it('strips markdown and code blocks when 【镜显】 is absent', () => {
    const reply = `### 诊断结论
\`\`\`python
print("hello")
\`\`\`
建议先把 **屏蔽线接地** 断开，观察电容基线是否回落到 18pF。`;
    const hud = extractHudSummary(reply, 40);
    expect(hud).toContain('诊断结论');
    expect(hud).not.toContain('print');
    expect(hud.length).toBeLessThanOrEqual(40);
  });

  it('extracts structured SOP steps from Markdown lists', () => {
    const md = `以下是本次联调步骤：
1. **通电预热**：打开激光器与电容电桥预热 10 分钟
2. 调节位移台 Z 轴逼近谐振峰
3. 采集暗场与基线数据
- [ ] 记录环境温湿度与供电电压`;
    const steps = extractSopStepsFromMarkdown(md);
    expect(steps.length).toBe(4);
    expect(steps[0].title).toBe('通电预热');
    expect(steps[0].detail).toContain('预热 10 分钟');
    expect(steps[1].title).toBe('调节位移台 Z 轴逼近谐振峰');
    expect(steps[3].title).toBe('记录环境温湿度与供电电压');
  });

  it('parses dynamic AI SOP directives', () => {
    const reply = `【镜显】发现接触漂移，建议插入一步接地复测。
[MIRACLE_SOP_ADD: 断开屏蔽层复测基线电容]
[MIRACLE_SOP_NEXT]`;
    const dir = parseDynamicSopDirectives(reply);
    expect(dir.addSteps).toEqual(['断开屏蔽层复测基线电容']);
    expect(dir.advanceNext).toBe(true);
  });
});
