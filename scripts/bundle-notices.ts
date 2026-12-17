import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

/** Ship the license texts of dependencies actually included by Bun. */
export async function bundleNotices(root: string, meta: Bun.BuildMetafile): Promise<string> {
  const packages = new Set<string>();
  for (const input of Object.keys(meta.inputs)) {
    const path = input.replaceAll('\\', '/');
    const dependency = path.match(/^(.*\bnode_modules\/(?:@[^/]+\/)?[^/]+)\//);
    if (dependency) packages.add(resolve(root, dependency[1]!));
  }
  if (!packages.size) throw new Error('Bundle has no dependency metadata');
  const sections: string[] = [];
  for (const path of packages) {
    const { name, version } = JSON.parse(await readFile(join(path, 'package.json'), 'utf8'));
    const files = name === 'typescript' ? ['LICENSE.txt', 'ThirdPartyNoticeText.txt'] : ['LICENSE'];
    const notes = [name + '@' + version];
    if (name === 'typescript') {
      notes.push('DOG resolves the bundled TypeScript parser’s CommonJS paths at runtime.');
    }
    for (const file of files) notes.push((await readFile(join(path, file), 'utf8')).trim());
    sections.push(notes.join('\n\n'));
  }
  return sections.sort().join('\n\n' + '-'.repeat(72) + '\n\n') + '\n';
}
