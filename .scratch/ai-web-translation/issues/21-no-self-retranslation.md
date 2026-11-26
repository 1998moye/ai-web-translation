# 21: 同一段内容不被反复翻译（译文出现又消失）

**What to build:** 会话插入译文之后，下一轮扫描不能因为插件自己写进页面的内容而把这段原文判成「不该翻译」；同一段原文重建单元时也不能重新请求一次。用户看到的应当是一段译完就稳定的译文，而不是在同一段上来回闪烁并不断重译。

**Blocked by:** 15: 翻译动态新增内容

**Status:** ready-for-human

- [x] 插件插入的译文块不参与扫描的结构判定（块级子元素、控件行、数据行、裁剪溢出）。
- [x] 站点用相同原文重建元素时复用本会话已有译文，不再请求一次。
- [x] 原文没变、译文仍在、原文仍可见时，扫描判定变化不再拆掉译文；原文被隐藏或改变时仍然清理。
- [x] 同一段在页面上反复出现/消失会让进度长期停在「翻译中」，修复后能够进入完成状态。

## Comments

### 2026-11-26 修复完成

- 症状：某一段（实测是一行小字号标签）的译文反复出现又消失，插件一直重译这一段，悬浮面板一直停在「翻译中 135/140」，进度不再前进。
- 复现：`<div style="display:flex;flex-direction:column"><div>The prompt chaining workflow</div></div>`。flex 父容器里的译文块按排版规则插进了元素内部（`placeBlock`），于是宿主 div 在下一轮扫描时多出一个块级子元素，`hasBlockishChild` 把它判成布局容器，正文单元被销毁（译文被移除），下一次扫描又重新建立单元并请求一次。页面每发生一次无关变动（站点定时器、无关小部件、重扫兜底）就跑一轮，形成自反馈回路。
- 原因：扫描与排版判定的输入里包含插件自己刚插入的节点，同一段原文的判定因此会随我们自己的写入翻转：
  - `hasBlockishChild` 把 `[data-aiwt]` 译文块算作页面结构；
  - `isInlineControlRow` 用 `querySelector` 找链接，会匹配到译文块里的 `<a>`；
  - `looksLikeDataRow` 与 div 最小长度用 `textContent`，把译文（含数字）也算作原文；
  - `isTightlyClipped` 直接比较滚动尺寸，译文块撑出来的溢出被当成「页面裁掉了内容」。
- 另外两处缺少保护：站点重建元素（框架重渲染、列表刷新）后同一段原文会重新请求一次；扫描不再把元素当目标时，即使译文仍然正确也一律拆除。
- 实现：
  - `scan-translatable-targets.ts`：新增 `textIgnoringOwnNodes` 与 `hasPageOwnedControl`，并让 `hasBlockishChild` 跳过 `[data-aiwt]` 子树；div 最小长度、数据行判定、控件行判定、内容标题长度都改用忽略自身节点的文字。
  - `layout-safety.ts`：`clipsContent` 扣掉 `[data-aiwt]` 节点占用的高度，只有页面自己的内容溢出才算裁剪。
  - `page-translation-session.ts`：新增会话内 `finishedTranslations`（按原文指纹缓存已完成译文），`createRecord` 命中时直接重渲染、不再提交请求；新增 `keepsRendering`，正文译文仍然正确（元素在文档中、译文完整、原文可见、排版仍安全、指纹未变）时保留，不因判定变化被拆除。
- 验收：`tests/unit/page-translation-session.test.ts`（flex 标签 div 在整页重扫后只请求一次且状态为完成；站点用相同原文重建元素不再请求；元素结构变化但原文未变保留译文；原文被隐藏仍移除译文）；`tests/unit/content-scan.test.ts`（宿主元素内的译文块、译文里的链接与数字、译文撑出的溢出都不改变扫描判定）。
