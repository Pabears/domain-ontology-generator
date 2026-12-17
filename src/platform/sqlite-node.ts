/**
 * Node-target shim for the bun:sqlite surface DOG uses.
 *
 * The Codex target runs on Bun; the DSH Host runs on Node 24 and `node:sqlite`.
 * The build aliases `bun:sqlite` to this module for the DSH target, so both
 * targets execute the same domain code with the same defaults.
 *
 * Covered surface: `new Database(path, {readonly, create})`, `query().get/all/run`,
 * `run`, `exec`, `transaction(...).deferred/immediate/exclusive`, `close`, and `filename`.
 */
import { DatabaseSync, type StatementSync } from 'node:sqlite';

type SqlValue = string | number | bigint | null | Uint8Array;
type Changes = { changes: number | bigint; lastInsertRowid: number | bigint };

function normalizeValue(value: unknown): SqlValue {
  if (value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint'
    || value === null || value instanceof Uint8Array) return value;
  // Bun accepts a bound array as a value envelope; JSON columns in DOG are stored as strings.
  if (Array.isArray(value)) return JSON.stringify(value);
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function normalizeBindings(params: readonly unknown[]): SqlValue[] {
  const values = params.length === 1 && Array.isArray(params[0]) ? params[0] : params;
  return values.map(normalizeValue);
}

function plainRow<T>(row: unknown): T | null {
  if (row === undefined || row === null) return null;
  return row !== null && typeof row === 'object' && !Array.isArray(row) && !(row instanceof Uint8Array)
    ? ({ ...row } as T)
    : (row as T);
}

/** Cached statement with Bun-compatible `get`, `all`, and `run` results. */
class Statement<T> {
  constructor(private readonly statement: StatementSync) {}

  get(...params: readonly unknown[]): T | null {
    return plainRow<T>(this.statement.get(...(normalizeBindings(params) as never[])));
  }

  all(...params: readonly unknown[]): T[] {
    return this.statement.all(...(normalizeBindings(params) as never[]))
      .map(row => plainRow<T>(row) as T);
  }

  run(...params: readonly unknown[]): Changes {
    return this.statement.run(...(normalizeBindings(params) as never[])) as Changes;
  }
}

type Transaction<T> = ((...args: readonly unknown[]) => T) & {
  deferred(...args: readonly unknown[]): T;
  immediate(...args: readonly unknown[]): T;
  exclusive(...args: readonly unknown[]): T;
};

/** Bun-compatible database facade over `node:sqlite`. */
export class Database {
  readonly filename: string;
  readonly #db: DatabaseSync;
  readonly #statements = new Map<string, Statement<unknown>>();
  #depth = 0;
  #closed = false;

  constructor(filename: string, options: { readonly?: boolean; create?: boolean } = {}) {
    this.filename = filename;
    this.#db = new DatabaseSync(filename, { readOnly: options.readonly === true });
  }

  query<T = Record<string, unknown>, _P extends readonly unknown[] = readonly unknown[]>(sql: string): Statement<T> {
    let statement = this.#statements.get(sql) as Statement<T> | undefined;
    if (statement === undefined) {
      statement = new Statement<T>(this.#db.prepare(sql));
      this.#statements.set(sql, statement as Statement<unknown>);
    }
    return statement;
  }

  run(sql: string, ...params: readonly unknown[]): Changes {
    return this.query(sql).run(...params);
  }

  exec(sql: string): void {
    this.#db.exec(sql);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#statements.clear();
    this.#db.close();
  }

  transaction<T>(fn: (...args: readonly unknown[]) => T): Transaction<T> {
    const invoke = (mode: 'deferred' | 'immediate' | 'exclusive', args: readonly unknown[]): T => {
      const nested = this.#depth > 0;
      const savepoint = `dog_tx_${this.#depth}`;
      this.#db.exec(nested
        ? `SAVEPOINT ${savepoint}`
        : mode === 'immediate' ? 'BEGIN IMMEDIATE' : mode === 'exclusive' ? 'BEGIN EXCLUSIVE' : 'BEGIN');
      this.#depth += 1;
      try {
        const result = fn(...args);
        if (result !== null && typeof result === 'object' && typeof (result as { then?: unknown }).then === 'function') {
          throw new Error('sqlite transaction callbacks must be synchronous');
        }
        this.#depth -= 1;
        this.#db.exec(nested ? `RELEASE ${savepoint}` : 'COMMIT');
        return result;
      } catch (error) {
        this.#depth = Math.max(0, this.#depth - 1);
        try {
          this.#db.exec(nested ? `ROLLBACK TO ${savepoint}` : 'ROLLBACK');
          if (nested) this.#db.exec(`RELEASE ${savepoint}`);
        } catch {
          // Preserve the callback failure; a broken transaction cannot report both.
        }
        throw error;
      }
    };
    const transaction = ((...args: readonly unknown[]) => invoke('deferred', args)) as Transaction<T>;
    transaction.deferred = (...args: readonly unknown[]) => invoke('deferred', args);
    transaction.immediate = (...args: readonly unknown[]) => invoke('immediate', args);
    transaction.exclusive = (...args: readonly unknown[]) => invoke('exclusive', args);
    return transaction;
  }
}
