import { describe, expect, it } from 'vitest';
import { scanTranslatableTargets } from '@/modules/content-scan/scan-translatable-targets';
import { setPage } from './helpers/dom';

function scan(html: string, title = 'Test page') {
  setPage(html, { title });
  return scanTranslatableTargets(document);
}

describe('scanTranslatableTargets', () => {
  it('识别正文段落与标题，保持文档顺序', () => {
    const targets = scan('<main><h1>Getting started</h1><p>The quick brown fox.</p></main>');
    expect(targets.filter((target) => target.kind === 'body').map((target) => target.element.tagName)).toEqual([
      'H1',
      'P',
    ]);
  });

  it('导航链接和按钮识别为界面文本，不重复翻译', () => {
    const targets = scan(
      '<nav><ul><li><a href="/docs">Documentation</a></li></ul></nav><button>Sign in</button><p>Body text here.</p>',
    );

    expect(targets.filter((target) => target.kind === 'interface').map((target) => target.text)).toEqual([
      'Documentation',
      'Sign in',
    ]);
    expect(targets.filter((target) => target.kind === 'body').map((target) => target.text)).toEqual([
      'Body text here.',
    ]);
  });

  it('正文段落里的链接不是独立界面文本', () => {
    const targets = scan('<p>Read <a href="/docs">the documentation</a> now.</p>');
    expect(targets).toHaveLength(1);
    expect(targets[0]?.kind).toBe('body');
    expect(targets[0]?.text).toBe('Read ⟦w1⟧the documentation⟦/w1⟧ now.');
  });

  it('只含链接的内容标题作为正文保留英文，并在下方显示译文', () => {
    const targets = scan(
      '<article><h3><a href="/questions/1">Dereferencing a null pointer undefined behavior?</a></h3></article>',
    );
    expect(targets.filter((target) => target.kind === 'body').map((target) => target.element.tagName)).toEqual([
      'H3',
    ]);
    expect(targets.map((target) => target.text)).toEqual([
      '⟦w1⟧Dereferencing a null pointer undefined behavior?⟦/w1⟧',
    ]);
  });

  it('只保留最内层正文单元', () => {
    const targets = scan('<ul><li><p>Nested paragraph text.</p></li></ul>');
    expect(targets.map((target) => target.element.tagName)).toEqual(['P']);
  });

  it('保护代码块、行内代码、隐藏内容、输入内容和可编辑区域', () => {
    const targets = scan(`
      <pre><code>const x = 1;</code></pre>
      <p>Visible <code>inlineCode</code> text.</p>
      <p style="display:none">Hidden paragraph.</p>
      <div contenteditable="true">Editable text.</div>
      <label>Search <input value="typed" /></label>
      <p>Another visible paragraph.</p>
    `);

    const texts = targets.map((target) => target.text);
    expect(texts.some((text) => text.includes('inlineCode'))).toBe(false);
    expect(texts.some((text) => text.includes('Hidden'))).toBe(false);
    expect(texts.some((text) => text.includes('Editable'))).toBe(false);
    expect(texts.some((text) => text.includes('typed'))).toBe(false);
    expect(texts).toContain('Search');
    expect(texts).toContain('Another visible paragraph.');
  });

  it('把只含行内内容的长 div 当作正文', () => {
    const targets = scan('<div>This div holds a long paragraph of text that should be translated.</div>');
    expect(targets.filter((target) => target.kind === 'body')).toHaveLength(1);
  });

  it('紧凑的仓库元数据行不当作正文，避免在行下插入译文块', () => {
    const targets = scan(`
      <article>
        <div class="repo-meta">
          <span>TypeScript</span>
          <a href="/stars">8,480</a>
          <a href="/forks">729</a>
          <span>Built by <a href="/people">people</a></span>
          <span>7,015 stars this week</span>
        </div>
      </article>
    `);

    expect(targets.filter((target) => target.kind === 'body')).toHaveLength(0);
  });

  it('只有单个用户链接的紧凑元数据行也不当作正文', () => {
    const targets = scan(`
      <article>
        <div class="repo-meta">
          <span>TypeScript</span>
          <a href="/people">octocat</a>
          <span>8,480 stars this week</span>
        </div>
      </article>
    `);

    expect(targets.filter((target) => target.kind === 'body')).toHaveLength(0);
  });

  it('直接文本足够长的多链接 div 仍按正文翻译', () => {
    const targets = scan(
      '<div>Read the <a href="/guide">guide</a> and the <a href="/docs">documentation</a> before starting the migration.</div>',
    );
    expect(targets.filter((target) => target.kind === 'body')).toHaveLength(1);
  });

  it('含块级子元素的 div 不作为正文', () => {
    const targets = scan('<div><p>Child paragraph text.</p><p>Second paragraph.</p></div>');
    expect(targets.filter((target) => target.kind === 'body').map((target) => target.element.tagName)).toEqual([
      'P',
      'P',
    ]);
  });

  it('忽略插件自身插入的节点', () => {
    const targets = scan(
      '<p>The original English paragraph.</p><div data-aiwt="body-translation">【模拟译文】</div>',
    );
    expect(targets).toHaveLength(1);
    expect(targets[0]?.text).toBe('The original English paragraph.');
  });

  it('没有字母的内容不建立翻译单元，非英文语言交给会话判断', () => {
    const targets = scan('<p>12345 ——</p><p>Le chat est noir et les chiens sont grands.</p>');
    expect(targets.map((target) => target.text)).toEqual(['Le chat est noir et les chiens sont grands.']);
  });

  it('相同原文产生相同指纹', () => {
    const first = scan('<p>Same text.</p>')[0];
    const second = scan('<p>Same text.</p>')[0];
    expect(second?.fingerprint).toBe(first?.fingerprint);
  });

  it('没有 body 时返回空列表', () => {
    document.head.innerHTML = '';
    document.body.innerHTML = '';
    expect(scanTranslatableTargets(document)).toEqual([]);
  });

  it('只有按钮或链接的容器不算正文，交给界面文本原地翻译', () => {
    setPage(
      '<ul><li><summary>Watch 52</summary></li><li><a href="/x">Documentation</a></li>' +
        '<li>Read the <a href="/y">guide</a> before you start.</li></ul>',
    );

    const targets = scanTranslatableTargets(document);
    const body = targets.filter((target) => target.kind === 'body').map((target) => target.text);
    const interfaces = targets.filter((target) => target.kind === 'interface').map((target) => target.text);

    expect(body).toEqual(['Read the ⟦w1⟧guide⟦/w1⟧ before you start.']);
    // 数字被占位标记保护，渲染时还原成原文。
    expect(interfaces).toEqual(['Watch ⟦o1⟧', 'Documentation']);
  });

  it('只含数字与屏幕阅读器文本的徽章不算正文', () => {
    setPage(
      '<div><span class="badge"><span style="position: absolute; width: 1px; height: 1px">reputation score</span>21</span></div>',
    );

    expect(scanTranslatableTargets(document)).toHaveLength(0);
  });

  it('透明度为零的屏幕阅读器标签不会把纯数字徽章变成译文', () => {
    setPage('<div><span>59.3k</span><span style="opacity: 0">reputation</span></div>');

    expect(scanTranslatableTargets(document)).toHaveLength(0);
  });

  it('1px 裁剪的 sr-only 文本不进入翻译范围', () => {
    setPage(
      '<div><span id="sr" style="position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0, 0, 0, 0)">reputation</span><span>59.3k</span></div>',
    );

    expect(scanTranslatableTargets(document)).toHaveLength(0);
  });

  it('包在 display: contents 外壳里的正文照常翻译', () => {
    // GitHub 的 ui-service 外壳用 display: contents 包住整片正文；
    // 没有盒子的元素不能算「不可见」，否则整页正文都会被跳过。
    setPage(
      '<div style="display: contents"><main><p>Paragraph inside a display contents shell.</p></main></div>',
    );

    expect(scanTranslatableTargets(document).filter((target) => target.kind === 'body')).toHaveLength(1);
  });

  it('content-visibility: hidden 的容器里的正文不翻译', () => {
    setPage('<div style="content-visibility: hidden"><p>Collapsed panel paragraph text.</p></div>');

    expect(scanTranslatableTargets(document)).toHaveLength(0);
  });

  it('图表容器里的文字不建立正文单元，避免插块覆盖坐标轴', () => {
    const targets = scan(`
      <section class="recharts-wrapper">
        <div class="recharts-label">Claude Opus 5.5 (xHigh)</div>
        <p>Chart caption that must stay in place.</p>
      </section>
      <p>The page paragraph outside the chart.</p>
    `);

    expect(targets.filter((target) => target.kind === 'body').map((target) => target.text)).toEqual([
      'The page paragraph outside the chart.',
    ]);
  });

  it('flex 数据行不当作正文，避免整行挤成一块译文', () => {
    const targets = scan(`
      <div style="display: flex; gap: 8px">
        <span>1</span><span>Claude Fable 5.2 (xHigh)</span><span>1,824</span><span>$11.55</span><span>$32</span>
      </div>
      <p>Normal paragraph text outside the data row.</p>
    `);

    expect(targets.filter((target) => target.kind === 'body')).toHaveLength(1);
    expect(targets[0]?.text).toBe('Normal paragraph text outside the data row.');
  });

  it('普通块级数据行里的模型名、分数和价格不会被当作一段正文', () => {
    const targets = scan(`
      <div>1 Claude Fable 5.2 (xHigh) 1,824 $11.55 $32</div>
      <p>Normal paragraph text outside the data row.</p>
    `);

    expect(targets.filter((target) => target.kind === 'body').map((target) => target.text)).toEqual([
      'Normal paragraph text outside the data row.',
    ]);
  });

  it('绝对定位的浮层不当作正文，避免译文溢出覆盖', () => {
    const targets = scan(`
      <div style="position: absolute; right: 0; top: 0">Floating chart label text.</div>
      <p>Normal paragraph text outside the cards.</p>
    `);

    expect(targets.filter((target) => target.kind === 'body')).toHaveLength(1);
    expect(targets[0]?.text).toBe('Normal paragraph text outside the cards.');
  });

  it('真正裁掉内容的固定高度卡片不当作正文', () => {
    setPage(
      '<div id="card" style="height: 26px; overflow: hidden"><p>Clipped card paragraph text.</p></div>' +
        '<p>Normal paragraph text outside the cards.</p>',
    );
    // jsdom 没有布局，手工模拟「滚动尺寸大于可视尺寸」的裁剪容器。
    const card = document.getElementById('card');
    if (!card) throw new Error('缺少卡片');
    Object.defineProperty(card, 'scrollHeight', { configurable: true, value: 120 });
    Object.defineProperty(card, 'clientHeight', { configurable: true, value: 26 });

    const targets = scanTranslatableTargets(document);
    expect(targets.filter((target) => target.kind === 'body').map((target) => target.text)).toEqual([
      'Normal paragraph text outside the cards.',
    ]);
  });

  it('圆角卡片这类 overflow 隐藏但没有裁掉内容的容器仍按正文翻译', () => {
    setPage('<div style="overflow: hidden; border-radius: 6px"><p>Card paragraph inside a rounded box.</p></div>');

    const targets = scanTranslatableTargets(document);
    expect(targets.filter((target) => target.kind === 'body').map((target) => target.text)).toEqual([
      'Card paragraph inside a rounded box.',
    ]);
  });

  it('普通段落放在 grid 布局里仍可翻译', () => {
    const targets = scan('<div style="display: grid"><p>Grid paragraph text is still prose.</p></div>');

    expect(targets.filter((target) => target.kind === 'body')).toHaveLength(1);
    expect(targets[0]?.text).toBe('Grid paragraph text is still prose.');
  });

  it('报告此刻不可见的正文，供可见性变化后重查', () => {
    setPage(
      '<main><p>The visible paragraph of the page.</p>' +
        '<div style="display: none"><p>The paragraph inside a collapsed panel.</p></div></main>',
    );
    const deferred: HTMLElement[] = [];

    const targets = scanTranslatableTargets(document, {
      onVisibilityDeferred: (element) => deferred.push(element),
    });

    expect(targets.map((target) => target.text)).toEqual(['The visible paragraph of the page.']);
    const hidden = [...document.querySelectorAll('p')].at(-1);
    expect(deferred).toContain(hidden);
  });

  it('代码、图表等被排除的内容不进入等待重查列表', () => {
    setPage(
      '<main><div class="recharts-wrapper" style="display: none"><p>Chart label text.</p></div>' +
        '<pre style="display: none"><code>const hidden = 1;</code></pre>' +
        '<p>The visible paragraph of the page.</p></main>',
    );
    const deferred: HTMLElement[] = [];

    scanTranslatableTargets(document, { onVisibilityDeferred: (element) => deferred.push(element) });

    expect(deferred.map((element) => element.tagName)).not.toContain('CODE');
    expect(deferred.map((element) => element.tagName)).not.toContain('PRE');
    expect(deferred.some((element) => element.closest('.recharts-wrapper') !== null)).toBe(false);
  });

  it('隐藏的界面文本同样进入等待列表，可见后重新建立单元', () => {
    setPage('<nav><a href="/docs" style="display: none">Documentation</a></nav><p>Body text here.</p>');
    const deferred: HTMLElement[] = [];

    scanTranslatableTargets(document, { onVisibilityDeferred: (element) => deferred.push(element) });

    const link = document.querySelector('a');
    if (!link) throw new Error('缺少链接');
    expect(deferred).toContain(link);

    link.style.display = '';
    expect(scanTranslatableTargets(document).filter((target) => target.kind === 'interface')).toHaveLength(1);
  });
});

describe('插件自己写入的译文不影响下一次扫描的判定', () => {
  it('插在元素内部的译文块不会让宿主 div 失去正文资格', () => {
    // flex 容器里的正文块会插进元素内部（否则中文会被挤成逐字竖排）。
    const targets = scan(
      '<div id="label">The prompt chaining workflow' +
        '<div data-aiwt="body-translation">提示链工作流</div></div>',
    );

    expect(targets.filter((target) => target.kind === 'body').map((target) => target.element.id)).toEqual(['label']);
  });

  it('译文字块里的链接不会让宿主 div 变成「只有控件的一行」', () => {
    const targets = scan(
      '<div id="label">The prompt chaining workflow' +
        '<div data-aiwt="body-translation"><a data-aiwt="inline" href="#anchor">提示链工作流</a></div></div>',
    );

    expect(targets.filter((target) => target.kind === 'body').map((target) => target.element.id)).toEqual(['label']);
  });

  it('译文字块里的数字不会让宿主 div 被当成排行榜数据行', () => {
    const targets = scan(
      '<div id="label">The prompt chaining workflow' +
        '<div data-aiwt="body-translation">提示链工作流 2024 3 12 45</div></div>',
    );

    expect(targets.filter((target) => target.kind === 'body').map((target) => target.element.id)).toEqual(['label']);
  });

  it('容器因为插件译文块才溢出时不算裁掉了内容', () => {
    setPage('<div id="card" style="overflow: hidden"><p>Card paragraph inside a rounded box.</p></div>');
    const card = document.getElementById('card');
    if (!card) throw new Error('缺少卡片');

    // jsdom 没有布局：模拟「容器自身 26px，多出来的 40px 全部来自插件插入的译文块」。
    const block = document.createElement('div');
    block.setAttribute('data-aiwt', 'body-translation');
    block.textContent = '卡片里的段落译文';
    block.getBoundingClientRect = () =>
      ({ height: 40, width: 100, top: 0, left: 0, right: 100, bottom: 40, x: 0, y: 0 }) as DOMRect;
    card.append(block);
    Object.defineProperty(card, 'scrollHeight', { configurable: true, value: 66 });
    Object.defineProperty(card, 'clientHeight', { configurable: true, value: 26 });

    const targets = scanTranslatableTargets(document);
    expect(targets.filter((target) => target.kind === 'body').map((target) => target.text)).toEqual([
      'Card paragraph inside a rounded box.',
    ]);
  });
});
