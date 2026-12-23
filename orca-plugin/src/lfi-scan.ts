import fs from 'node:fs/promises'
import path from 'node:path'
import {
  BOARD_ANCHOR_REL_PATH,
  IGNORED_SCRATCH_DIRS,
  findFeatureRootTask,
  humanizeSlug,
  isClosedStatus,
  parseDocumentMetadata,
  parseFeatureDirName,
  parseTrackerFilename
} from './lfi-format'
import type {
  LfiCounts,
  LfiFeature,
  LfiSnapshot,
  LfiTask,
  LfiWorkspaceOption
} from './protocol'

type FeatureContext = {
  featureSlug: string | null
  featureDirName: string | null
  featureDone: boolean
  isFeatureRoot: boolean
}

const STANDALONE_CTX: FeatureContext = {
  featureSlug: null,
  featureDirName: null,
  featureDone: false,
  isFeatureRoot: false
}

export function toPosixRelative(workspacePath: string, fullPath: string): string {
  return path.relative(workspacePath, fullPath).split(path.sep).join('/')
}

/**
 * Resolves a tracker relative path and guarantees it stays inside `<workspacePath>/.scratch`.
 */
export function resolveScratchPath(workspacePath: string, relativePath: string): string {
  const scratchRoot = path.resolve(workspacePath, '.scratch')
  const normalized = relativePath.replace(/\\/g, '/').replace(/^\/+/, '')
  const resolved = path.resolve(workspacePath, normalized)
  if (resolved !== scratchRoot && !resolved.startsWith(`${scratchRoot}${path.sep}`)) {
    throw new Error('Путь выходит за пределы папки .scratch/')
  }
  return resolved
}

export async function existsDir(dirPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(dirPath)
    return stat.isDirectory()
  } catch {
    return false
  }
}

export async function hasScratchDir(workspacePath: string): Promise<boolean> {
  return existsDir(path.join(workspacePath, '.scratch'))
}

/**
 * Ensures the gitignored `.lfi/Задачи LFI` anchor file exists in the workspace
 * so Orca's custom editor can open the board tab with a clean title.
 */
export async function ensureBoardAnchorFile(workspacePath: string): Promise<string> {
  const fullPath = path.resolve(workspacePath, BOARD_ANCHOR_REL_PATH)
  await fs.mkdir(path.dirname(fullPath), { recursive: true })
  try {
    await fs.access(fullPath)
  } catch {
    const body = `${JSON.stringify(
      {
        tracker: 'lfi',
        source: '.scratch',
        note: 'Служебный файл-якорь плагина LFI Tasks для открытия доски во вкладке Orca.'
      },
      null,
      2
    )}\n`
    await fs.writeFile(fullPath, body, 'utf8')
  }
  return BOARD_ANCHOR_REL_PATH
}

async function readTaskFile(
  workspacePath: string,
  fullPath: string,
  ctx: FeatureContext
): Promise<LfiTask | null> {
  const parsedName = parseTrackerFilename(path.basename(fullPath))
  if (!parsedName) return null

  const [content, stat] = await Promise.all([fs.readFile(fullPath, 'utf8'), fs.stat(fullPath)])
  const meta = parseDocumentMetadata(content, parsedName.id, parsedName.slug)

  return {
    id: parsedName.id,
    num: parsedName.num,
    status: parsedName.status,
    slug: parsedName.slug,
    title: meta.title,
    summary: meta.summary,
    type: meta.type,
    tier: meta.tier,
    blockedBy: meta.blockedBy,
    openBlockers: [],
    specId: meta.specId,
    isMap: meta.isMap,
    sourceMapIds: meta.sourceMapIds,
    featureSlug: ctx.featureSlug,
    featureDirName: ctx.featureDirName,
    featureDone: ctx.featureDone,
    isFeatureRoot: ctx.isFeatureRoot,
    relativePath: toPosixRelative(workspacePath, fullPath),
    updatedAt: Math.round(stat.mtimeMs)
  }
}

function emptyCounts(): LfiCounts {
  return {
    total: 0,
    active: 0,
    spec: 0,
    ready: 0,
    running: 0,
    blocked: 0,
    done: 0,
    cancelled: 0
  }
}

export function createEmptySnapshot(
  meta: {
    workspaceId?: string | null
    workspaceName?: string | null
    workspaceBranch?: string | null
    workspacePath?: string | null
    workspaces?: LfiWorkspaceOption[]
  } = {}
): LfiSnapshot {
  return {
    workspaceId: meta.workspaceId ?? null,
    workspaceName: meta.workspaceName ?? null,
    workspaceBranch: meta.workspaceBranch ?? null,
    workspacePath: meta.workspacePath ?? null,
    workspaces: meta.workspaces ?? [],
    hasScratch: false,
    tasks: [],
    features: [],
    counts: emptyCounts(),
    scannedAt: Date.now()
  }
}

/**
 * Scans `<workspacePath>/.scratch/` (skipping `archive/`, `local-admin/`, and non-`issues/`
 * feature subdirectories), resolves `openBlockers` against active non-closed tasks,
 * and returns tasks sorted newest-ID-first with features ordered active-first by mtime.
 */
export async function scanWorkspace(
  workspacePath: string,
  meta: {
    workspaceId?: string | null
    workspaceName?: string | null
    workspaceBranch?: string | null
    workspaces?: LfiWorkspaceOption[]
  } = {}
): Promise<LfiSnapshot> {
  const scratchRoot = path.join(workspacePath, '.scratch')
  if (!(await existsDir(scratchRoot))) {
    return createEmptySnapshot({ ...meta, workspacePath })
  }

  const rootEntries = await fs.readdir(scratchRoot, { withFileTypes: true })
  const tasks: LfiTask[] = []
  const featureMap = new Map<string, LfiFeature>()

  for (const entry of rootEntries) {
    const entryPath = path.join(scratchRoot, entry.name)

    if (entry.isFile() && entry.name.endsWith('.md')) {
      const task = await readTaskFile(workspacePath, entryPath, STANDALONE_CTX)
      if (task) tasks.push(task)
      continue
    }

    if (!entry.isDirectory() || IGNORED_SCRATCH_DIRS.has(entry.name) || entry.name.startsWith('.')) {
      continue
    }

    const { slug: featureSlug, done: featureDone } = parseFeatureDirName(entry.name)
    const dirEntries = await fs.readdir(entryPath, { withFileTypes: true })
    const featureTasks: LfiTask[] = []

    const rootCtx: FeatureContext = {
      featureSlug,
      featureDirName: entry.name,
      featureDone,
      isFeatureRoot: true
    }
    const issueCtx: FeatureContext = { ...rootCtx, isFeatureRoot: false }

    for (const sub of dirEntries) {
      const subPath = path.join(entryPath, sub.name)
      if (sub.isFile() && sub.name.endsWith('.md')) {
        const doc = await readTaskFile(workspacePath, subPath, rootCtx)
        if (doc) featureTasks.push(doc)
      } else if (sub.isDirectory() && sub.name === 'issues') {
        const issueEntries = await fs.readdir(subPath, { withFileTypes: true })
        for (const issueEntry of issueEntries) {
          if (!issueEntry.isFile() || !issueEntry.name.endsWith('.md')) continue
          const issueDoc = await readTaskFile(workspacePath, path.join(subPath, issueEntry.name), issueCtx)
          if (issueDoc) featureTasks.push(issueDoc)
        }
      }
    }

    if (featureTasks.length === 0) continue
    tasks.push(...featureTasks)

    const rootSpec = findFeatureRootTask(featureTasks)
    const issues = featureTasks.filter((t) => !t.isFeatureRoot)
    const doneIssues = issues.filter((t) => isClosedStatus(t.status)).length
    const updatedAt = featureTasks.reduce((max, t) => Math.max(max, t.updatedAt), 0)

    const isMap = rootSpec?.isMap ?? false
    const rootClosed = rootSpec !== null && isClosedStatus(rootSpec.status)
    const sourceMapIds = !isMap && rootSpec ? rootSpec.sourceMapIds : []

    featureMap.set(featureSlug, {
      slug: featureSlug,
      dirName: entry.name,
      title: rootSpec?.title ?? humanizeSlug(featureSlug),
      specId: rootSpec?.id ?? null,
      isMap,
      rootClosed,
      sourceMapIds,
      done: featureDone,
      totalIssues: issues.length,
      doneIssues,
      openIssues: issues.length - doneIssues,
      specCount: featureTasks.filter((t) => t.isFeatureRoot).length,
      updatedAt
    })
  }

  const taskById = new Map<string, LfiTask>()
  for (const task of tasks) taskById.set(task.id, task)
  for (const task of tasks) {
    task.openBlockers = task.blockedBy.filter((blockerId) => {
      const blocker = taskById.get(blockerId)
      return blocker !== undefined && !isClosedStatus(blocker.status) && !blocker.featureDone
    })
  }

  tasks.sort((a, b) => b.num - a.num)

  const features = Array.from(featureMap.values()).sort((a, b) => {
    if (a.done !== b.done) return a.done ? 1 : -1
    return b.updatedAt - a.updatedAt
  })

  const counts = emptyCounts()
  counts.total = tasks.length
  for (const task of tasks) {
    if (task.status === 'SPEC') counts.spec += 1
    else if (task.status === 'READY') counts.ready += 1
    else if (task.status === 'RUNNING') counts.running += 1
    else if (task.status === 'BLOCKED') counts.blocked += 1
    else if (task.status === 'DONE') counts.done += 1
    else if (task.status === 'CANCELLED') counts.cancelled += 1

    if (!isClosedStatus(task.status) && !task.featureDone) {
      counts.active += 1
    }
  }

  return {
    workspaceId: meta.workspaceId ?? null,
    workspaceName: meta.workspaceName ?? null,
    workspaceBranch: meta.workspaceBranch ?? null,
    workspacePath,
    workspaces: meta.workspaces ?? [],
    hasScratch: true,
    tasks,
    features,
    counts,
    scannedAt: Date.now()
  }
}

/**
 * Reads a single `.scratch/` markdown file by workspace-relative path (guarded against traversal).
 * Infers feature context from path depth; `task.openBlockers` is not populated by single-file reads.
 */
export async function readTaskDocument(
  workspacePath: string,
  relativePath: string
): Promise<{ task: LfiTask | null; content: string }> {
  const fullPath = resolveScratchPath(workspacePath, relativePath)
  const content = await fs.readFile(fullPath, 'utf8')
  const relPosix = toPosixRelative(workspacePath, fullPath)
  const parts = relPosix.split('/')

  let ctx: FeatureContext = STANDALONE_CTX
  if (parts.length === 3 && parts[0] === '.scratch') {
    const parsed = parseFeatureDirName(parts[1])
    ctx = {
      featureSlug: parsed.slug,
      featureDirName: parts[1],
      featureDone: parsed.done,
      isFeatureRoot: true
    }
  } else if (parts.length === 4 && parts[0] === '.scratch' && parts[2] === 'issues') {
    const parsed = parseFeatureDirName(parts[1])
    ctx = {
      featureSlug: parsed.slug,
      featureDirName: parts[1],
      featureDone: parsed.done,
      isFeatureRoot: false
    }
  }

  const task = await readTaskFile(workspacePath, fullPath, ctx)
  return { task, content }
}
