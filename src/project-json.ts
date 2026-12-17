import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { z } from 'zod/v4';
import { canonicalRoot } from './project-artifacts';

export const projectJsonReferenceSchema = z.strictObject({
  path: z.string().min(1).max(4000),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

export function readVerifiedProjectJson(
  rootPath: string, reference: z.infer<typeof projectJsonReferenceSchema>, maxBytes: number, label: string,
): unknown {
  return JSON.parse(readVerifiedProjectText(rootPath, reference, maxBytes, label).replace(/^\uFEFF/, ''));
}

export function readVerifiedProjectText(
  rootPath: string, reference: z.infer<typeof projectJsonReferenceSchema>, maxBytes: number, label: string,
): string {
  const root = canonicalRoot(rootPath);
  const path = resolve(root, reference.path);
  const scoped = relative(root, path);
  if (isAbsolute(reference.path) || !scoped || scoped === '..' || scoped.startsWith('..' + sep)) {
    throw new Error(`${label} must be a regular file inside the project`);
  }
  const before = lstatSync(path);
  if (!before.isFile() || realpathSync(path) !== path) {
    throw new Error(`${label} must be a regular file inside the project`);
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.dev !== before.dev || info.ino !== before.ino || realpathSync(path) !== path) {
      throw new Error(`${label} changed while being opened`);
    }
    if (info.size < 1 || info.size > maxBytes) throw new Error(`${label} must fit within ${maxBytes} bytes`);
    const bytes = Buffer.alloc(info.size + 1);
    let size = 0;
    while (size < bytes.length) {
      const next = readSync(fd, bytes, size, bytes.length - size, null);
      if (next === 0) break;
      size += next;
    }
    if (size !== info.size) throw new Error(`${label} changed while being read`);
    const content = bytes.subarray(0, size);
    if (createHash('sha256').update(content).digest('hex') !== reference.sha256) {
      throw new Error(`${label} digest mismatch`);
    }
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content);
  } finally {
    closeSync(fd);
  }
}
