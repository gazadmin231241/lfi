import fs from 'node:fs/promises'
import path from 'node:path'
import {
  formatTrackerFilename,
  isClosedStatus,
  isPlanningOnlyIssues,
  isValidStatus,
  parseDocumentMetadata,
  parseFeatureDirName,
  parseTrackerFilename
} from './lfi-format'
import { existsDir, resolveScratchPath, toPosixRelative } from './lfi-scan'
import type { LfiDocType, LfiStatus } from './protocol'

/**
 * Reconciles a feature folder's `[DONE <min>-<max>] ` prefix per docs/agents/issue-tracker.md:
 * - For development features, adds `[DONE <min>-<max>] ` when every document in `issues/` is
 *   `[DONE]` or `[CANCELLED]`, and removes it as soon as any issue is reopened.
 * - For wayfinder maps and planning-only folders (only `research`/`grilling`/`prototype`),
 *   never auto-adds `[DONE <min>-<max>] ` so completed discussions remain active until a spec
 *   is created or the map root itself is explicitly closed.
 */
export async function reconcileFeatureDirectory(
  workspacePath: string,
  currentDirName: string
): Promise<string> {
  const scratchRoot = path.join(workspacePath, '.scratch')
  const currentDirPath = path.join(scratchRoot, currentDirName)
  if (!(await existsDir(currentDirPath))) return currentDirName

  const { slug } = parseFeatureDirName(currentDirName)
  const rootEntries = await fs.readdir(currentDirPath, { withFileTypes: true })
  const allNums: number[] = []
  let hasMapRoot = false

  for (const entry of rootEntries) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue
    const parsed = parseTrackerFilename(entry.name)
    if (!parsed) continue
    allNums.push(parsed.num)
    const content = await fs.readFile(path.join(currentDirPath, entry.name), 'utf8')
    if (parseDocumentMetadata(content, parsed.id, parsed.slug).isMap) hasMapRoot = true
  }

  const issuesPath = path.join(currentDirPath, 'issues')
  const issueMeta: Array<{ status: LfiStatus; type: LfiDocType | null }> = []
  if (await existsDir(issuesPath)) {
    const issueEntries = await fs.readdir(issuesPath, { withFileTypes: true })
    for (const entry of issueEntries) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue
      const parsed = parseTrackerFilename(entry.name)
      if (!parsed) continue
      allNums.push(parsed.num)
      const content = await fs.readFile(path.join(issuesPath, entry.name), 'utf8')
      const { type } = parseDocumentMetadata(content, parsed.id, parsed.slug)
      issueMeta.push({ status: parsed.status, type })
    }
  }

  const allIssuesClosed =
    issueMeta.length > 0 && issueMeta.every((item) => isClosedStatus(item.status))
  const isDiscussionDir = hasMapRoot || isPlanningOnlyIssues(issueMeta)

  let targetDirName = slug
  if (isDiscussionDir) {
    targetDirName = allIssuesClosed ? currentDirName : slug
  } else if (allIssuesClosed && allNums.length > 0) {
    const minNum = Math.min(...allNums)
    const maxNum = Math.max(...allNums)
    const range = minNum === maxNum ? `${minNum}` : `${minNum}-${maxNum}`
    targetDirName = `[DONE ${range}] ${slug}`
  }

  if (targetDirName === currentDirName) return currentDirName

  const targetDirPath = path.join(scratchRoot, targetDirName)
  try {
    await fs.access(targetDirPath)
    return currentDirName
  } catch {
    await fs.rename(currentDirPath, targetDirPath)
    return targetDirName
  }
}

/**
 * Renames a `.scratch/` task file to its new status prefix, updates its mtime so
 * relative close/update timestamps reflect the transition, and reconciles its
 * parent feature directory's `[DONE min-max]` mark when applicable.
 */
export async function changeTaskStatus(
  workspacePath: string,
  relativePath: string,
  nextStatus: LfiStatus
): Promise<{ relativePath: string }> {
  if (!isValidStatus(nextStatus)) {
    throw new Error(`Неизвестный статус: ${nextStatus}`)
  }

  const fullPath = resolveScratchPath(workspacePath, relativePath)
  const dirPath = path.dirname(fullPath)
  const baseName = path.basename(fullPath)
  const parsed = parseTrackerFilename(baseName)
  if (!parsed) {
    throw new Error(`Файл не соответствует формату LFI: ${baseName}`)
  }

  let newFullPath = fullPath
  if (parsed.status !== nextStatus) {
    const nextFileName = formatTrackerFilename(nextStatus, parsed.num, parsed.slug)
    newFullPath = path.join(dirPath, nextFileName)
    try {
      await fs.access(newFullPath)
      throw new Error(`Файл с именем ${nextFileName} уже существует`)
    } catch (err) {
      if (err instanceof Error && err.message.includes('уже существует')) throw err
    }
    await fs.rename(fullPath, newFullPath)
    const now = new Date()
    await fs.utimes(newFullPath, now, now)
  }

  const relPosix = toPosixRelative(workspacePath, newFullPath)
  const parts = relPosix.split('/')
  if (parts.length >= 3 && parts[0] === '.scratch') {
    const currentFeatureDir = parts[1]
    const nextFeatureDir = await reconcileFeatureDirectory(workspacePath, currentFeatureDir)
    if (nextFeatureDir !== currentFeatureDir) {
      parts[1] = nextFeatureDir
      return { relativePath: parts.join('/') }
    }
  }

  return { relativePath: relPosix }
}
