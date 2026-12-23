import fs from 'node:fs/promises'
import path from 'node:path'
import { FEATURE_REGISTRY, PLUGIN_EPOCH } from '../src/lfi-feature-registry'
import {
  USAGE_MIRROR_REL_PATH,
  USAGE_RESET_REL_PATH,
  applyUsageReset,
  createEmptyUsageLedger,
  parseUsageLedger
} from '../src/lfi-usage'
import { buildUsageAuditReport, formatUsageAuditMarkdown } from '../src/lfi-usage-report'

type CliArgs = {
  filePath: string
  project: string | null
  asJson: boolean
  reset: boolean
}

function parseArgs(argv: readonly string[]): CliArgs {
  let filePath = path.resolve(process.cwd(), USAGE_MIRROR_REL_PATH)
  let project: string | null = null
  let asJson = false
  let reset = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json') asJson = true
    else if (arg === '--reset') reset = true
    else if (arg === '--project' && argv[i + 1]) {
      project = argv[++i]
    } else if (arg === '--file' && argv[i + 1]) {
      filePath = path.resolve(process.cwd(), argv[++i])
    }
  }
  return { filePath, project, asJson, reset }
}

async function runReset(mirrorPath: string): Promise<void> {
  const now = Date.now()
  const lfiDir = path.dirname(mirrorPath)
  const resetPath = path.join(lfiDir, path.basename(USAGE_RESET_REL_PATH))
  await fs.mkdir(lfiDir, { recursive: true })
  await fs.writeFile(resetPath, `${JSON.stringify({ resetBefore: now }, null, 2)}\n`, 'utf8')
  const empty = applyUsageReset(createEmptyUsageLedger(now), now)
  await fs.writeFile(mirrorPath, `${JSON.stringify(empty, null, 2)}\n`, 'utf8')
  console.log(
    `Статистика использования сброшена (отсечка ${new Date(now).toISOString()}). При следующем открытии доски в Orca основное хранилище синхронизируется автоматически.`
  )
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  if (args.reset) {
    await runReset(args.filePath)
    return
  }

  let rawText: string
  try {
    rawText = await fs.readFile(args.filePath, 'utf8')
  } catch {
    const emptyReport = buildUsageAuditReport(createEmptyUsageLedger(), FEATURE_REGISTRY, {
      currentEpoch: PLUGIN_EPOCH,
      project: args.project
    })
    if (args.asJson) {
      console.log(JSON.stringify({ hasDataFile: false, report: emptyReport }, null, 2))
    } else {
      console.log(
        `Файл статистики (${args.filePath}) ещё не создан.\nОткройте доску «Задачи LFI» в Orca и поработайте с ней — данные появятся автоматически.`
      )
    }
    return
  }

  const ledger = parseUsageLedger(JSON.parse(rawText))
  const report = buildUsageAuditReport(ledger, FEATURE_REGISTRY, {
    currentEpoch: PLUGIN_EPOCH,
    project: args.project
  })

  if (args.asJson) {
    console.log(JSON.stringify({ hasDataFile: true, report }, null, 2))
  } else {
    console.log(formatUsageAuditMarkdown(report))
  }
}

void main()
