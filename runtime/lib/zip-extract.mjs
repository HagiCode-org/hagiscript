import process from "node:process"
import { mkdir, open, realpath, symlink, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, relative, resolve, sep } from "node:path"
import { spawn } from "node:child_process"
import { crc32, inflateRaw } from "node:zlib"
import { promisify } from "node:util"

const windowsTarCommands = ["tar.exe", "tar"]
const windowsPowerShellCommands = ["pwsh", "powershell.exe", "powershell"]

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

export async function extractZipArchive(archivePath, destination) {
  const resolvedDestination = resolve(destination)
  const nativeFailures = []

  if (process.platform === "win32") {
    const nativeResult = await tryExtractZipArchiveWithNativeTools(archivePath, resolvedDestination)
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

async function tryExtractZipArchiveWithNativeTools(archivePath, destination) {
  const failures = []

  for (const command of windowsTarCommands) {
    const result = await tryRunZipExtractionCommand(command, ["-xf", archivePath, "-C", destination])
    if (result.success) {
      return { success: true, failures }
    }
    failures.push(result.failure)
  }

  for (const command of windowsPowerShellCommands) {
    const result = await tryRunZipExtractionCommand(command, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", buildExpandArchiveCommand(archivePath, destination)])
    if (result.success) {
      return { success: true, failures }
    }
    failures.push(result.failure)
  }

  return { success: false, failures }
}

async function tryRunZipExtractionCommand(command, args) {
  try {
    await runCommand(command, args)
    return { success: true }
  } catch (error) {
    return {
      success: false,
      failure: formatCommandFailure(command, error),
    }
  }
}

function buildExpandArchiveCommand(archivePath, destination) {
  const escapedArchivePath = escapePowerShellSingleQuotedString(archivePath)
  const escapedDestination = escapePowerShellSingleQuotedString(destination)
  return `Expand-Archive -LiteralPath '${escapedArchivePath}' -DestinationPath '${escapedDestination}' -Force`
}

function escapePowerShellSingleQuotedString(value) {
  return String(value).replaceAll("'", "''")
}

function formatCommandFailure(command, error) {
  if (error instanceof Error) {
    return `${command}: ${error.message}`
  }

  return `${command}: ${String(error)}`
}

function runCommand(command, args) {
  return new Promise((resolveCommand, rejectCommand) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    })
    let stdout = ""
    let stderr = ""

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString()
    })
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString()
    })
    child.on("error", rejectCommand)
    child.on("exit", (code, signal) => {
      if (code === 0) {
        resolveCommand({ stdout, stderr, code, signal })
        return
      }

      rejectCommand(new Error(`${command} exited with code ${code ?? "unknown"}${signal ? ` (signal=${signal})` : ""}: ${(stderr || stdout).trim() || "unknown error"}`))
    })
  })
}

// Pure-Node zip reader. Replaces the extract-zip (yauzl) stream pipeline, which never
// settles on Node 26: the read stream stops after a few entries and the process exits 0
// with a partial extraction. Keep in sync with src/runtime/zip-extract.ts.
async function extractZipWithNode(archivePath, destination) {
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

async function readCentralDirectory(handle, fileSize) {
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
  const entries = []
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

async function findEndOfCentralDirectory(handle, fileSize) {
  const searchLength = Math.min(fileSize, END_OF_CENTRAL_DIRECTORY_SIZE + MAX_COMMENT_LENGTH)
  const tail = await readExactly(handle, fileSize - searchLength, searchLength)

  for (let offset = tail.length - END_OF_CENTRAL_DIRECTORY_SIZE; offset >= 0; offset -= 1) {
    if (tail.readUInt32LE(offset) === END_OF_CENTRAL_DIRECTORY_SIGNATURE) {
      return tail.subarray(offset, offset + END_OF_CENTRAL_DIRECTORY_SIZE)
    }
  }

  throw new Error("end of central directory record not found; the file is not a zip archive")
}

async function readEntryData(handle, entry) {
  const localHeader = await readExactly(handle, entry.localHeaderOffset, LOCAL_FILE_HEADER_SIZE)
  if (localHeader.readUInt32LE(0) !== LOCAL_FILE_HEADER_SIGNATURE) {
    throw new Error(`invalid local file header for ${entry.fileName}`)
  }

  const dataOffset = entry.localHeaderOffset + LOCAL_FILE_HEADER_SIZE + localHeader.readUInt16LE(26) + localHeader.readUInt16LE(28)
  const compressed = await readExactly(handle, dataOffset, entry.compressedSize)

  let data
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

async function readExactly(handle, position, length) {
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

function resolveEntryPath(destinationRoot, fileName) {
  if (isAbsolute(fileName) || fileName.startsWith("/") || fileName.split(/[\\/]/).includes("..")) {
    throw new Error(`unsafe entry path "${fileName}"`)
  }

  const targetPath = resolve(destinationRoot, fileName)
  if (!isInside(destinationRoot, targetPath)) {
    throw new Error(`entry "${fileName}" resolves outside the extraction directory`)
  }
  return targetPath
}

function assertSymlinkTargetInside(destinationRoot, linkPath, linkTarget, fileName) {
  const resolvedTarget = resolve(dirname(linkPath), linkTarget)
  if (isAbsolute(linkTarget) || !isInside(destinationRoot, resolvedTarget)) {
    throw new Error(`symlink "${fileName}" points outside the extraction directory`)
  }
}

function isInside(root, candidate) {
  const relativePath = relative(root, candidate)
  return relativePath === "" || (relativePath !== ".." && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath))
}
