/** Bundled DOG skill provider for the DSH skill registry. */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Rank reserved for provider-bundled skills in the DSH filesystem provider. */
const BUNDLED_SKILL_RANK = 600;

export interface DshSkillControl {
  invalidate(): void;
}

export interface DshSkillResourceBase {
  kind: 'directory';
  path: string;
}

export interface DshSkillCandidate {
  readonly name: string;
  readonly description: string;
  readonly invocation: { modelInvocable: boolean; userInvocable: boolean };
  readonly provider: string;
  readonly source: string;
  readonly rank: number;
  readonly resourceBase: DshSkillResourceBase;
  readonly locator: string;
}

export interface DshSkillOptions {
  readonly signal?: AbortSignal;
}

export interface DshSkillProvider {
  readonly name: string;
  list(options: DshSkillOptions): Promise<{ candidates: DshSkillCandidate[]; complete: boolean }>;
  get(candidate: DshSkillCandidate, options: DshSkillOptions): Promise<Record<string, unknown> | undefined>;
}

export interface DshSkillsService {
  registerProvider(factory: (control: DshSkillControl) => DshSkillProvider): unknown;
}

type SkillRead =
  | { kind: 'loaded'; description: string; content: string }
  | { kind: 'failed'; error: unknown };

function frontmatterValue(frontmatter: string, key: string): string | undefined {
  const lines = frontmatter.split(/\r?\n/);
  const index = lines.findIndex(line => line.startsWith(`${key}:`));
  if (index < 0) return undefined;
  const inline = lines[index]?.slice(key.length + 1).trim() ?? '';
  if (inline !== '' && inline !== '>' && inline !== '|' && inline !== '>-' && inline !== '|-') return inline;
  const block: string[] = [];
  for (const line of lines.slice(index + 1)) {
    if (line.trim() === '' || /^\s+\S/u.test(line)) block.push(line.trim());
    else break;
  }
  return block.join(' ').trim() || undefined;
}

function parseSkill(raw: string): { description: string; content: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(raw);
  if (match?.[1] === undefined) throw new Error('dog skill: SKILL.md has no YAML frontmatter');
  const description = frontmatterValue(match[1], 'description');
  if (description === undefined || description === '') throw new Error('dog skill: SKILL.md has no description');
  return { description, content: raw.slice(match[0].length).trim() };
}

async function readSkill(directory: string, signal?: AbortSignal): Promise<SkillRead> {
  try {
    const raw = await readFile(join(directory, 'SKILL.md'), { encoding: 'utf8', signal });
    return { kind: 'loaded', ...parseSkill(raw) };
  } catch (error) {
    if (signal?.aborted === true) throw error;
    return { kind: 'failed', error };
  }
}

/**
 * Register the DOG skill from the bundle's `skills/dog` directory. The body is
 * re-read for every load so an edited checkout needs no version bump.
 */
export function registerDogSkill(skills: DshSkillsService, directory: string, warn?: (message: string) => void): void {
  const normalized = directory.replace(/[\\/]+$/u, '').split(/[\\/]+/u).join('/');
  skills.registerProvider((control) => ({
    name: 'dog',
    async list(options) {
      const read = await readSkill(normalized, options.signal);
      if (read.kind === 'failed') {
        warn?.(`dog skill is unavailable: ${String(read.error)}`);
        control.invalidate();
        return { candidates: [], complete: false };
      }
      return {
        candidates: [{
          name: 'dog',
          description: read.description,
          invocation: { modelInvocable: true, userInvocable: true },
          provider: 'dog',
          source: 'bundled',
          rank: BUNDLED_SKILL_RANK,
          resourceBase: { kind: 'directory', path: normalized },
          locator: `${normalized}/SKILL.md`,
        }],
        complete: true,
      };
    },
    async get(candidate, options) {
      const read = await readSkill(normalized, options.signal);
      if (read.kind === 'failed') {
        warn?.(`dog skill is unavailable: ${String(read.error)}`);
        control.invalidate();
        return undefined;
      }
      const { rank: _rank, locator: _locator, ...summary } = candidate;
      return { ...summary, content: read.content };
    },
  }));
}
