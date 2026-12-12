import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { afterEach, describe, expect, it } from "vite-plus/test"
import { createZipArchive } from "./archive-test-utils.js"
import { extractZipArchive } from "../runtime/zip-extract.js"

const tempRoots: string[] = []

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("zip extraction", () => {
  it("prefers tar.exe on Windows before falling back to Node extraction", async () => {
    const root = await makeTempRoot()
    const archivePath = join(root, "fixture.zip")
    const destination = join(root, "extract")
    const attemptedCommands: string[] = []

    await writeFile(archivePath, createZipArchive([{ name: "runtime/bin/tool.cmd", contents: "tool" }]))

    await extractZipArchive(archivePath, destination, {
      platform: "win32",
      runCommand: async (command: string, args: string[]) => {
        attemptedCommands.push(command)

        if (command !== "tar.exe") {
          throw new Error(`Unexpected fallback command: ${command}`)
        }

        await mkdir(join(destination, "runtime", "bin"), { recursive: true })
        await writeFile(join(destination, "runtime", "bin", "tool.cmd"), "tool")
        return {
          command,
          args,
          stdout: "",
          stderr: "",
          exitCode: 0,
          timedOut: false,
        }
      },
    })

    expect(attemptedCommands).toEqual(["tar.exe"])
    await expect(readdir(join(destination, "runtime", "bin"))).resolves.toEqual(["tool.cmd"])
  })

  it("falls back through Windows native extractors before using the Node zip extractor", async () => {
    const root = await makeTempRoot()
    const archivePath = join(root, "fixture.zip")
    const destination = join(root, "extract")
    const attemptedCommands: string[] = []

    await writeFile(archivePath, createZipArchive([{ name: "runtime/bin/tool.cmd", contents: "tool" }]))

    await extractZipArchive(archivePath, destination, {
      platform: "win32",
      runCommand: async (command: string) => {
        attemptedCommands.push(command)
        throw new Error(`${command} unavailable`)
      },
    })

    expect(attemptedCommands).toEqual(["tar.exe", "tar", "pwsh", "powershell.exe", "powershell"])
    await expect(readdir(join(destination, "runtime", "bin"))).resolves.toEqual(["tool.cmd"])
  })
})

describe("built-in zip extraction (non-Windows)", () => {
  it("extracts deflated and stored entries, directories, and skips macOS metadata", async () => {
    const root = await makeTempRoot()
    const archivePath = join(root, "fixture.zip")
    const destination = join(root, "extract")

    await writeFile(
      archivePath,
      createZipArchive([
        { name: "pkg/", contents: "" },
        { name: "pkg/lib/deflated.txt", contents: "hello deflated ".repeat(500), compress: true },
        { name: "pkg/lib/stored.txt", contents: "hello stored" },
        { name: "__MACOSX/pkg/._stored.txt", contents: "junk" },
      ]),
    )

    await extractZipArchive(archivePath, destination, { platform: "linux" })

    await expect(readFile(join(destination, "pkg", "lib", "deflated.txt"), "utf8")).resolves.toBe("hello deflated ".repeat(500))
    await expect(readFile(join(destination, "pkg", "lib", "stored.txt"), "utf8")).resolves.toBe("hello stored")
    await expect(readdir(destination)).resolves.toEqual(["pkg"])
  })

  it("extracts a large multi-entry deflated archive completely", async () => {
    const root = await makeTempRoot()
    const archivePath = join(root, "large.zip")
    const destination = join(root, "extract")
    const entries = Array.from({ length: 60 }, (_, index) => ({
      name: `dlls/module-${index}.bin`,
      contents: Buffer.alloc(256 * 1024, index),
      compress: true,
    }))

    await writeFile(archivePath, createZipArchive(entries))
    await extractZipArchive(archivePath, destination, { platform: "linux" })

    const extracted = await readdir(join(destination, "dlls"))
    expect(extracted).toHaveLength(60)
    const last = await readFile(join(destination, "dlls", "module-59.bin"))
    expect(last.length).toBe(256 * 1024)
    expect(last.every((byte) => byte === 59)).toBe(true)
  })

  it("rejects entries that escape the destination directory", async () => {
    const root = await makeTempRoot()
    const archivePath = join(root, "evil.zip")
    const destination = join(root, "extract")

    await writeFile(archivePath, createZipArchive([{ name: "../escaped.txt", contents: "nope" }]))

    await expect(extractZipArchive(archivePath, destination, { platform: "linux" })).rejects.toThrow(/unsafe entry path/)
    await expect(readdir(root)).resolves.not.toContain("escaped.txt")
  })

  it("rejects an entry whose CRC-32 does not match its contents", async () => {
    const root = await makeTempRoot()
    const archivePath = join(root, "corrupt.zip")
    const destination = join(root, "extract")
    const archive = createZipArchive([{ name: "bin/tool", contents: "original-bytes" }])
    const payloadOffset = archive.indexOf(Buffer.from("original-bytes"))
    archive.write("tampered-bytes", payloadOffset)

    await writeFile(archivePath, archive)

    await expect(extractZipArchive(archivePath, destination, { platform: "linux" })).rejects.toThrow(/CRC-32 mismatch/)
  })
})

async function makeTempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "hagiscript-zip-extract-"))
  tempRoots.push(root)
  return root
}
