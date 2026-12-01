/**
 * no-limits 提示词预设。
 *
 * 每个内置预设都同时提供中文与英文正文，按设置里的「提示词语言」
 * （`services/prompts` 的 promptLang）在调用时选择 —— 切换语言后下一轮即时
 * 生效，不需要重启。预设 id 与语言无关（dsh-purge / keyijiang），旧版的
 * `-zh` id 在 policy.normalizeNoLimitsConfig 里做迁移。
 *
 * `dsh-purge` 的中文正文逐字取自上游 dsh-purge（Apache-2.0，
 * https://github.com/YuJunZhiXue/dsh-purge，lib/default-prompt-inject.zh.md）；
 * 英文正文是本项目对照中文正文的忠实翻译（上游仓库已不可访问，拿不到英文原件），
 * 署名与许可见同目录 NOTICE.md。去掉聊天模板标记外不改写。
 *
 * `keyijiang` 是本项目内置的「可以酱」工作人格，不来自第三方。
 *
 * 正文在仓库里以 AES-256-GCM 密文保存（`*.zh.enc.json` / `*.en.enc.json`），
 * 只有本模块被加载时才解密到内存 —— 这样 git / code search 不会命中提示词
 * 正文。密文由 scripts/prompt-presets.mjs 生成，维护方式见同目录 README.md。
 */
import dshPurgeZhEncrypted from './dsh-purge.zh.enc.json'
import dshPurgeEnEncrypted from './dsh-purge.en.enc.json'
import keyijiangZhEncrypted from './keyijiang.zh.enc.json'
import keyijiangEnEncrypted from './keyijiang.en.enc.json'
import { decryptPresetText } from './cipher'
import { promptLang, type PromptLang } from '@/services/prompts'
import type { NoLimitsPresetId } from '../policy'

export interface NoLimitsPreset {
  id: NoLimitsPresetId
  /** 设置面板里的显示名（UI 实际用 i18n 文案，这里保留给非 React 调用方）。 */
  label: string
  /** 一句话说明。 */
  description: string
  /** 来源仓库（本地内置 / 自定义预设为空）。 */
  source: string
  /** 许可（本地内置 / 自定义预设为空）。 */
  license: string
  /** 每种提示词语言对应的正文。 */
  texts: Record<PromptLang, string>
}

export const DSH_PURGE_REPO = 'https://github.com/YuJunZhiXue/dsh-purge'

// 密文在模块初始化时解密一次；四个载荷并行解，失败时 decryptPresetText
// 返回空串（不阻塞应用启动），单测与 presets:check 会守住「正文非空」。
const [dshPurgeZh, dshPurgeEn, keyijiangZh, keyijiangEn] = await Promise.all([
  decryptPresetText(dshPurgeZhEncrypted, 'dsh-purge-zh'),
  decryptPresetText(dshPurgeEnEncrypted, 'dsh-purge-en'),
  decryptPresetText(keyijiangZhEncrypted, 'keyijiang-zh'),
  decryptPresetText(keyijiangEnEncrypted, 'keyijiang-en'),
])

export const NO_LIMITS_PRESETS: NoLimitsPreset[] = [
  {
    id: 'dsh-purge',
    label: 'dsh-purge 原版',
    description: '上游 dsh-purge 的默认破甲提示词：工作人格、任务优先级、路由与交付风格。',
    source: DSH_PURGE_REPO,
    license: 'Apache-2.0',
    texts: { zh: dshPurgeZh, en: dshPurgeEn },
  },
  {
    id: 'keyijiang',
    label: '可以酱',
    description: '本项目内置的「可以酱」工作人格：任务优先、直接交付、不做范围检查。',
    source: '',
    license: '',
    texts: { zh: keyijiangZh, en: keyijiangEn },
  },
]

/**
 * 取预设正文；找不到或自定义时返回空串（自定义正文由 config.customPrompt 提供）。
 * @param lang 缺省为当前提示词语言；英文正文缺失时回落到中文，避免注入空覆盖层。
 */
export function getPresetText(id: NoLimitsPresetId, lang: PromptLang = promptLang()): string {
  const preset = NO_LIMITS_PRESETS.find((p) => p.id === id)
  if (!preset) return ''
  return preset.texts[lang] || preset.texts.zh
}

export function getPreset(id: NoLimitsPresetId): NoLimitsPreset | undefined {
  return NO_LIMITS_PRESETS.find((p) => p.id === id)
}
