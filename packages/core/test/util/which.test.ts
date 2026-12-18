import { describe, expect, test } from "bun:test"
import { lstatSync } from "fs"
import fs from "fs/promises"
import path from "path"
import { which } from "@opencode/core/util/which"
import { appExecutionAlias } from "../fixture/app-execution-alias"
import { tmpdir } from "../fixture/tmpdir"

const alias = appExecutionAlias()

// A protected app installation can put a directory on PATH that Windows refuses to traverse.
const blocked =
  alias &&
  process.env.PATH?.split(path.delimiter).find((dir) => {
    if (!dir) return false
    try {
      lstatSync(path.join(dir, alias.name), { throwIfNoEntry: false })
      return false
    } catch (error) {
      return error instanceof Error && "code" in error && ["EUNKNOWN", "EACCES", "EPERM"].includes(String(error.code))
    }
  })

async function cmd(dir: string, name: string, exec = true) {
  const ext = process.platform === "win32" ? ".cmd" : ""
  const file = path.join(dir, name + ext)
  const body = process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n"
  await fs.writeFile(file, body)
  if (process.platform !== "win32") {
    await fs.chmod(file, exec ? 0o755 : 0o644)
  }
  return file
}

function env(PATH: string): NodeJS.ProcessEnv {
  return {
    PATH,
    PATHEXT: process.env["PATHEXT"],
  }
}

function envPath(Path: string): NodeJS.ProcessEnv {
  return {
    Path,
    PathExt: process.env["PathExt"] ?? process.env["PATHEXT"],
  }
}

function same(a: string | null, b: string) {
  if (process.platform === "win32") {
    expect(a?.toLowerCase()).toBe(b.toLowerCase())
    return
  }

  expect(a).toBe(b)
}

describe("util.which", () => {
  test("returns null when command is missing", () => {
    expect(which("opencode-missing-command-for-test")).toBeNull()
  })

  test("uses first PATH match", async () => {
    await using tmp = await tmpdir()
    const a = path.join(tmp.path, "a")
    const b = path.join(tmp.path, "b")
    await fs.mkdir(a)
    await fs.mkdir(b)
    const first = await cmd(a, "dupe")
    await cmd(b, "dupe")

    same(which("dupe", env([a, b].join(path.delimiter))), first)
  })

  test("returns null for non-executable file on unix", async () => {
    if (process.platform === "win32") return

    await using tmp = await tmpdir()
    const bin = path.join(tmp.path, "bin")
    await fs.mkdir(bin)
    await cmd(bin, "noexec", false)

    expect(which("noexec", env(bin))).toBeNull()
  })

  test("uses PATHEXT on windows", async () => {
    if (process.platform !== "win32") return

    await using tmp = await tmpdir()
    const bin = path.join(tmp.path, "bin")
    await fs.mkdir(bin)
    const file = path.join(bin, "pathext.CMD")
    await fs.writeFile(file, "@echo off\r\n")

    expect(which("pathext", { PATH: bin, PATHEXT: ".CMD" })).toBe(file)
  })

  // Skipped where no Microsoft Store app is installed for the user; see the fixture.
  test.skipIf(!alias)("finds a Microsoft Store app execution alias on windows", () => {
    same(which(path.parse(alias!.name).name, env(alias!.dir)), alias!.file)
  })

  test.skipIf(!alias || !blocked)("skips inaccessible PATH entries when looking for Windows app aliases", () => {
    const name = path.parse(alias!.name).name
    expect(which(name, env(blocked!))).toBeNull()
    same(which(name, env([blocked, alias!.dir].join(path.delimiter))), alias!.file)
  })

  test("uses Windows Path casing fallback", async () => {
    if (process.platform !== "win32") return

    await using tmp = await tmpdir()
    const bin = path.join(tmp.path, "bin")
    await fs.mkdir(bin)
    const file = await cmd(bin, "mixed")

    same(which("mixed", envPath(bin)), file)
  })
})
