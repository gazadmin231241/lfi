import type { FrictionKind } from './lfi-usage'
import type { UsageAuditReport } from './lfi-usage-report'

const FRICTION_LABELS: Record<FrictionKind, string> = {
  picker_abandoned: 'Закрыли окно «Запустить LFI» без запуска',
  search_empty: 'Пустой поиск (0 результатов)',
  disabled_click: 'Попытка нажать недоступное действие',
  action_error: 'Ошибка действия',
  quick_card_bounce: 'Быстрый выход из карточки (< 2 сек без действий)'
}

/**
 * Formats a `UsageAuditReport` as a concise Russian Markdown report for `/lfi-plugin-audit`.
 */
export function formatUsageAuditMarkdown(report: UsageAuditReport): string {
  const lines: string[] = ['# Ревизия использования плагина «Задачи LFI»', '']

  const rangeText =
    report.firstActiveDay && report.lastActiveDay
      ? `${report.firstActiveDay} — ${report.lastActiveDay}`
      : 'данных пока нет'
  lines.push(
    `- **Активных дней:** ${report.totalActiveDays} (${rangeText})`,
    `- **Действий:** ${report.totalActions} · **Сигналов трения:** ${report.totalFrictions}`,
    `- **Порог зрелости:** ${report.maturityActiveDays} активных дней`
  )
  if (report.projectFilter) lines.push(`- **Фильтр по проекту:** \`${report.projectFilter}\``)
  if (report.projects.length > 0) {
    const projSummary = report.projects
      .map((p) => `${p.project} (${p.activeDays} дн, ${p.actions} действ.)`)
      .join(', ')
    lines.push(`- **Проекты:** ${projSummary}`)
  }

  if (report.epochComparison) {
    const { current, previous } = report.epochComparison
    lines.push('', '## Сравнение эпох', '')
    lines.push(
      `- **Текущая (\`${current.epoch}\`):** ${current.activeDays} акт. дн · ${current.actionsPerDay} действ./акт. день · ${current.frictionsPerDay} трения/акт. день`
    )
    if (previous) {
      lines.push(
        `- **Предыдущая (\`${previous.epoch}\`):** ${previous.activeDays} акт. дн · ${previous.actionsPerDay} действ./акт. день · ${previous.frictionsPerDay} трения/акт. день`
      )
    }
  }

  const active = report.features.filter((f) => f.bucket === 'active').sort((a, b) => b.uses - a.uses)
  lines.push('', '## Топ используемых возможностей', '')
  if (active.length === 0) {
    lines.push('_Пока нет зафиксированных действий._')
  } else {
    for (const f of active.slice(0, 12)) {
      lines.push(
        `- **${f.label}** (\`${f.id}\`): **${f.uses}** раз за ${f.activeDaysUsed} акт. дн (показов: ${f.exposures})`
      )
    }
  }

  const candidates = report.features.filter(
    (f) => f.bucket === 'removal_candidate' || f.bucket === 'snooze_expired'
  )
  lines.push('', '## Кандидаты на удаление или упрощение', '')
  if (candidates.length === 0) {
    lines.push('_Зрелых кандидатов с нулём использований сейчас нет._')
  } else {
    for (const f of candidates) {
      const tag = f.bucket === 'snooze_expired' ? ' *(истекла отсрочка)*' : ''
      lines.push(
        `- **${f.label}** (\`${f.id}\`)${tag}: ${f.uses} использований при ${f.exposures} показах за ${f.activeDaysSinceAdded} акт. дн`
      )
    }
  }

  lines.push('', '## Точки трения', '')
  if (report.frictionHotspots.length === 0 && report.repeatedCardVisits.length === 0) {
    lines.push('_Сигналов трения пока не зафиксировано._')
  } else {
    for (const h of report.frictionHotspots) {
      const detailText = h.detail ? ` [${h.detail}]` : ''
      const tasksText = h.sampleTaskIds.length > 0 ? ` — примеры: ${h.sampleTaskIds.join(', ')}` : ''
      lines.push(
        `- **${FRICTION_LABELS[h.frictionKind]}** (\`${h.featureId}\`${detailText}): **${h.count}** раз за ${h.days} акт. дн${tasksText}`
      )
    }
    for (const v of report.repeatedCardVisits) {
      lines.push(
        `- **Частый возврат в карточку ${v.taskId}:** до **${v.maxOpensInDay}** открытий за один день (${v.peakDay}), всего ${v.totalOpens}`
      )
    }
  }

  const noOccasion = report.features.filter((f) => f.bucket === 'no_occasion')
  const tooEarly = report.features.filter((f) => f.bucket === 'too_early')
  const emergency = report.features.filter((f) => f.bucket === 'emergency_unused')
  const pinned = report.features.filter((f) => f.bucket === 'pinned')
  const snoozed = report.features.filter((f) => f.bucket === 'snoozed')

  lines.push('', '## Не трогаем (справочно)', '')
  if (noOccasion.length > 0) {
    lines.push(`- **Не было повода (0 показов):** ${noOccasion.map((f) => `\`${f.id}\``).join(', ')}`)
  }
  if (tooEarly.length > 0) {
    lines.push(
      `- **Рано судить (< ${report.maturityActiveDays} акт. дн):** ${tooEarly.map((f) => `\`${f.id}\` (${f.activeDaysSinceAdded} дн)`).join(', ')}`
    )
  }
  if (emergency.length > 0) {
    lines.push(`- **Аварийные с 0 нажатий:** ${emergency.map((f) => `\`${f.id}\``).join(', ')}`)
  }
  if (pinned.length > 0) {
    lines.push(
      `- **Закреплены вами:** ${pinned.map((f) => `\`${f.id}\`${f.reviewNote ? ` (${f.reviewNote})` : ''}`).join(', ')}`
    )
  }
  if (snoozed.length > 0) {
    lines.push(
      `- **Отложены:** ${snoozed.map((f) => `\`${f.id}\`${f.snoozeUntil ? ` до ${f.snoozeUntil}` : ''}`).join(', ')}`
    )
  }

  return lines.join('\n')
}
