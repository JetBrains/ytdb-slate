import { execFileSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { closeSync, linkSync, openSync, readFileSync, readdirSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { isAbsolute, join, relative, sep } from "node:path"
import { isDeepStrictEqual as sameJson } from "node:util"
import { parseUniqueJson, record } from "./decision-connection.mts"
import { readText } from "./decision-file.mts"

export { sameJson }

export const resultRefusal = "invalid benchmark result entries"
export const folderRefusal = "invalid benchmark results folder"
export const resultWriteStop = "cannot keep benchmark run result"
const resultBytes = 64 * 1024 * 1024

export const digestJson = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")

export function toolRevision() {
  const hash = createHash("sha256")
  for (const file of ["decision-benchmark.mts", "decision-benchmark-measures.mts", "decision-benchmark-results.mts",
    "decision-connection.mts", "decision-file.mts", "decision-methods.mts", "run-decision-tests.mts"]) {
    hash.update(digestJson([file, createHash("sha256").update(readFileSync(new URL(file, import.meta.url))).digest("hex")]))
  }
  return hash.digest("hex")
}

export function resultsFolder(root: string, input: string) {
  const folder = realpathSync(input)
  const directory = statSync(folder, { bigint: true })
  if (!directory.isDirectory()) throw new Error(folderRefusal)
  const git = (...args: string[]) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(execFileSync("git", args, {
    cwd: root, env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT },
    timeout: 5000, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1024 * 1024,
  }))
  const registered = git("worktree", "list", "--porcelain", "-z").split("\0\0")
  if (registered.pop() !== "" || !registered.length) throw new Error(folderRefusal)
  const worktrees = registered.flatMap(entry => {
    const field = entry.split("\0", 1)[0]!
    const path = field.slice("worktree ".length)
    if (!field.startsWith("worktree ") || !isAbsolute(path)) throw new Error(folderRefusal)
    try {
      return [path, realpathSync(path)]
    } catch (error) {
      // Git can still list a deleted worktree.
      if (record(error)?.code !== "ENOENT") throw error
      return [path]
    }
  })
  const protectedPaths = [root, ...["--show-toplevel", "--git-dir", "--git-common-dir"].map(option =>
    realpathSync(git("rev-parse", "--path-format=absolute", option).replace(/\n$/u, ""))), ...worktrees]
  for (const path of protectedPaths) {
    const inside = relative(path, folder)
    if (!inside || !isAbsolute(inside) && inside !== ".." && !inside.startsWith(".." + sep)) throw new Error(folderRefusal)
  }
  return { folder, unchanged() {
    const current = statSync(folder, { bigint: true })
    return current.dev === directory.dev && current.ino === directory.ino && realpathSync(folder) === folder
  } }
}

export function keptResults<T>(location: ReturnType<typeof resultsFolder>, measurement: Record<string, unknown>, count: number,
  validate: (run: unknown, index: number) => T) {
  const { folder, unchanged } = location
  const name = (index: number) => `run-${index + 1}.json`
  const names = new Map(Array.from({ length: count }, (_, index) => [name(index), index]))
  const binding = (index: number) => ({ ...measurement, slot: index + 1 })
  const loaded = new Map<number, T>()
  if (!unchanged()) throw new Error(resultRefusal)
  for (const entry of readdirSync(folder)) {
    const index = names.get(entry)
    if (index === undefined) throw new Error(resultRefusal)
    // The folder is trusted. A digest detects corruption, not deliberate replacement.
    const file = record(parseUniqueJson(readText(join(folder, entry), resultBytes, true)))
    if (!file || Object.keys(file).length !== 3 || !sameJson(file.binding, binding(index)) ||
      !Object.hasOwn(file, "run") || file.digest !== digestJson([file.binding, file.run])) throw new Error(resultRefusal)
    loaded.set(index, validate(file.run, index))
  }
  return { loaded, write(index: number, run: unknown) {
    const key = binding(index)
    const data = JSON.stringify({ binding: key, digest: digestJson([key, run]), run }) + "\n"
    if (Buffer.byteLength(data) > resultBytes || !unchanged()) throw new Error(resultWriteStop)
    const temporary = join(folder, `.run-${randomUUID()}.tmp`)
    let created = false
    try {
      const fd = openSync(temporary, "wx", 0o600)
      created = true
      try {
        writeFileSync(fd, data)
      } finally {
        closeSync(fd)
      }
      if (!unchanged()) throw new Error(resultWriteStop)
      // Publish the whole file without replacing any existing directory entry.
      linkSync(temporary, join(folder, name(index)))
    } finally {
      if (created && unchanged()) unlinkSync(temporary)
    }
  } }
}
