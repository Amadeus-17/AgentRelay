import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MarkdownText } from './MarkdownText';
import { PreviewLinks } from './PreviewLinks';

const render = (text: string, assistant = false) => renderToStaticMarkup(createElement(MarkdownText, { text, assistant }));

describe('CJK strong emphasis', () => {
  it.each([false, true])('wraps punctuation, math and inline code (assistant=%s)', assistant => {
    for (const [source, expected] of [
      ['点击**「立即更新」**即可完成', '点击<strong>「立即更新」</strong>即可完成'],
      ['这是**（重要说明）**的内容', '这是<strong>（重要说明）</strong>的内容'],
      ['结果提升了**+12.3%**以上', '结果提升了<strong>+12.3%</strong>以上'],
      ['示例**`x`**如下', '示例<strong><code>x</code></strong>如下'],
      ['中**「一」**和**「二」**文', '中<strong>「一」</strong>和<strong>「二」</strong>文'],
    ] as const) expect(render(source, assistant)).toBe(`<p>${expected}</p>`);
    const math = render('公式**$x^2$**如下', assistant);
    expect(math).toContain('公式<strong><span class="math-expression">');
    expect(math).toContain('x^2');
    expect(math).toContain('</span></strong>如下');
  });

  it('preserves nested formatting in headings, lists, quotes and tables', () => {
    const html = render('## 中**（*重点*）**文\n\n> - 中**「列表」**文\n\n| 标题 |\n| --- |\n| 中**+1%**文 |');
    expect(html).toContain('<h2>中<strong>（<em>重点</em>）</strong>文</h2>');
    expect(html).toContain('<li>中<strong>「列表」</strong>文</li>');
    expect(html).toContain('<td>中<strong>+1%</strong>文</td>');
  });

  it('leaves existing emphasis, escaped and unpaired markers, links and code intact', () => {
    expect(render('中**bold *nested***文')).toBe('<p>中<strong>bold <em>nested</em></strong>文</p>');
    expect(render('中文`**code**`')).toBe('<p>中文<code>**code**</code></p>');
    expect(render(String.raw`中\*\*「原文」\*\*文**「按钮」**后`))
      .toBe('<p>中**「原文」**文<strong>「按钮」</strong>后</p>');
    for (const source of ['中**「未完成」', '中** 空格 **文', '中**<br>**文', '[中**「链接」**文](https://example.org)',
      '```\n中**「代码」**文\n```', '$中**「公式」**文$']) {
      expect(render(source)).not.toContain('<strong>');
    }
  });
});

describe('static Markdown document preview', () => {
  it('renders the complete document with compiled formatting and workspace links', () => {
    const source = '# Acceptance\n\n'
      + 'A **strong** value and [status](./status.json).\n\n'
      + '| Item | Result |\n| --- | --- |\n| Synthetic | Passed |\n\n'
      + '```ts\nconst ready = true;\n```\n';
    const html = renderToStaticMarkup(createElement(PreviewLinks, { cwd: '/workspace',
      children: createElement(MarkdownText, { text: source, preserveDocument: true }) }));

    expect(html).toContain('<h1>Acceptance</h1>');
    expect(html).toContain('<strong>strong</strong>');
    expect(html).toContain('<table>');
    expect(html).toContain('<pre><code class="language-ts">const ready = true;\n</code></pre>');
    expect(html).toContain('href="/api/file-preview/content//workspace/status.json"');
  });
});
