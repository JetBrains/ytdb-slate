import { constants, closeSync, fstatSync, openSync, readSync } from "node:fs"

export function decodeText(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes)
}

export function readText(path: string, limit: number, singleLink = false): string {
  return decodeText(readBytes(path, limit, singleLink))
}

export function readBytes(path: string, limit: number, singleLink = false): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || (singleLink && stat.nlink !== 1) || stat.size > limit) {
      throw new Error("Invalid input file")
    }
    const bytes = Buffer.alloc(stat.size + 1)
    let length = 0
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, length)
      if (!count) break
      length += count
    }
    if (length !== stat.size) throw new Error("Input size changed")
    return bytes.subarray(0, length)
  } finally {
    closeSync(fd)
  }
}
