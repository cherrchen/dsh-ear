import { useId } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import css from './surfaces.module.css'

export function SubagentToggle({
  t,
  enabled,
  disabled,
  onChange,
  autoFocus = false,
}: {
  t: TranslateNS<'external-agent'>
  enabled: boolean
  disabled: boolean
  onChange: (next: boolean) => void
  autoFocus?: boolean
}) {
  const descriptionId = useId()
  const label = t('config.nativeSubagents')
  return (
    <div className={css.subagentPane} data-native-subagents-row>
      <div className={css.subagentRow}>
        <span>{label}</span>
        <Switch
          className={css.subagentSwitch}
          label={label}
          checked={enabled}
          disabled={disabled}
          onChange={onChange}
          autoFocus={autoFocus}
          describedBy={descriptionId}
        />
      </div>
      <p id={descriptionId}>{t(enabled ? 'config.dshDelegation' : 'config.nativeDelegation')}</p>
    </div>
  )
}
