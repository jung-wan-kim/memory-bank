import { it } from 'vitest';
import * as fc from 'fast-check';

/**
 * The seed is fixed, so a run says the same thing twice. `PROPERTY_SEED=<n>` tries other inputs and
 * `PROPERTY_RUNS=<n>` that many times as many of them.
 */
const seed = Number(process.env.PROPERTY_SEED ?? 20261222);
const times = Number(process.env.PROPERTY_RUNS ?? 1);

type Arbitraries<T> = { [K in keyof T]: fc.Arbitrary<T[K]> };

/** Every list of up to `longest` of these. */
export const everyList = <T>(of: readonly T[], longest: number): T[][] =>
  (longest === 0 ? [[]] : [[], ...of.flatMap((one) => everyList(of, longest - 1).map((rest) => [one, ...rest]))]);
/** Every record that has one of the values given for each field. */
export const everyOf = <T extends object>(values: { [K in keyof T]: ReadonlyArray<T[K]> }): T[] =>
  Object.entries<readonly unknown[]>(values).reduce((all, [name, ones]) => all.flatMap((one) => ones.map((value) => ({ ...one, [name]: value }))), [{}]) as T[];

/** The databases of a run, closed when it ends: nothing tells the garbage collector how large they are, and there are hundreds. */
export const databases: Array<{ close(): unknown }> = [];
const closeThem = fc.afterEach(() => { for (const db of databases.splice(0)) db.close(); });

/** A test: `holds` must neither throw nor return false for all the examples, nor for any input the arbitraries make. */
export function forAll<T extends [unknown, ...unknown[]]>(
  name: string,
  arbitraries: Arbitraries<T>,
  holds: (...input: T) => boolean | void | Promise<boolean | void>,
  { runs = 100, timeout = 120_000, examples = [] }: { runs?: number; timeout?: number; examples?: NoInfer<T>[] } = {},
): void {
  const property = fc.property(...arbitraries as Arbitraries<T>, ((...input: T) => holds(...input)) as never);
  // With a mistake put back (scripts/mutants.mjs) it is enough that it fails: no smaller input is looked for.
  const how = { seed, numRuns: runs * times + examples.length, examples, endOnFailure: Boolean(process.env.MUTANT), plugins: [closeThem] };
  it(name, () => { databases.length = 0; return fc.assert(property as fc.Property<T>, how); }, timeout * times); // what is open before is not of a run
}
