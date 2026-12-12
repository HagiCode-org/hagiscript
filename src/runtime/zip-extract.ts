import { mkdir, open, realpath, symlink, writeFile, type FileHandle } from "node:fs/promises"
import { dirname, isAbsolute, relative, resolve, sep } from "node:path"
import { inflateRaw, crc32 } from "node:zlib"
import { promisify } from "node:util"
import { CommandExecutionError, runCommand, type CommandRunner } from "./command-launch.js"

const windowsTarCommands = ["tar.exe", "tar"] as const
const windowsPowerShellCommands = ["pwsh", "powershell.exe", "powershell"] as const

const inflateRawAsync = promisify(inflateRaw)

const END_OF_CENTRAL_DIRECTORY_SIGNATURE = 0x06054b50
const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50
const LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50
const END_OF_CENTRAL_DIRECTORY_SIZE = 22
const MAX_COMMENT_LENGTH = 0xffff
const CENTRAL_DIRECTORY_HEADER_SIZE = 46
const LOCAL_FILE_HEADER_SIZE = 30
const METHOD_STORED = 0
const METHOD_DEFLATED = 8
const FILE_TYPE_MASK = 0o170000
const FILE_TYPE_DIRECTORY = 0o040000
const FILE_TYPE_SYMLINK = 0o120000
const MACOS_METADATA_PREFIX = "__MACOSX/"

export interface ZipExtractionOptions {
  platform?: NodeJS.Platform
  runCommand?: CommandRunner
}

export async function extractZipArchive(archivePath: string, destination: string, options: ZipExtractionOptions = {}): Promise<void> {
  const platform = options.platform ?? process.platform
  const runner = options.runCommand ?? runCommand
  const resolvedDestination = resolve(destination)
  const nativeFailures: string[] = []

  if (platform === "win32") {
    const nativeResult = await tryExtractZipArchiveWithNativeTools(archivePath, resolvedDestination, runner)
    if (nativeResult.success) {
      return
    }

    nativeFailures.push(...nativeResult.failures)
  }

  try {
    await extractZipWithNode(archivePath, resolvedDestination)
  } catch (error) {
    const archiveError = error instanceof Error ? error : new Error(String(error))
    const nativeSummary = nativeFailures.length > 0 ? ` Native attempts: ${nativeFailures.join(" | ")}.` : ""
    throw new Error(`Failed to extract zip archive ${archivePath}: ${archiveError.message}.${nativeSummary}`)
  }
}

async function tryExtractZipArchiveWithNativeTools(archivePath: string, destination: string, runner: CommandRunner): Promise<{ success: boolean; failures: string[] }> {
  const failures: string[] = []

  for (const command of windowsTarCommands) {
    const result = await tryRunZipExtractionCommand(runner, command, ["-xf", archivePath, "-C", destination])
    if (result.success) {
      return { success: true, failures }
    }
    failures.push(result.failure)
  }

  for (const command of windowsPowerShellCommands) {
    const result = await tryRunZipExtractionCommand(runner, command, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", buildExpandArchiveCommand(archivePath, destination)])
    if (result.success) {
      return { success: true, failures }
    }
    failures.push(result.failure)
  }

  return { success: false, failures }
}

async function tryRunZipExtractionCommand(runner: CommandRunner, command: string, args: string[]): Promise<{ success: true } | { success: false; failure: string }> {
  try {
    await runner(command, args)
    return { success: true }
  } catch (error) {
    return {
      success: false,
      failure: formatCommandFailure(command, error),
    }
  }
}

function buildExpandArchiveCommand(archivePath: string, destination: string): string {
  const escapedArchivePath = escapePowerShellSingleQuotedString(archivePath)
  const escapedDestination = escapePowerShellSingleQuotedString(destination)
  return `Expand-Archive -LiteralPath '${escapedArchivePath}' -DestinationPath '${escapedDestination}' -Force`
}

function escapePowerShellSingleQuotedString(value: string): string {
  return value.replaceAll("'", "''")
}

function formatCommandFailure(command: string, error: unknown): string {
  if (error instanceof CommandExecutionError) {
    const details = error.context.stderr.trim() || error.context.stdout.trim() || error.message
    return `${command}: ${details}`
  }

  if (error instanceof Error) {
    return `${command}: ${error.message}`
  }

  return `${command}: ${String(error)}`
}

/**
 * Pure-Node zip reader. It replaces the `extract-zip` (yauzl) stream pipeline, which
 * never settles on Node 26: the read stream stops after a few entries and the process
 * exits 0 with a partial extraction. Here every entry is read with explicit positional
 * reads, inflated with zlib, and verified against its CRC-32 before it is written.
 */
async function extractZipWithNode(archivePath: string, destination: string): Promise<void> {
  const handle = await open(archivePath, "r")
  try {
    const { size } = await handle.stat()
    const entries = await readCentralDirectory(handle, size)
    await mkdir(destination, { recursive: true })
    const destinationRoot = await realpath(destination)

    for (const entry of entries) {
      if (entry.fileName.startsWith(MACOS_METADATA_PREFIX)) {
        continue
      }

      const targetPath = resolveEntryPath(destinationRoot, entry.fileName)
      const fileType = (entry.externalAttributes >>> 16) & FILE_TYPE_MASK
      const isDirectory = entry.fileName.endsWith("/") || fileType === FILE_TYPE_DIRECTORY

      if (isDirectory) {
        await mkdir(targetPath, { recursive: true })
        continue
      }

      const data = await readEntryData(handle, entry)
      await mkdir(dirname(targetPath), { recursive: true })

      if (fileType === FILE_TYPE_SYMLINK) {
        const linkTarget = data.toString("utf8")
        assertSymlinkTargetInside(destinationRoot, targetPath, linkTarget, entry.fileName)
        await symlink(linkTarget, targetPath)
        continue
      }

      const permissions = (entry.externalAttributes >>> 16) & 0o777 || 0o644
      await writeFile(targetPath, data, { mode: permissions })
    }
  } finally {
    await handle.close()
  }
}

interface ZipCentralDirectoryEntry {
  fileName: string
  compressionMethod: number
  compressedSize: number
  uncompressedSize: number
  crc32: number
  externalAttributes: number
  localHeaderOffset: number
}

async function readCentralDirectory(handle: FileHandle, fileSize: number): Promise<ZipCentralDirectoryEntry[]> {
  const eocd = await findEndOfCentralDirectory(handle, fileSize)
  const entryCount = eocd.readUInt16LE(10)
  const directorySize = eocd.readUInt32LE(12)
  const directoryOffset = eocd.readUInt32LE(16)

  if (entryCount === 0xffff || directoryOffset === 0xffffffff) {
    throw new Error("ZIP64 archives are not supported by the built-in extractor")
  }
  if (directoryOffset + directorySize > fileSize) {
    throw new Error("central directory points past the end of the archive")
  }

  const directory = await readExactly(handle, directoryOffset, directorySize)
  const entries: ZipCentralDirectoryEntry[] = []
  let cursor = 0

  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + CENTRAL_DIRECTORY_HEADER_SIZE > directory.length || directory.readUInt32LE(cursor) !== CENTRAL_DIRECTORY_SIGNATURE) {
      throw new Error(`invalid central directory header at entry ${index}`)
    }

    const nameLength = directory.readUInt16LE(cursor + 28)
    const extraLength = directory.readUInt16LE(cursor + 30)
    const commentLength = directory.readUInt16LE(cursor + 32)
    const nameStart = cursor + CENTRAL_DIRECTORY_HEADER_SIZE
    const fileName = directory.subarray(nameStart, nameStart + nameLength).toString("utf8")

    entries.push({
      fileName,
      compressionMethod: directory.readUInt16LE(cursor + 10),
      crc32: directory.readUInt32LE(cursor + 16),
      compressedSize: directory.readUInt32LE(cursor + 20),
      uncompressedSize: directory.readUInt32LE(cursor + 24),
      externalAttributes: directory.readUInt32LE(cursor + 38),
      localHeaderOffset: directory.readUInt32LE(cursor + 42),
    })

    cursor = nameStart + nameLength + extraLength + commentLength
  }

  return entries
}

async function findEndOfCentralDirectory(handle: FileHandle, fileSize: number): Promise<Buffer> {
  const searchLength = Math.min(fileSize, END_OF_CENTRAL_DIRECTORY_SIZE + MAX_COMMENT_LENGTH)
  const tail = await readExactly(handle, fileSize - searchLength, searchLength)

  for (let offset = tail.length - END_OF_CENTRAL_DIRECTORY_SIZE; offset >= 0; offset -= 1) {
    if (tail.readUInt32LE(offset) === END_OF_CENTRAL_DIRECTORY_SIGNATURE) {
      return tail.subarray(offset, offset + END_OF_CENTRAL_DIRECTORY_SIZE)
    }
  }

  throw new Error("end of central directory record not found; the file is not a zip archive")
}

async function readEntryData(handle: FileHandle, entry: ZipCentralDirectoryEntry): Promise<Buffer> {
  const localHeader = await readExactly(handle, entry.localHeaderOffset, LOCAL_FILE_HEADER_SIZE)
  if (localHeader.readUInt32LE(0) !== LOCAL_FILE_HEADER_SIGNATURE) {
    throw new Error(`invalid local file header for ${entry.fileName}`)
  }

  const dataOffset = entry.localHeaderOffset + LOCAL_FILE_HEADER_SIZE + localHeader.readUInt16LE(26) + localHeader.readUInt16LE(28)
  const compressed = await readExactly(handle, dataOffset, entry.compressedSize)

  let data: Buffer
  if (entry.compressionMethod === METHOD_STORED) {
    data = compressed
  } else if (entry.compressionMethod === METHOD_DEFLATED) {
    data = await inflateRawAsync(compressed)
  } else {
    throw new Error(`unsupported compression method ${entry.compressionMethod} for ${entry.fileName}`)
  }

  if (data.length !== entry.uncompressedSize) {
    throw new Error(`size mismatch for ${entry.fileName}: expected ${entry.uncompressedSize} bytes, got ${data.length}`)
  }
  if (crc32(data) !== entry.crc32) {
    throw new Error(`CRC-32 mismatch for ${entry.fileName}`)
  }

  return data
}

async function readExactly(handle: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length)
  let filled = 0
  while (filled < length) {
    const { bytesRead } = await handle.read(buffer, filled, length - filled, position + filled)
    if (bytesRead === 0) {
      throw new Error(`unexpected end of archive at offset ${position + filled}`)
    }
    filled += bytesRead
  }
  return buffer
}

function resolveEntryPath(destinationRoot: string, fileName: string): string {
  if (isAbsolute(fileName) || fileName.startsWith("/") || fileName.split(/[\\/]/).includes("..")) {
    throw new Error(`unsafe entry path "${fileName}"`)
  }

  const targetPath = resolve(destinationRoot, fileName)
  if (!isInside(destinationRoot, targetPath)) {
    throw new Error(`entry "${fileName}" resolves outside the extraction directory`)
  }
  return targetPath
}

function assertSymlinkTargetInside(destinationRoot: string, linkPath: string, linkTarget: string, fileName: string): void {
  const resolvedTarget = resolve(dirname(linkPath), linkTarget)
  if (isAbsolute(linkTarget) || !isInside(destinationRoot, resolvedTarget)) {
    throw new Error(`symlink "${fileName}" points outside the extraction directory`)
  }
}

function isInside(root: string, candidate: string): boolean {
  const relativePath = relative(root, candidate)
  return relativePath === "" || (relativePath !== ".." && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath))
}
