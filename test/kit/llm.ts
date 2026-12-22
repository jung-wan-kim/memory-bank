/**
 * Stand-in for the model behind src/llm.ts; everything else there stays real:
 * vi.mock('../src/llm.js', async (real) => ({ ...(await real<object>()), callHaiku: (await import('./kit/llm.js')).callHaiku }));
 */
type Answer = string | object | Error;
export const model: {
  /** What it was asked: the instructions and the text. */
  asked: Array<{ system: string; text: string }>;
  /** What it says: a text, a value to be written as JSON, or a failure. */
  answer: (text: string, system: string) => Answer | Promise<Answer>;
} = { asked: [], answer: () => '' };

export async function callHaiku(system: string, text: string): Promise<string> {
  model.asked.push({ system, text });
  const answer = await model.answer(text, system);
  if (answer instanceof Error) throw answer;
  return typeof answer === 'string' ? answer : JSON.stringify(answer);
}
