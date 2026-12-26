/**
 * Browser half of @local/strip-time-context: one Settings page that edits the
 * plugin's live Config fields through DSH's shared configForms service.
 *
 * The page is a `settings.section` contribution, so it appears in the Settings
 * navigation as its own page. It renders with plain React elements and theme
 * tokens only; it never imports a Harness Client package.
 */

window.__ModuleLoader__.load({
  id: '@local/strip-time-context',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'settings.stripTimeContext'
    const PAGE_ID = 'strip-time-context'
    /** Settings namespace = profile entry id of this plugin. */
    const SETTINGS_NS = 'strip-time-context'

    const zh = {
      nav: '请求调节',
      title: '请求调节',
      intro: '管理中断恢复、工具严格模式、时间提示、系统代理和 pi-ai 图片预算。',
      resumeTitle: '扩展继续生成',
      retryAction: '恢复中断的生成',
      retryWarning: '工具结果未知，请先核实操作是否完成。',
      retryCancel: '取消',
      retryConfirm: '已核实，继续',
      retryUnsaved: '已开始恢复，但未确认保存，请勿重复操作。',
      retryFailed: '未能确认恢复，请检查会话后重试',
      resumeDescription: '原生未提供继续按钮时，为可恢复的中断显示 ▶。点击后忽略未完成的回复，保留工具结果，不发送“继续”指令。',
      strictTitle: '关闭工具严格模式（Responses）',
      strictDescription: '开启时，标准 OpenAI Responses 路由为普通函数工具显式发送 strict: false，避免上游自动将可选参数设为必填。关闭后沿用路由原设置。',
      stripTitle: '过滤时间提示',
      stripDescription: '开启后不再把 DSH 自动注入的 time-context 时间提醒发给模型。修改立即生效，仅影响之后的步骤。',
      proxyTitle: '跟随 Windows 系统代理',
      proxyDescription: '开启后读取系统的代理开关与代理服务器：系统代理打开时，DSH 自动通过同一代理访问网络；系统代理关闭时，DSH 自动改为直连；再次打开后自动恢复走代理，无需重启 DSH。',
      proxyHint: '每 2 秒检查一次。仅跟随 Windows 手动代理设置（ProxyEnable / ProxyServer）；仅配置 PAC 脚本或 SOCKS 代理时不生效，会保持直连。',
      imageTitle: '图片预算（pi-ai 路由）',
      imageDescription: '为所有 pi-ai 路由临时收紧或放宽图片处理预算。留空表示继承原生设置；修改只影响之后的请求，不会改写各路由保存的配置。',
      imageScope: '仅作用于 pi-ai 适配器（如经 pi-ai 配置的 OpenAI Responses、Anthropic 等路由）。DeepSeek API / DeepSeek Account 使用另一套 Messages 适配器，不在此设置范围内。',
      imageTotalLabel: '单请求图片总预算',
      imageTotalHint: '所有图片的 Base64 总量上限；留空继承路由设置（常见默认 20 MiB）。',
      imageTotalPlaceholder: '留空继承路由设置',
      imageCountLabel: '最多保留的图片次数',
      imageCountHint: '重复出现的同一张图片也分别计数；留空继承路由设置（常见默认 50）。',
      imageCountPlaceholder: '留空继承路由设置',
      imageDimensionLabel: '单张图片最大边长',
      imageDimensionHint: '长边像素上限；留空继承模型元数据。',
      imageDimensionPlaceholder: '留空继承模型元数据',
      imageUnitMiB: 'MiB',
      imageUnitPx: 'px',
      imageUnitTimes: '次',
      imageInherited: '继承值',
      imageSave: '保存图片预算',
      imageResetNative: '恢复原生',
      imageSaving: '保存中…',
      imageSaved: '已保存，之后的请求生效',
      imageNativeSaved: '已恢复原生图片预算',
      imageNoChanges: '没有需要保存的更改',
      imageInvalidMiB: '请输入大于等于 0.001 的 MiB 数值，或留空继承。',
      imageInvalidInteger: '请输入正整数，或留空继承。',
      imageLowHint: '降低预算可能让图片更小或更早卸载旧图，小字也可能更模糊；已卸载的历史图片不会因为调高预算而自动恢复。',
      writeFailed: '保存失败，设置未改变',
      loading: '正在读取设置…',
      readOnly: '当前配置不可写',
      unavailable: '设置暂时不可用',
    }

    const en = {
      nav: 'Request Tweaks',
      title: 'Request Tweaks',
      intro: 'Manage continuation, tool strictness, time reminders, the Windows proxy and pi-ai image budgets.',
      resumeTitle: 'Extend continuation',
      retryAction: 'Resume interrupted generation',
      retryWarning: 'Tool outcome unknown. Check whether the operation completed first.',
      retryCancel: 'Cancel',
      retryConfirm: 'Verified, resume',
      retryUnsaved: 'Resume started but saving is unconfirmed. Do not repeat.',
      retryFailed: 'Could not confirm resumption. Check the session before retrying.',
      resumeDescription: 'Show ▶ for recoverable interruptions without a native action. Discard unfinished output, retain tool results and resume without a new instruction.',
      strictTitle: 'Disable strict tool mode (Responses)',
      strictDescription: 'Send strict: false for regular function tools on standard OpenAI Responses routes to keep optional arguments optional. Turn off to inherit route settings.',
      stripTitle: 'Filter time reminders',
      stripDescription: 'When on, the time-context reminder DSH injects automatically is no longer sent to the model. Takes effect immediately for later steps.',
      proxyTitle: 'Follow the Windows system proxy',
      proxyDescription: 'When on, reads the system proxy switch and server: DSH uses the same proxy while the system proxy is on, connects directly while it is off, and switches back automatically when it is turned on again. No restart needed.',
      proxyHint: 'Checked every 2 seconds. Follows the Windows manual proxy setting (ProxyEnable / ProxyServer); PAC-only scripts and SOCKS-only proxies are not supported and stay direct.',
      imageTitle: 'Image budget (pi-ai routes)',
      imageDescription: 'Temporarily tighten or relax image handling budgets for all pi-ai routes. Leave a field empty to inherit the native setting; changes affect later requests only and do not rewrite each route\'s saved configuration.',
      imageScope: 'Applies only to pi-ai adapters (such as OpenAI Responses or Anthropic routes configured through pi-ai). DeepSeek API / DeepSeek Account use a separate Messages adapter and are outside this setting.',
      imageTotalLabel: 'Total image budget per request',
      imageTotalHint: 'Combined Base64 payload limit for all images; leave empty to inherit the route setting (common default 20 MiB).',
      imageTotalPlaceholder: 'Empty inherits route setting',
      imageCountLabel: 'Maximum retained image occurrences',
      imageCountHint: 'A repeated image counts once per occurrence; leave empty to inherit the route setting (common default 50).',
      imageCountPlaceholder: 'Empty inherits route setting',
      imageDimensionLabel: 'Maximum image edge',
      imageDimensionHint: 'Long-edge pixel limit; leave empty to inherit model metadata.',
      imageDimensionPlaceholder: 'Empty inherits model metadata',
      imageUnitMiB: 'MiB',
      imageUnitPx: 'px',
      imageUnitTimes: 'times',
      imageInherited: 'Inherited',
      imageSave: 'Save image budget',
      imageResetNative: 'Restore native',
      imageSaving: 'Saving…',
      imageSaved: 'Saved; applies to later requests',
      imageNativeSaved: 'Native image budgets restored',
      imageNoChanges: 'No changes to save',
      imageInvalidMiB: 'Enter a MiB value of at least 0.001, or leave empty to inherit.',
      imageInvalidInteger: 'Enter a positive integer, or leave empty to inherit.',
      imageLowHint: 'Lower budgets can make images smaller or offload older ones sooner, and small text may become blurrier. Offloaded history does not come back when you raise the budget again.',
      writeFailed: 'Could not save; the setting is unchanged',
      loading: 'Reading settings…',
      readOnly: 'This configuration is read-only',
      unavailable: 'Settings are unavailable',
    }

    const styles = {
      page: {
        display: 'flex', flexDirection: 'column', gap: '14px', padding: '4px 0 24px',
        color: 'var(--dsw-alias-label-primary, inherit)', maxWidth: '720px',
      },
      heading: { margin: 0, fontSize: '20px', lineHeight: '28px', fontWeight: 600 },
      intro: { margin: '6px 0 0', fontSize: '13px', lineHeight: '20px', color: 'var(--dsw-alias-label-secondary, rgba(127,127,127,0.85))' },
      card: {
        border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.2))', borderRadius: '12px',
        padding: '16px 18px', background: 'var(--dsw-alias-bg-layer-1, transparent)',
        display: 'flex', flexDirection: 'column', gap: '10px',
      },
      row: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '24px' },
      title: { fontSize: '14px', lineHeight: '20px', fontWeight: 600 },
      description: { marginTop: '4px', fontSize: '12.5px', lineHeight: '19px', color: 'var(--dsw-alias-label-secondary, rgba(127,127,127,0.85))' },
      hint: { fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-secondary, rgba(127,127,127,0.85))' },
      notice: { fontSize: '12.5px', lineHeight: '18px', color: 'var(--dsw-alias-label-secondary, rgba(127,127,127,0.85))' },
      error: { fontSize: '12.5px', lineHeight: '18px', color: 'var(--dsw-alias-state-error-primary, #c0392b)' },
      success: { fontSize: '12.5px', lineHeight: '18px', color: 'var(--dsw-alias-state-success-primary, #2e7d32)' },
      field: { display: 'flex', flexDirection: 'column', gap: '4px' },
      fieldRow: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '16px' },
      fieldLabel: { fontSize: '13px', lineHeight: '20px', fontWeight: 500 },
      input: {
        boxSizing: 'border-box', width: '132px', padding: '5px 8px', fontSize: '13px', lineHeight: '20px',
        color: 'inherit', background: 'transparent', border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))',
        borderRadius: '6px', textAlign: 'right',
      },
      unit: { fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-secondary, rgba(127,127,127,0.85))' },
      actions: { display: 'flex', alignItems: 'center', gap: '10px', marginTop: '2px' },
      button: {
        padding: '6px 12px', fontSize: '13px', lineHeight: '20px', fontWeight: 500, border: 0, borderRadius: '6px',
        background: 'var(--dsw-alias-brand-primary, #2f6fed)', color: 'var(--dsw-alias-label-primary-foreground, #ffffff)',
        cursor: 'pointer',
      },
      secondaryButton: {
        padding: '5px 11px', fontSize: '13px', lineHeight: '20px', fontWeight: 500, borderRadius: '6px',
        border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))',
        background: 'transparent', color: 'inherit', cursor: 'pointer',
      },
      fields: { display: 'flex', flexDirection: 'column', gap: '12px' },
    }

    function Toggle({ checked, disabled, label, onChange }) {
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': checked,
        'aria-label': label,
        disabled,
        onClick: () => { if (!disabled) onChange(!checked) },
        style: {
          boxSizing: 'border-box', position: 'relative', flex: '0 0 auto', width: '36px', height: '20px',
          padding: '2px', border: 0, borderRadius: '999px',
          background: checked ? 'var(--dsw-alias-brand-primary, #2f6fed)' : 'var(--dsw-alias-border-l3, rgba(127,127,127,0.35))',
          cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.5 : 1,
        },
      }, h('span', {
        style: {
          display: 'block', width: '16px', height: '16px', borderRadius: '50%',
          background: checked
            ? 'var(--dsw-alias-label-primary-foreground, #ffffff)'
            : 'var(--dsw-alias-switch-thumb, var(--dsw-alias-label-primary-foreground, #ffffff))',
          transform: checked ? 'translateX(16px)' : 'none', transition: 'transform 120ms ease',
        },
      }))
    }

    function SettingsPage(props) {
      const { useSettings, setField, mutate, t } = props
      const snapshot = useSettings((value) => value)
      const value = snapshot?.value
      const ready = snapshot?.status === 'ready' && value !== undefined && snapshot.writable === true
      const [busyField, setBusyField] = React.useState(null)
      const [failed, setFailed] = React.useState(false)
      const imageFields = ['imageBudgetMiB', 'imageMaxImages', 'imageMaxDimension']
      const userValues = imageFields.map((field) => {
        const current = snapshot?.user?.[field]
        return typeof current === 'number' ? String(current) : ''
      })
      const userSignature = userValues.join('|')
      const [drafts, setDrafts] = React.useState(() => ({
        imageBudgetMiB: userValues[0], imageMaxImages: userValues[1], imageMaxDimension: userValues[2],
      }))
      const [imageBusy, setImageBusy] = React.useState(false)
      const [imageMessage, setImageMessage] = React.useState(null)
      const [imageFailed, setImageFailed] = React.useState(false)
      const [imageTouched, setImageTouched] = React.useState(false)

      React.useEffect(() => {
        setDrafts({ imageBudgetMiB: userValues[0], imageMaxImages: userValues[1], imageMaxDimension: userValues[2] })
      }, [userSignature])

      const applyField = async (field, next) => {
        setBusyField(field)
        setFailed(false)
        let ok = false
        try {
          ok = await setField(field, next)
        } catch (_error) {
          // A transport failure leaves the accepted value in place; reported below.
        }
        setBusyField(null)
        if (!ok) setFailed(true)
      }

      const placeholderFor = (field, fallback) => {
        const inherited = snapshot?.base?.[field]
        return typeof inherited === 'number' ? `${t('imageInherited')} (${inherited})` : t(fallback)
      }

      const saveImageBudget = async () => {
        if (!ready || imageBusy) return
        const ops = []
        for (const field of imageFields) {
          const text = drafts[field].trim()
          const current = snapshot?.user?.[field]
          const hasOverride = typeof current === 'number'
          if (text === '') {
            if (hasOverride) ops.push({ op: 'unset', path: [field] })
            continue
          }
          const parsed = Number(text)
          if (field === 'imageBudgetMiB') {
            if (!/^\d+(?:\.\d+)?$/.test(text) || !Number.isFinite(parsed) || parsed < 0.001 || parsed > 8589934591) {
              setImageMessage('imageInvalidMiB'); setImageFailed(true); return
            }
          } else if (!/^\d+$/.test(text) || !Number.isSafeInteger(parsed) || parsed < 1) {
            setImageMessage('imageInvalidInteger'); setImageFailed(true); return
          }
          if (!hasOverride || current !== parsed) ops.push({ op: 'set', path: [field], value: parsed })
        }
        if (ops.length === 0) {
          setImageMessage('imageNoChanges'); setImageFailed(false); return
        }
        setImageBusy(true); setImageFailed(false); setImageMessage(null)
        setImageTouched(false)
        let ok = false
        try {
          ok = await mutate(ops)
        } catch (_error) {
          // A transport failure leaves the accepted value in place; reported below.
        }
        setImageBusy(false)
        if (ok) { setImageTouched(false); setImageMessage('imageSaved') }
        else { setImageTouched(true); setImageFailed(true); setImageMessage('writeFailed') }
      }

      const restoreNativeImages = async () => {
        if (!ready || imageBusy) return
        const previousDrafts = drafts
        setDrafts({ imageBudgetMiB: '', imageMaxImages: '', imageMaxDimension: '' })
        const ops = imageFields
          .filter((field) => typeof snapshot?.user?.[field] === 'number')
          .map((field) => ({ op: 'unset', path: [field] }))
        if (ops.length === 0) {
          setImageTouched(false)
          setImageMessage('imageNativeSaved')
          setImageFailed(false)
          return
        }
        setImageBusy(true); setImageFailed(false); setImageMessage(null)
        setImageTouched(false)
        let ok = false
        try {
          ok = await mutate(ops)
        } catch (_error) {
          // A transport failure leaves the accepted value in place; reported below.
        }
        setImageBusy(false)
        if (ok) { setImageTouched(false); setImageMessage('imageNativeSaved') }
        else { setDrafts(previousDrafts); setImageTouched(true); setImageFailed(true); setImageMessage('writeFailed') }
      }

      const imageInput = (field, label, hint, placeholder, unit, mode) => h('div', { style: styles.field },
        h('label', { style: styles.fieldLabel, htmlFor: `stc-${field}` }, t(label)),
        h('div', { style: styles.fieldRow },
          h('div', { style: styles.hint }, t(hint)),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px' } },
            h('input', {
              id: `stc-${field}`, type: 'text', inputMode: mode, autoComplete: 'off',
              'aria-label': t(label), value: drafts[field], placeholder: placeholderFor(field, placeholder),
              disabled: !ready || imageBusy, onChange: (event) => {
                setDrafts((current) => ({ ...current, [field]: event.target.value }))
                setImageTouched(true); setImageMessage(null); setImageFailed(false)
              },
              style: styles.input,
            }),
            h('span', { style: styles.unit }, t(unit)),
          ),
        ),
      )

      return h('div', { style: styles.page },
        h('div', null,
          h('h2', { style: styles.heading }, t('title')),
          h('p', { style: styles.intro }, t('intro')),
        ),
        snapshot?.status === 'loading' && h('p', { style: styles.notice, role: 'status' }, t('loading')),
        snapshot?.status === 'unavailable' && h('p', { style: styles.notice, role: 'status' }, t('unavailable')),
        snapshot?.status === 'ready' && snapshot.writable !== true && h('p', { style: styles.notice, role: 'status' }, t('readOnly')),
        h('section', { style: styles.card },
          h('div', { style: styles.row },
            h('div', null,
              h('div', { style: styles.title }, t('stripTitle')),
              h('div', { style: styles.description }, t('stripDescription')),
            ),
            h(Toggle, {
              checked: value?.stripTimeContext !== false,
              disabled: !ready || busyField !== null,
              label: t('stripTitle'),
              onChange: (next) => { void applyField('stripTimeContext', next) },
            }),
          ),
        ),
        h('section', { style: styles.card },
          h('div', { style: styles.row },
            h('div', null,
              h('div', { style: styles.title }, t('proxyTitle')),
              h('div', { style: styles.description }, t('proxyDescription')),
            ),
            h(Toggle, {
              checked: value?.proxyEnabled === true,
              disabled: !ready || busyField !== null,
              label: t('proxyTitle'),
              onChange: (next) => { void applyField('proxyEnabled', next) },
            }),
          ),
          h('div', { style: styles.hint }, t('proxyHint')),
        ),
        ...[['resumeEnabled', 'resume'], ['disableToolStrict', 'strict']].map(([field, key]) =>
          h('section', { key: field, style: styles.card },
            h('div', { style: styles.row },
              h('div', null,
                h('div', { style: styles.title }, t(`${key}Title`)),
                h('div', { style: styles.description }, t(`${key}Description`)),
              ),
              h(Toggle, {
                checked: value?.[field] !== false, disabled: !ready || busyField !== null,
                label: t(`${key}Title`), onChange: next => { void applyField(field, next) },
              }),
            ),
          )),
        h('section', { style: styles.card },
          h('div', null,
            h('div', { style: styles.title }, t('imageTitle')),
            h('div', { style: styles.description }, t('imageDescription')),
          ),
          h('div', { style: styles.hint }, t('imageScope')),
          h('div', { style: styles.fields },
            imageInput('imageBudgetMiB', 'imageTotalLabel', 'imageTotalHint', 'imageTotalPlaceholder', 'imageUnitMiB', 'decimal'),
            imageInput('imageMaxImages', 'imageCountLabel', 'imageCountHint', 'imageCountPlaceholder', 'imageUnitTimes', 'numeric'),
            imageInput('imageMaxDimension', 'imageDimensionLabel', 'imageDimensionHint', 'imageDimensionPlaceholder', 'imageUnitPx', 'numeric'),
          ),
          h('div', { style: styles.actions },
            h('button', {
              type: 'button', disabled: !ready || imageBusy, onClick: () => { void saveImageBudget() },
              style: {
                ...styles.button,
                opacity: !ready || imageBusy || !imageTouched ? 0.5 : 1,
                cursor: !ready || imageBusy ? 'default' : 'pointer',
              },
            }, imageBusy ? t('imageSaving') : t('imageSave')),
            h('button', {
              type: 'button', disabled: !ready || imageBusy, onClick: () => { void restoreNativeImages() },
              style: {
                ...styles.secondaryButton,
                opacity: !ready || imageBusy ? 0.5 : 1,
                cursor: !ready || imageBusy ? 'default' : 'pointer',
              },
            }, t('imageResetNative')),
            imageMessage !== null
              ? h('span', { role: imageFailed ? 'alert' : 'status', style: imageFailed ? styles.error : styles.success }, t(imageMessage))
              : null,
          ),
          h('div', { style: styles.hint }, t('imageLowHint')),
        ),
        failed ? h('p', { style: styles.error, role: 'alert' }, t('writeFailed')) : null,
      )
    }

    // Keep the resume action separate from the native primary button. Unmounting
    // this keyed control also drops any confirmation when the draft or turn changes.
    function ResumeAction({ seq, unknown, execute, t, onActiveChange }) {
      const inFlight = React.useRef(false)
      const [phase, setPhase] = React.useState('ready')
      React.useEffect(() => {
        if (phase !== 'confirm' && phase !== 'unsaved') return
        onActiveChange(true)
        return () => onActiveChange(false)
      }, [phase, onActiveChange])
      const resume = async (confirmed) => {
        if (inFlight.current) return
        inFlight.current = true
        setPhase('pending')
        try {
          const result = await execute(seq, confirmed)
          if (result === 'accepted' || result === 'unsaved') {
            setPhase(result)
            return // keep locked until the new turn's projection arrives
          }
          setPhase(result === 'unknown' ? 'confirm' : 'error')
        } catch {
          setPhase('error')
        }
        inFlight.current = false
      }
      if (phase === 'confirm') return h('span', { role: 'group', style: { fontSize: 12 } },
        h('span', { role: 'alert' }, t('retryWarning')),
        h('button', { type: 'button', onClick: () => setPhase('ready') }, t('retryCancel')),
        h('button', { type: 'button', onClick: () => resume(true) }, t('retryConfirm')),
      )
      if (phase === 'unsaved') return h('span', { role: 'alert' }, t('retryUnsaved'))
      const label = t(phase === 'error' ? 'retryFailed' : 'retryAction')
      return h('button', {
        type: 'button', title: label, 'aria-label': label, disabled: inFlight.current,
        onClick: () => unknown ? setPhase('confirm') : resume(false),
        style: {
          border: 0, borderRadius: '50%', width: 32, height: 32, flexShrink: 0,
          color: 'var(--dsw-alias-label-on-color, white)',
          background: 'var(--dsw-alias-button-info-fill, #2f6fed)',
          cursor: inFlight.current ? 'default' : 'pointer',
        },
      }, phase === 'error' ? '!' : inFlight.current ? '…' : '▶')
    }

    function ResumeSeat({ useSettings, useAccess, useInput, useProjection, useSession, sessionId, locked, execute, t, onActiveChange }) {
      const enabled = useSettings(s => s?.status === 'ready' && s.value?.resumeEnabled !== false)
      const canSend = useAccess('session/prompt')
      const canExecute = useAccess('commands/execute')
      const ready = useSession(s => s.openState === 'open' && !s.running && !s.removed
        && s.subagent === null && !s.pendingSubmissions.length && !s.awaitingFirstTurn)
      const empty = useInput(s => s.phase === 'plain' && !s.draft.trim() && !s.attachmentIds.length && !s.queue.length)
      const native = useProjection('conversationContinuation')
      const inbox = useProjection('inbox')
      const candidate = useProjection('requestTweaksContinuation')
      if (!enabled || locked || !canSend || !canExecute || !ready || !empty || native !== null
        || !inbox || inbox['next-turn'].length || inbox['next-step'].some(m => m?.source?.kind === 'user')
        || !candidate || !Number.isSafeInteger(candidate.seq)) return null
      return h(ResumeAction, { key: `${sessionId}:${candidate.seq}`, seq: candidate.seq, unknown: candidate.unknown, execute, t, onActiveChange })
    }

    return {
      inject: ['slots', 'locale', 'configForms'],
      apply(ctx) {
        const t = ctx.locale.bind(NS)
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'strip-time-context: settings locale')
        const form = ctx.configForms.get(SETTINGS_NS)
        ctx.inject?.(['remote', 'remote:commands', 'slots', 'configForms'], child => {
          child.effect(() => child.configForms.whileServed([SETTINGS_NS], () => child.slots.inject('conversation.input.activity', () => child.slots.register({
            name: 'conversation.input.activity', priority: 100, locale: NS,
            inject: sessionId => ({
              hooks: { settings: form },
              execute: async (seq, confirmed) => {
                const line = `/tweaks-resume ${seq}${confirmed ? ' confirm' : ''}`
                const response = await child.remote.commands.execute(sessionId, line, [])
                const result = response.ok && response.value?.result
                if (result?.kind === 'success') return result.text ? 'unsaved' : 'accepted'
                return result?.text === 'Verify the interrupted tool outcome before resuming.' ? 'unknown' : 'unavailable'
              },
            }),
          }, ResumeSeat))), 'strip-time-context: resume interrupted turns')
        })
        const face = () => ({
          hooks: { settings: form },
          setField: (field, value) => form.set(field, value),
          mutate: (ops) => form.mutate(ops),
        })
        ctx.effect(() => ctx.configForms.whileServed([SETTINGS_NS], () => ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: PAGE_ID,
          order: 90,
          label: () => t('nav'),
          locale: NS,
          inject: face,
        }, SettingsPage))), 'strip-time-context: settings page')
      },
    }
  },
})
