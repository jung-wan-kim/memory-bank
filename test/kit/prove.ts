import { it } from 'vitest';
import type { Bool, Context, Model } from 'z3-solver';

type Z3 = Context<'proof'>;
let loaded: Promise<Z3> | undefined;
const z3 = (): Promise<Z3> => loaded ??= import('z3-solver').then(async ({ init }) => (await init()).Context('proof'));

/**
 * A test that proves `claim` for every value of its unknowns: z3 is asked for values that make it false and has to
 * answer that there are none. Take the numbers of the claim from the code itself, so that it is about the code.
 *
 *   proves('two waits fit into the budget', ({ Int, And, Implies }) => {
 *     const wait = Int.const('wait');
 *     return Implies(And(wait.ge(0), wait.le(WAIT_MS)), wait.mul(2).le(BUDGET_MS));
 *   });
 */
export function proves(name: string, claim: (z: Z3) => Bool<'proof'>, timeout = 60_000): void {
  it(`${name} (z3: every value)`, async () => {
    const z = await z3();
    const counterexample = await valuesFor(z, z.Not(claim(z)));
    if (counterexample) throw new Error(`false for ${counterexample.toString()}`);
  }, timeout);
}

/** Values that make `wanted` true, or null when there are none. */
export async function valuesFor(z: Z3, wanted: Bool<'proof'>): Promise<Model<'proof'> | null> {
  const solver = new z.Solver();
  solver.add(wanted);
  const answer = await solver.check();
  if (answer === 'unknown') throw new Error(`z3 gave up: ${solver.reasonUnknown()}`);
  return answer === 'sat' ? solver.model() : null;
}
