import { it } from 'vitest';
import * as fc from 'fast-check';

/**
 * The seed is fixed, so a run says the same thing twice. `PROPERTY_SEED=<n>` tries other inputs and
 * `PROPERTY_RUNS=<n>` that many times as many of them.
 */
const seed = Number(process.env.PROPERTY_SEED ?? 20261222);
const times = Number(process.env.PROPERTY_RUNS ?? 1);

type Arbitraries<T> = { [K in keyof T]: fc.Arbitrary<T[K]> };

/** A test: `holds` must neither throw nor return false for any input the arbitraries make. */
export function forAll<T extends [unknown, ...unknown[]]>(
  name: string,
  arbitraries: Arbitraries<T>,
  holds: (...input: T) => boolean | void | Promise<boolean | void>,
  { runs = 100, timeout, examples }: { runs?: number; timeout?: number; examples?: NoInfer<T>[] } = {},
): void {
  const property = fc.property(...arbitraries as Arbitraries<T>, ((...input: T) => holds(...input)) as never);
  // With a mistake put back (scripts/mutants.mjs) it is enough that it fails: no smaller input is looked for.
  it(name, () => fc.assert(property as fc.Property<T>, { seed, numRuns: runs * times, examples, endOnFailure: Boolean(process.env.MUTANT) }), timeout);
}
