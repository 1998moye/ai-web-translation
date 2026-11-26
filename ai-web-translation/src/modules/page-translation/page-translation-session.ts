import { createRequestId, createSessionId, createUnitId } from '@/shared/ids';
import type { ProfileId, RequestId, SessionId, TranslationUnitId } from '@/shared/ids';
import { scanTranslatableTargets, type TranslatableTarget } from '../content-scan/scan-translatable-targets';
import { isBodyTargetLayoutSafe } from '../content-scan/layout-safety';
import { StyleCache } from '../dom/style-cache';
import {
  OWN_NODE_ATTRIBUTE,
  buildInlinePayload,
  expandOpaqueMarkers,
  isHiddenElement,
  type InlineFormat,
} from '../inline-format/inline-format';
import { classifyText } from '../language/language';
import type { TranslationProfileCatalog } from '../translation-contract/profile-catalog';
import { sanitizeError } from '../translation-contract/sanitized-error';
import type { StartTranslationRequest, TranslationEngine } from '../translation-contract/translation-engine';
import type {
  SanitizedTranslationError,
  TranslationContext,
  TranslationEvent,
  TranslationUnit,
  TranslationUnitKind,
} from '../translation-contract/types';
import {
  computeProgress,
  deriveActiveStatus,
  type PageSessionProgress,
  type PageSessionState,
  type PageSessionStatus,
  type UnitPhase,
} from './page-session-state';
import { buildTranslationContext } from './translation-context';
import { formatPlainText } from '../inline-format/inline-format';
import { fingerprintText, normalizeText } from '@/shared/text';
import {
  renderBodyTranslation,
  renderFailureMarker,
  renderInterfaceTranslation,
  renderUnchanged,
  type RenderedTranslation,
} from './translation-renderer';

export interface PageTranslationSessionOptions {
  engine: TranslationEngine;
  profiles: TranslationProfileCatalog;
  doc?: Document;
  /** 单个请求最多包含的翻译单元数。 */
  batchUnitLimit?: number;
  /** 单个请求最多包含的原文长度，用于控制请求体积。 */
  batchCharLimit?: number;
  /** 动态内容重新扫描的防抖时间。 */
  mutationDebounceMs?: number;
  /** 等待可见的候选元素（折叠面板、淡入动画里的正文）的兜底重查间隔。 */
  revealRecheckMs?: number;
  /** 测试可在不启用 MutationObserver 的情况下手动触发扫描。 */
  observeMutations?: boolean;
}

interface UnitRecord {
  id: TranslationUnitId;
  kind: TranslationUnitKind;
  element: HTMLElement;
  originalText: string;
  fingerprint: string;
  formats: InlineFormat[];
  phase: UnitPhase;
  requestId?: RequestId;
  translatedText?: string;
  /** 模型原样返回时不需要插入译文块，重渲染也必须沿用这个判断。 */
  unchanged?: boolean;
  error?: SanitizedTranslationError;
  rendered?: RenderedTranslation;
}

interface PendingRender {
  record: UnitRecord;
  translatedText: string;
  unchanged: boolean;
}

interface FinishedTranslation {
  text: string;
  unchanged: boolean;
}

const DEFAULT_BATCH_UNIT_LIMIT = 20;
const DEFAULT_BATCH_CHAR_LIMIT = 4000;
const DEFAULT_MUTATION_DEBOUNCE_MS = 400;
/** 每帧最多写多少条译文：避免一次把几百个节点插进页面造成长任务。 */
const BODY_RENDER_BATCH = 8;
const INTERFACE_RENDER_BATCH = 32;
/** 等待可见的候选元素的重查间隔：站点展开折叠面板或淡入正文不会产生 DOM 变动。 */
const REVEAL_RECHECK_MS = 1200;
/** 兜底重查的次数上限：一直不显示的元素不能被无限重查。 */
const REVEAL_RECHECK_PASSES = 6;
/** 记录的等待可见元素上限，避免超长页面把内存与重查成本拉高。 */
const REVEAL_ELEMENT_LIMIT = 400;
/**
 * 首屏扫描之后的补扫时机。
 *
 * 单页应用的正文常在首屏扫描之后才渲染出来，而且不一定伴随可监听的 DOM 变动：
 * 例如框架先挂载一个隐藏容器，随后只改样式。补扫几次的成本远低于漏翻整页正文。
 */
const SETTLE_RESCAN_DELAYS_MS = [1200, 4000];

/**
 * 页面翻译会话：对调用方隐藏扫描、语言判断、翻译单元状态、动态监听、
 * 渲染、恢复和进度。调用方只发起翻译、取消、失败重试或恢复，并观察公开状态。
 */
export class PageTranslationSession {
  readonly sessionId: SessionId = createSessionId();

  private readonly engine: TranslationEngine;
  private readonly profiles: TranslationProfileCatalog;
  private readonly doc: Document;
  private readonly source: PageTranslationSessionOptions;
  private readonly registry = new Map<TranslationUnitId, UnitRecord>();
  private readonly elementRecords = new Map<Element, UnitRecord>();
  private readonly listeners = new Set<(state: PageSessionState) => void>();

  private profileId: ProfileId | null = null;
  private status: PageSessionStatus = 'idle';
  private stateError?: SanitizedTranslationError;
  private started = false;
  private closed = false;
  private mutating = 0;
  private observer: MutationObserver | null = null;
  private reconcileTimer: ReturnType<typeof setTimeout> | null = null;
  private reconcileIdle: number | null = null;
  private pendingRoots = new Set<Element>();
  private touchedElements = new Set<Element>();
  private fullRescan = false;
  private lastScrollAt = 0;
  private readonly onScroll = (): void => {
    this.lastScrollAt = performance.now();
    // 站点常用滚动懒加载展开正文：滚动结束后重新检查等待可见的候选。
    if (this.revealCandidates.size > 0) this.scheduleRevealRecheck(this.revealRecheckMs());
  };
  /** 过渡或动画结束意味着淡入完成，此刻原来的隐藏正文多半已经可见。 */
  private readonly onReveal = (): void => {
    if (this.closed || this.revealCandidates.size === 0) return;
    this.revealPasses = 0;
    this.scheduleRevealRecheck(0);
  };
  /** 首屏扫描早于站点渲染完成时，文档加载完成后补一次整页重扫。 */
  private readonly onLoad = (): void => {
    if (this.closed || !this.scannedWhileLoading) return;
    this.scannedWhileLoading = false;
    this.fullRescan = true;
    this.scheduleReconcile();
  };
  private pendingRenders = new Map<TranslationUnitId, PendingRender>();
  /**
   * 本会话已经译完的原文：站点重建元素、单元被重新建立时直接重渲染，
   * 不再为同一段原文排一次请求。
   */
  private readonly finishedTranslations = new Map<string, FinishedTranslation>();
  private renderTimer: ReturnType<typeof setTimeout> | null = null;
  /** 本次扫描时不可见、需要等可见性变化后重查的候选元素。 */
  private readonly revealCandidates = new Set<HTMLElement>();
  private revealTimer: ReturnType<typeof setTimeout> | null = null;
  private revealRecheckDueAt = 0;
  private revealPasses = 0;
  private inRevealPass = false;
  private scannedWhileLoading = false;
  private readonly settleTimers: ReturnType<typeof setTimeout>[] = [];

  constructor(options: PageTranslationSessionOptions) {
    this.source = options;
    this.engine = options.engine;
    this.profiles = options.profiles;
    this.doc = options.doc ?? document;
  }

  /** 开始会话：固定配置快照、扫描初始内容并开始监听动态内容。 */
  async start(): Promise<PageSessionState> {
    if (this.started) return this.getState();
    this.started = true;
    this.status = 'translating';

    let profile = null;
    try {
      profile = await this.profiles.getDefaultProfile();
    } catch {
      profile = null;
    }

    if (this.closed) return this.getState();

    if (!profile) {
      this.status = 'failed';
      this.stateError = {
        code: 'profile-unavailable',
        message: '没有可用的翻译服务配置，请先在设置中创建并选择默认配置。',
        retryable: false,
      };
      this.emit();
      return this.getState();
    }

    // 配置快照：本次会话后续批次与新增内容都使用这个配置 ID。
    this.profileId = profile.id;
    // 页面还在加载时扫描到的只是首屏快照，加载完成后需要补扫一次。
    this.scannedWhileLoading = this.doc.readyState !== 'complete';
    this.reconcileScan();
    this.observe();
    this.listenForReveals();
    this.scheduleSettleRescans();
    this.emit();
    return this.getState();
  }

  cancel(): void {
    if (this.closed || this.status === 'restored' || this.status === 'cancelled') return;
    this.closed = true;
    this.stopObserving();
    this.clearPendingRenders();
    void this.engine.cancelSession(this.sessionId).catch(() => undefined);

    for (const record of this.registry.values()) {
      if (record.phase === 'pending' || record.phase === 'translating') record.phase = 'cancelled';
      record.requestId = undefined;
    }

    this.status = 'cancelled';
    this.emit();
  }

  /** 恢复原文：取消任务、停止动态处理，保留已经成功的译文缓存（由 Translation Engine 负责）。 */
  restore(): void {
    if (this.status === 'restored') return;
    const wasCancelled = this.closed;
    this.closed = true;
    this.stopObserving();
    this.clearPendingRenders();
    if (!wasCancelled) void this.engine.cancelSession(this.sessionId).catch(() => undefined);

    this.runOwnMutation(() => {
      for (const record of this.registry.values()) record.rendered?.restore();
    });

    this.registry.clear();
    this.elementRecords.clear();
    this.status = 'restored';
    this.emit();
  }

  /** 在失败位置直接重试单个单元：只提交这一段，其他内容不动。 */
  retryUnit(unitId: TranslationUnitId): void {
    if (this.closed || !this.profileId) return;

    const record = this.registry.get(unitId);
    if (!record || record.phase !== 'failed') return;

    this.runOwnMutation(() => {
      record.rendered?.restore();
      record.rendered = undefined;
      record.error = undefined;
      record.translatedText = undefined;
      record.unchanged = undefined;
      record.phase = 'pending';
    });
    this.pendingRenders.delete(record.id);

    this.dispatch([record]);
    this.emit();
  }

  /** 只重新提交失败单元，不重复提交未变化的成功单元。 */
  retryFailed(): void {
    if (this.closed || !this.profileId) return;

    const failed = [...this.registry.values()].filter((record) => record.phase === 'failed');
    if (failed.length === 0) return;

    this.runOwnMutation(() => {
      for (const record of failed) {
        record.rendered?.restore();
        record.rendered = undefined;
        record.error = undefined;
        record.translatedText = undefined;
        record.unchanged = undefined;
        record.phase = 'pending';
        this.pendingRenders.delete(record.id);
      }
    });

    this.status = 'translating';
    this.dispatch(failed);
    this.emit();
  }

  getState(): PageSessionState {
    const records = [...this.registry.values()];
    const progress = computeProgress(records.map((record) => record.phase));
    const status = this.status === 'translating' ? deriveActiveStatus(progress) : this.status;
    let lastError: SanitizedTranslationError | undefined;
    for (const record of records) {
      if (record.phase === 'failed' && record.error) lastError = record.error;
    }
    return {
      status,
      progress,
      ...(this.stateError ? { error: this.stateError } : {}),
      ...(lastError ? { lastError } : {}),
    };
  }

  getProgress(): PageSessionProgress {
    return this.getState().progress;
  }

  subscribe(listener: (state: PageSessionState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** 页面卸载或装配销毁时调用，不改变已经渲染的内容。 */
  dispose(): void {
    this.closed = true;
    this.stopObserving();
    this.clearPendingRenders();
    this.listeners.clear();
  }

  private reconcileScan(roots?: readonly Element[], touched?: ReadonlySet<Element>): void {
    if (this.closed) return;

    const fullScan = roots === undefined;
    const knownBodyElements = new Set(
      [...this.registry.values()]
        .filter((record) => record.kind === 'body')
        .map((record) => record.element),
    );
    let targets: TranslatableTarget[];
    try {
      targets = scanTranslatableTargets(this.doc, {
        ...(fullScan ? {} : { roots }),
        knownBodyElements,
        onVisibilityDeferred: (element) => this.deferRevealCandidate(element),
      });
    } catch {
      // 站点 DOM 千奇百怪（超深嵌套、异常的样式读取等）。一次扫描失败不能让会话
      // 永远停在旧状态：保留已有译文，等下一次扫描触发再试。
      return;
    }
    const seen = new Set<Element>();
    const fresh: UnitRecord[] = [];

    for (const target of targets) {
      seen.add(target.element);
      const existing = this.elementRecords.get(target.element);

      if (existing) {
        // 界面文本被我们替换成译文后，DOM 文本已不是原文；只要译文仍完整，就视为未变化。
        if (existing.kind === 'interface' && existing.phase === 'translated' && this.renderingIntact(existing)) {
          continue;
        }

        const sameText = existing.fingerprint === target.fingerprint;
        if (sameText && existing.phase !== 'translated') continue;
        if (sameText && this.renderingIntact(existing)) continue;
        if (sameText && this.rerender(existing)) continue;

        this.invalidate(existing);
      }

      const record = this.createRecord(target);
      // 命中已译原文时单元已经就地渲染完成，不需要再提交请求。
      if (record && record.phase === 'pending') fresh.push(record);
    }

    for (const [element, record] of [...this.elementRecords]) {
      if (seen.has(element)) continue;

      if (!fullScan) {
        // 增量重扫只处理被改动过的子树与已经从文档移除的单元，
        // 不能把页面其他位置的译文误判为“消失”。
        if (!record.element.isConnected) {
          this.invalidate(record);
          continue;
        }
        if (touched?.has(record.element)) {
          if (record.kind === 'interface' && record.phase === 'translated' && this.renderingIntact(record)) {
            continue;
          }
          if (this.keepsRendering(record)) continue;
          this.invalidate(record);
        }
        continue;
      }

      // 整页重扫：界面文本被替换成译文后不再是扫描目标（译文里可能没有英文单词）；
      // 只要译文仍在，就继续保持，否则每次重扫都会还原再翻译，页面一直闪。
      if (record.kind === 'interface' && record.phase === 'translated' && this.renderingIntact(record)) continue;
      // 正文同理：扫描不再把元素当目标的原因会随我们自己插入的译文块变化，
      // 只要原文没变、译文还在页面上、原文仍然可见，就继续用它。
      if (this.keepsRendering(record)) continue;
      this.invalidate(record);
    }

    this.dispatch(fresh);
    if (!this.inRevealPass && this.revealCandidates.size > 0) {
      // 站点新插入的内容同样可能要等可见性变化，重扫之后重新开始计数。
      this.revealPasses = 0;
      this.scheduleRevealRecheck(this.revealRecheckMs());
    }
  }

  /**
   * 记住此刻不可见的候选元素。
   *
   * 折叠面板、淡入动画和懒加载容器里的正文在扫描时读不到可见文字；
   * 站点之后只改 CSS 就把它显示出来，不会产生 DOM 变动，
   * 因此必须自己重查一遍，否则这些正文会一直保持英文。
   */
  private deferRevealCandidate(element: HTMLElement): void {
    if (this.closed || this.elementRecords.has(element)) return;
    if (this.revealCandidates.size >= REVEAL_ELEMENT_LIMIT) return;
    this.revealCandidates.add(element);
  }

  private scheduleRevealRecheck(delayMs: number): void {
    if (this.closed || this.revealCandidates.size === 0) return;

    // 已经排好一次更早的重查就不用重排；动画结束、展开这类高信号事件可以把兜底重查提前。
    const dueAt = performance.now() + delayMs;
    if (this.revealTimer !== null) {
      if (this.revealRecheckDueAt <= dueAt) return;
      clearTimeout(this.revealTimer);
      this.revealTimer = null;
    }

    this.revealRecheckDueAt = dueAt;
    this.revealTimer = setTimeout(() => {
      this.revealTimer = null;
      this.runRevealRecheck();
    }, delayMs);
  }

  private runRevealRecheck(): void {
    if (this.closed || this.revealCandidates.size === 0) return;

    // 用户正在滚动时不在滚动帧里做样式计算，等滚动告一段落再查。
    if (performance.now() - this.lastScrollAt < 140) {
      this.scheduleRevealRecheck(this.revealRecheckMs());
      return;
    }

    const pending = [...this.revealCandidates].filter((element) => element.isConnected);
    this.revealCandidates.clear();
    if (pending.length === 0) return;

    // 只重扫这些元素本身：已经可见的会建立翻译单元，仍然不可见的会重新进入等待集合。
    this.inRevealPass = true;
    try {
      this.reconcileScan(pending);
    } finally {
      this.inRevealPass = false;
    }
    this.emit();

    if (this.closed || this.revealCandidates.size === 0) {
      this.revealPasses = 0;
      return;
    }
    this.revealPasses += 1;
    if (this.revealPasses < REVEAL_RECHECK_PASSES) this.scheduleRevealRecheck(this.revealRecheckMs());
  }

  private clearRevealCandidates(): void {
    this.revealCandidates.clear();
    this.revealPasses = 0;
    this.inRevealPass = false;
    this.revealRecheckDueAt = 0;
    if (this.revealTimer !== null) {
      clearTimeout(this.revealTimer);
      this.revealTimer = null;
    }
  }

  private revealRecheckMs(): number {
    return this.source.revealRecheckMs ?? REVEAL_RECHECK_MS;
  }

  private createRecord(target: TranslatableTarget): UnitRecord | null {
    if (classifyText(target.text) !== 'english') return null;

    const record: UnitRecord = {
      id: createUnitId(),
      kind: target.kind,
      element: target.element,
      originalText: target.text,
      fingerprint: target.fingerprint,
      formats: target.formats,
      phase: 'pending',
    };

    this.registry.set(record.id, record);
    this.elementRecords.set(target.element, record);

    // 站点重建了同一段内容（框架重渲染、列表刷新）：直接用本会话已有的译文重渲染，
    // 既不再排一次请求，也不让这一段在「英文—译文」之间反复跳。
    const finished = this.finishedTranslations.get(target.fingerprint);
    if (finished) this.applyFinishedTranslation(record, finished);
    return record;
  }

  /** 用已有译文就地重渲染一个新单元；渲染失败时退回正常请求流程。 */
  private applyFinishedTranslation(record: UnitRecord, finished: FinishedTranslation): void {
    const rendered = finished.unchanged
      ? renderUnchanged(record.element)
      : this.renderRecord(record, finished.text);
    if (!rendered) return;

    record.translatedText = finished.text;
    record.unchanged = finished.unchanged;
    record.phase = 'translated';
    record.rendered = rendered;
  }

  private invalidate(record: UnitRecord): void {
    // 还原译文同样是我们对 DOM 的写入，必须标记，否则会被当成站点变动再次触发扫描。
    this.runOwnMutation(() => record.rendered?.restore());
    record.rendered = undefined;
    record.requestId = undefined;
    this.pendingRenders.delete(record.id);
    this.registry.delete(record.id);
    if (this.elementRecords.get(record.element) === record) this.elementRecords.delete(record.element);
  }

  private renderingIntact(record: UnitRecord): boolean {
    if (!record.element.isConnected) return false;
    return record.rendered?.isIntact() ?? false;
  }

  /**
   * 这个正文单元的译文是否仍然正确、可以留在页面上。
   *
   * 扫描不再把元素当作目标的原因很多（可见性、排版判定、结构启发式），其中一部分会
   * 随插件自己写进去的译文块变化。原文没变、译文仍在、原文仍然可见时把译文拆掉再
   * 请求一次，只会让同一段在页面上反复出现又消失；只有原文变了、译文被移走或元素
   * 本身消失时才需要重建单元。
   */
  private keepsRendering(record: UnitRecord): boolean {
    if (record.kind !== 'body' || record.phase !== 'translated') return false;
    if (!record.element.isConnected || !this.renderingIntact(record)) return false;

    const cache = new StyleCache(this.doc);
    try {
      if (isHiddenElement(record.element, cache)) return false;
      if (!isBodyTargetLayoutSafe(record.element, cache)) return false;

      const payload = buildInlinePayload(record.element, cache);
      if (!payload) return false;
      return fingerprintText(expandOpaqueMarkers(payload.text, payload.formats)) === record.fingerprint;
    } catch {
      return false;
    }
  }

  /** 原文未变但译文被站点移除：直接用已有译文重渲染，不重新请求。 */
  private rerender(record: UnitRecord): boolean {
    if (!record.translatedText) return false;
    const rendered = record.unchanged
      ? renderUnchanged(record.element)
      : this.renderRecord(record, record.translatedText);
    if (!rendered) return false;
    record.rendered = rendered;
    this.emit();
    return true;
  }

  private dispatch(records: UnitRecord[]): void {
    if (this.closed || !this.profileId || records.length === 0) return;

    const bodyElements = new Set(
      [...this.registry.values()].filter((record) => record.kind === 'body').map((record) => record.element),
    );

    for (const batch of splitIntoBatches(
      records,
      this.source.batchUnitLimit ?? DEFAULT_BATCH_UNIT_LIMIT,
      this.source.batchCharLimit ?? DEFAULT_BATCH_CHAR_LIMIT,
    )) {
      const requestId = createRequestId();
      for (const record of batch) {
        record.phase = 'translating';
        record.requestId = requestId;
      }

      const request: StartTranslationRequest = {
        sessionId: this.sessionId,
        requestId,
        profileId: this.profileId,
        units: batch.map(toTranslationUnit),
        context: this.contextFor(batch, bodyElements),
      };

      void this.consume(request, batch);
    }

    this.emit();
  }

  private contextFor(batch: UnitRecord[], bodyElements: ReadonlySet<Element>): TranslationContext | undefined {
    const bodyUnit = batch.find((record) => record.kind === 'body');
    if (!bodyUnit) return undefined;
    return buildTranslationContext(this.doc, bodyUnit.element, bodyElements);
  }

  private async consume(request: StartTranslationRequest, batch: UnitRecord[]): Promise<void> {
    try {
      for await (const event of this.engine.translate(request)) {
        this.handleEvent(request, event);
      }
    } catch (error) {
      this.failBatch(batch, sanitizeError(error));
    } finally {
      if (!this.closed) {
        this.failBatch(batch, {
          code: 'response-invalid',
          message: '翻译服务未返回该段落的译文。',
          retryable: true,
        });
        this.emit();
      }
    }
  }

  private failBatch(batch: UnitRecord[], error: SanitizedTranslationError): void {
    for (const record of batch) {
      if (this.registry.get(record.id) !== record) continue;
      if (record.phase !== 'translating') continue;
      // 已经拿到译文、等待分帧写入 DOM 的单元不是失败单元。
      if (record.translatedText !== undefined) continue;
      this.failRecord(record, error);
    }
  }

  private handleEvent(request: StartTranslationRequest, event: TranslationEvent): void {
    if (this.closed) return;
    if (event.sessionId !== request.sessionId || event.requestId !== request.requestId) return;
    if (event.type === 'request-completed') return;

    const record = this.registry.get(event.unitId);
    if (!record) return;
    if (record.requestId !== request.requestId) return;
    if (record.phase !== 'translating') return;
    // 第一份成功结果已经进入待渲染队列：重复事件不能覆盖它。
    if (record.translatedText !== undefined) return;

    if (event.type === 'unit-failed') {
      this.failRecord(record, event.error);
      return;
    }

    const translated = typeof event.text === 'string' ? event.text.trim() : '';
    if (!translated) {
      this.failRecord(record, {
        code: 'response-invalid',
        message: '翻译服务返回了空译文。',
        retryable: true,
      });
      return;
    }

    // 模型原样返回（文件名、标识符等）时不再插入一份重复内容。
    const unchanged =
      normalizeText(formatPlainText(translated, record.formats)) ===
      normalizeText(formatPlainText(record.originalText, record.formats));

    record.translatedText = translated;
    this.pendingRenders.set(record.id, { record, translatedText: translated, unchanged });
    this.scheduleRenderFlush();
  }

  /**
   * 翻译请求可能一次返回几十上百段。逐段同步插入会让主线程连续布局几百次，
   * 用户滚动时就会明显卡住；这里分帧、限量写入，让浏览器有机会处理滚动和输入。
   */
  private scheduleRenderFlush(): void {
    if (this.closed || this.renderTimer !== null) return;
    const sinceScroll = performance.now() - this.lastScrollAt;
    this.renderTimer = setTimeout(() => {
      this.renderTimer = null;
      // 用户刚开始滚动时，把这一批 DOM 写入再让出一帧，避免和滚动抢主线程。
      if (performance.now() - this.lastScrollAt < 100) {
        this.scheduleRenderFlush();
        return;
      }
      this.flushRenderQueue();
    }, sinceScroll < 120 ? 80 : 0);
  }

  private flushRenderQueue(): void {
    if (this.closed) {
      this.clearPendingRenders();
      return;
    }

    const pending = [...this.pendingRenders.values()];
    const body = pending.filter((item) => item.record.kind === 'body').slice(0, BODY_RENDER_BATCH);
    const interfaceItems = pending
      .filter((item) => item.record.kind === 'interface')
      .slice(0, INTERFACE_RENDER_BATCH);

    for (const item of [...body, ...interfaceItems]) {
      this.pendingRenders.delete(item.record.id);
      if (this.registry.get(item.record.id) !== item.record) continue;
      if (item.record.phase !== 'translating') continue;

      const rendered = item.unchanged
        ? renderUnchanged(item.record.element)
        : this.renderRecord(item.record, item.translatedText);

      if (!rendered) {
        this.failRecord(item.record, {
          code: 'response-invalid',
          message: '译文无法渲染到当前页面。',
          retryable: true,
        });
        continue;
      }

      item.record.translatedText = item.translatedText;
      item.record.unchanged = item.unchanged;
      item.record.phase = 'translated';
      item.record.rendered = rendered;
      this.finishedTranslations.set(item.record.fingerprint, {
        text: item.translatedText,
        unchanged: item.unchanged,
      });
    }

    this.emit();
    if (this.pendingRenders.size > 0) this.scheduleRenderFlush();
  }

  private clearPendingRenders(): void {
    this.pendingRenders.clear();
    if (this.renderTimer !== null) {
      clearTimeout(this.renderTimer);
      this.renderTimer = null;
    }
  }

  private renderRecord(record: UnitRecord, translatedText: string): RenderedTranslation | null {
    return this.runOwnMutation(() => {
      try {
        return record.kind === 'body'
          ? renderBodyTranslation(this.doc, record.element, translatedText, record.formats, record.id)
          : renderInterfaceTranslation(
              this.doc,
              record.element,
              translatedText,
              record.formats,
              record.originalText,
            );
      } catch {
        return null;
      }
    });
  }

  private failRecord(record: UnitRecord, error: SanitizedTranslationError): void {
    this.pendingRenders.delete(record.id);
    record.phase = 'failed';
    record.error = error;
    record.requestId = undefined;
    record.translatedText = undefined;
    record.unchanged = undefined;

    this.runOwnMutation(() => {
      record.rendered?.restore();
      record.rendered =
        record.kind === 'body'
          ? (renderFailureMarker(this.doc, record.element, record.id, () => this.retryUnit(record.id)) ?? undefined)
          : undefined;
    });

    this.emit();
  }

  /**
   * 标记插件自身正在写 DOM。MutationObserver 回调是微任务，会先于这里排队的
   * 微任务执行，因此同步写入产生的 DOM 变化不会触发自我翻译。
   */
  private runOwnMutation<T>(action: () => T): T {
    this.mutating += 1;
    try {
      return action();
    } finally {
      queueMicrotask(() => {
        this.mutating = Math.max(0, this.mutating - 1);
      });
    }
  }

  private observe(): void {
    if (this.source.observeMutations === false) return;
    const target = this.doc.body;
    if (!target) return;

    this.observer = new MutationObserver((records) => this.onMutations(records));
    this.observer.observe(target, { childList: true, subtree: true, characterData: true });

    // 滚动时不要抢主线程做整页重扫；记录时间，把重扫推迟到滚动告一段落。
    this.doc.defaultView?.addEventListener('scroll', this.onScroll, { passive: true, capture: true });
  }

  /**
   * 监听不会产生可靠 DOM 变动的「内容出现」信号：淡入动画结束、折叠面板展开、文档加载完成。
   * 这些变化都只改 CSS 或加载时序，MutationObserver 看不到。
   */
  private listenForReveals(): void {
    // 淡入动画和站点展开折叠面板只改 CSS，不会有 DOM 变动可监听。
    this.doc.addEventListener('transitionend', this.onReveal, true);
    this.doc.addEventListener('animationend', this.onReveal, true);
    // 页面加载完成后补扫一次首屏扫描可能错过的正文。
    this.doc.defaultView?.addEventListener('load', this.onLoad);
  }

  private scheduleSettleRescans(): void {
    for (const delay of SETTLE_RESCAN_DELAYS_MS) {
      this.settleTimers.push(
        setTimeout(() => {
          if (this.closed) return;
          this.fullRescan = true;
          this.scheduleReconcile();
        }, delay),
      );
    }
  }

  private stopObserving(): void {
    this.observer?.disconnect();
    this.observer = null;
    this.doc.defaultView?.removeEventListener('scroll', this.onScroll, { capture: true });
    this.doc.defaultView?.removeEventListener('load', this.onLoad);
    this.doc.removeEventListener('transitionend', this.onReveal, true);
    this.doc.removeEventListener('animationend', this.onReveal, true);
    this.clearRevealCandidates();
    for (const timer of this.settleTimers) clearTimeout(timer);
    this.settleTimers.length = 0;
    if (this.reconcileTimer !== null) {
      clearTimeout(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    if (this.reconcileIdle !== null) {
      this.doc.defaultView?.cancelIdleCallback(this.reconcileIdle);
      this.reconcileIdle = null;
    }
    this.pendingRoots.clear();
    this.touchedElements.clear();
    this.fullRescan = false;
  }

  private onMutations(records: MutationRecord[]): void {
    if (this.closed) return;

    let changed = false;
    for (const record of records) {
      if (isOwnMutation(record)) continue;

      // 站点把译文块删掉了：需要整页重扫，才能根据已有译文重新渲染。
      if (record.type === 'childList' && Array.from(record.removedNodes).some(isOwnNode)) {
        // 我们正在写 DOM 时，这类移除多半是自己的恢复动作。
        if (this.mutating > 0) continue;
        this.fullRescan = true;
        changed = true;
        continue;
      }

      // 我们刚改过的元素上的变动是自己的动作；同批次的其它变动仍来自站点，
      // 不能整批丢掉，否则站点在这期间新增的正文永远不会被翻译。
      if (this.mutating > 0 && this.isOwnWriteTarget(record)) continue;

      changed = true;

      if (record.type === 'characterData') {
        this.addMutationRoot(record.target);
        continue;
      }

      this.addMutationRoot(record.target);
      for (const added of Array.from(record.addedNodes)) this.addMutationRoot(added);
    }

    if (changed) {
      this.revealPasses = 0;
      this.scheduleReconcile();
    }
  }

  private isOwnWriteTarget(record: MutationRecord): boolean {
    const target = record.target;
    const element = target.nodeType === Node.ELEMENT_NODE ? (target as Element) : target.parentElement;
    return element !== null && this.trackedAncestor(element) !== null;
  }

  private addMutationRoot(node: Node): void {
    const element = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
    if (!element || !element.isConnected) return;

    const tracked = this.trackedAncestor(element);
    if (tracked) this.touchedElements.add(tracked);

    const root = tracked ?? element;
    if (root === this.doc.body || root === this.doc.documentElement) {
      this.fullRescan = true;
      return;
    }
    this.pendingRoots.add(root);
    if (this.pendingRoots.size > 40) this.fullRescan = true;
  }

  private trackedAncestor(element: Element): Element | null {
    for (let current: Element | null = element; current; current = current.parentElement) {
      if (this.elementRecords.has(current)) return current;
    }
    return null;
  }

  private scheduleReconcile(): void {
    if (this.reconcileTimer !== null || this.reconcileIdle !== null) return;
    this.reconcileTimer = setTimeout(() => {
      this.reconcileTimer = null;
      this.runReconcileWhenIdle();
    }, this.source.mutationDebounceMs ?? DEFAULT_MUTATION_DEBOUNCE_MS);
  }

  private runReconcileWhenIdle(): void {
    if (this.closed) return;

    // 用户正在滚动时，宁可晚一点再扫，也不要在滚动帧里做整页 getComputedStyle。
    if (performance.now() - this.lastScrollAt < 140) {
      this.reconcileTimer = setTimeout(() => {
        this.reconcileTimer = null;
        this.runReconcileWhenIdle();
      }, 120);
      return;
    }

    const run = (): void => {
      this.reconcileIdle = null;
      if (this.closed) return;

      const full = this.fullRescan;
      const touched = new Set(this.touchedElements);
      const roots = this.pendingRoots.size > 0 ? [...this.pendingRoots] : [...touched];
      this.pendingRoots.clear();
      this.touchedElements.clear();
      this.fullRescan = false;

      if (!full && roots.length === 0) return;
      this.reconcileScan(full ? undefined : roots, touched);
      this.emit();
    };

    const view = this.doc.defaultView;
    if (view && typeof view.requestIdleCallback === 'function') {
      this.reconcileIdle = view.requestIdleCallback(run, { timeout: 1000 });
    } else {
      run();
    }
  }

  private emit(): void {
    const state = this.getState();
    for (const listener of [...this.listeners]) listener(state);
  }
}

function toTranslationUnit(record: UnitRecord): TranslationUnit {
  return { id: record.id, kind: record.kind, text: record.originalText };
}

function splitIntoBatches(records: UnitRecord[], unitLimit: number, charLimit: number): UnitRecord[][] {
  const batches: UnitRecord[][] = [];
  let current: UnitRecord[] = [];
  let characters = 0;

  for (const record of records) {
    const exceedsLimits = current.length >= unitLimit || characters + record.originalText.length > charLimit;
    if (current.length > 0 && exceedsLimits) {
      batches.push(current);
      current = [];
      characters = 0;
    }
    current.push(record);
    characters += record.originalText.length;
  }

  if (current.length > 0) batches.push(current);
  return batches;
}

/** 忽略插件自身插入译文、替换界面文本产生的 DOM 变化，避免自我触发。 */
function isOwnMutation(record: MutationRecord): boolean {
  const target = record.target;
  const element =
    target.nodeType === Node.ELEMENT_NODE ? (target as Element) : (target.parentElement as Element | null);
  if (element?.closest(`[${OWN_NODE_ATTRIBUTE}]`)) return true;

  if (record.type === 'childList' && record.addedNodes.length > 0) {
    return Array.from(record.addedNodes).every((node) => {
      if (node.nodeType === Node.ELEMENT_NODE) return (node as Element).hasAttribute(OWN_NODE_ATTRIBUTE);
      return node.parentElement ? node.parentElement.closest(`[${OWN_NODE_ATTRIBUTE}]`) !== null : false;
    });
  }

  return false;
}

function isOwnNode(node: Node): boolean {
  return node.nodeType === Node.ELEMENT_NODE && (node as Element).hasAttribute(OWN_NODE_ATTRIBUTE);
}
