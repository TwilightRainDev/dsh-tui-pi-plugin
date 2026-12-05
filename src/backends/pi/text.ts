/**
 * The PI backend's own copy. A backend writes its own user-facing strings (the
 * host dictionary is not readable from here); the mechanism is the shared one
 * in `src/backends/shared/localized-text.ts`, and the platform strings this
 * backend renders are spread in from their single source rather than copied.
 *
 * The language is read live from the host, installed by `detect()`/`open()`: a
 * `/lang` switch applies to the next string. Before either runs the fallback is
 * `zh`, the same last-resort default the host dictionary documents.
 */
import type { BackendLocale } from '../../agent/backend.js'
import { fillTemplate } from '../shared/localized-text.js'
import { pickPlatformText } from '../shared/platform-text.js'

const texts = {
  ...pickPlatformText(['doctor-unknown', 'rename-failed']),

  // ── Availability and lifetime ──
  'pi-not-installed': {
    zh: '未找到 pi：先安装它（npm i -g @earendil-works/pi-coding-agent），或用 DSH_TUI_PI_BIN 指定可执行文件',
    en: 'pi was not found: install it first (npm i -g @earendil-works/pi-coding-agent), or point DSH_TUI_PI_BIN at the executable',
  },
  'pi-open-failed': {
    zh: 'PI 会话没能打开：{{err}}',
    en: 'The PI session could not be opened: {{err}}',
  },
  'pi-session-closed': {
    zh: 'PI 会话已关闭',
    en: 'The PI session is closed',
  },
  'pi-process-exited': {
    zh: 'PI 进程退出了，会话无法继续',
    en: 'The PI process exited; this session cannot continue',
  },

  // ── Input ──
  'pi-message-refused': {
    zh: 'PI 没有接下这条消息：{{err}}',
    en: 'PI did not take this message: {{err}}',
  },
  'pi-tool-failed': {
    zh: '{{name}} 执行失败',
    en: '{{name}} failed',
  },

  // ── Background activity ──
  'pi-retry': {
    zh: '请求失败，PI 正在重试：{{message}}',
    en: 'The request failed; PI is retrying: {{message}}',
  },
  'pi-compaction-start': {
    zh: '上下文快满了，正在压缩',
    en: 'The context is nearly full; compacting',
  },
  'pi-compaction-done': {
    zh: '压缩完成',
    en: 'Compaction finished',
  },
  'pi-compaction-failed': {
    zh: '压缩没有成功：{{err}}',
    en: 'Compaction did not succeed: {{err}}',
  },
  'pi-stats-failed': {
    zh: '读不到上下文用量：{{err}}',
    en: 'Context usage could not be read: {{err}}',
  },
  'pi-no-detail': {
    zh: 'PI 没有说明原因',
    en: 'PI gave no reason',
  },
  'pi-stream-error': {
    zh: 'PI 报了错：{{err}}',
    en: 'PI reported an error: {{err}}',
  },

  // ── Sessions ──
  'pi-session-missing': {
    zh: '找不到这个 PI 会话：{{id}}',
    en: 'That PI session is gone: {{id}}',
  },
  'pi-fork-unsaved': {
    zh: '这个会话还没落盘，先发一条消息再分叉',
    en: 'This session has not been saved yet; send a message before forking',
  },
  'pi-fork-cancelled': {
    zh: '分叉没有完成',
    en: 'The fork did not go through',
  },

  // ── Controls ──
  'pi-model-refused': {
    zh: 'PI 没有换成这个模型：{{err}}',
    en: 'PI did not switch to that model: {{err}}',
  },
  'pi-effort-refused': {
    zh: 'PI 没有换成这个思考等级：{{err}}',
    en: 'PI did not take that thinking level: {{err}}',
  },
  'pi-compact-refused': {
    zh: '压缩没有完成：{{err}}',
    en: 'Compaction did not run: {{err}}',
  },
  'pi-rewind-files-unsupported': {
    zh: 'PI 只能回退对话，回退文件做不到',
    en: 'PI can rewind the conversation only; restoring files is not supported',
  },

  // ── Images ──
  'pi-image-unreadable': {
    zh: '读不到这张图（{{name}}）：{{err}}',
    en: 'That image could not be read ({{name}}): {{err}}',
  },
  'pi-image-type': {
    zh: 'PI 不收这种图片格式：{{type}}',
    en: 'PI does not take that image type: {{type}}',
  },
  'pi-image-gone': {
    zh: '图片块还在，但它的内容已经不在了，这条消息没发出去',
    en: 'An image block is still in the message but its bytes are gone; the message was not sent',
  },
  'pi-image-too-many': {
    zh: '一次最多发 {{max}} 张图',
    en: 'At most {{max}} images per message',
  },
  'pi-image-too-large': {
    zh: '这张图太大（{{bytes}} 字节，上限 {{max}}）',
    en: 'That image is too large ({{bytes}} bytes, limit {{max}})',
  },
  'pi-image-total-too-large': {
    zh: '这些图加起来太大（{{bytes}} 字节，上限 {{max}}）',
    en: 'Those images add up to too much ({{bytes}} bytes, limit {{max}})',
  },

  // ── Doctor ──
  'pi-doctor-version': {
    zh: 'PI: {{path}} · 版本 {{version}}',
    en: 'PI: {{path}} · version {{version}}',
  },
  'pi-doctor-drift': {
    zh: 'PI {{version}} 没跟这一版 dsh-tui 一起验过（验过的是 {{validated}}），继续用',
    en: 'PI {{version}} was not validated with this dsh-tui (validated: {{validated}}), continuing',
  },
  'pi-doctor-session': {
    zh: 'PI 会话文件：{{file}}',
    en: 'PI session file: {{file}}',
  },
  'pi-doctor-storage': {
    zh: 'PI 会话目录：{{root}}（来源：{{source}}）',
    en: 'PI session directory: {{root}} (from {{source}})',
  },
  'pi-doctor-model': {
    zh: '模型 {{model}} · 思考等级 {{effort}}',
    en: 'Model {{model}} · thinking level {{effort}}',
  },
} as const

/** The whole dictionary, for the i18n gate that audits backend text. */
export const piTexts = texts

export type PiTextKey = keyof typeof texts
type PiTextParams = Readonly<Record<string, string | number>>

let localeSource = (): BackendLocale => 'zh'

/** Point this backend at the host's live language (`host.locale`). */
export function installPiLocale(source: () => BackendLocale): void {
  localeSource = source
}

/** One string of this backend in the active language. */
export function piText(key: PiTextKey, params: PiTextParams = {}): string {
  return fillTemplate(texts[key][localeSource()], params)
}
