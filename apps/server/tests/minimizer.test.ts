import { describe, expect, it } from 'vitest';
import { minimizeSteps } from '../src/engine/minimizer.js';

/** Minimizes letters with a simple rule in place of real API replays. */
const minimize = (steps: string, fails: (steps: string) => boolean) =>
  minimizeSteps([...steps], async (candidate) => ({
    replayId: candidate.join(''),
    outcome: fails(candidate.join('')) ? 'reproduced' : 'not_reproduced',
  }));

describe('minimizer', () => {
  it('keeps only the steps the failure needs, in order', async () => {
    const result = await minimize('abcdef', (steps) => /b.*e/.test(steps));
    expect(result).toMatchObject({ steps: ['b', 'e'], keptSteps: [2, 5], status: 'one_minimal' });
  });

  it('tests earlier steps again after a later step is removed', async () => {
    // "p" is needed only while "q" is present, so one pass would wrongly keep it.
    const result = await minimize(
      'pqx',
      (steps) => steps.includes('x') && (steps.includes('p') || !steps.includes('q')),
    );
    expect(result.steps).toEqual(['x']);
  });

  it('is 1-minimal, but not always the shortest', async () => {
    const fails = (steps: string) => steps.includes('de') || steps.includes('abc');
    const result = await minimize('deabc', fails);
    expect(result).toMatchObject({ steps: ['a', 'b', 'c'], status: 'one_minimal' });
    expect(fails('de')).toBe(true); // shorter, but not reachable by single removals
  });

  it('reports incomplete when replays run out', async () => {
    let left = 2;
    const result = await minimizeSteps([...'abcd'], async () =>
      left-- > 0 ? { replayId: 'r', outcome: 'reproduced' } : 'replay_limit',
    );
    expect(result).toMatchObject({
      steps: ['c', 'd'],
      status: 'incomplete',
      incompleteReason: 'replay_limit',
    });
  });

  it('does not claim a step is necessary after an inconclusive replay', async () => {
    const result = await minimizeSteps([...'ab'], async (candidate) => ({
      replayId: 'r',
      outcome: candidate[0] === 'b' ? 'inconclusive' : 'not_reproduced',
    }));
    expect(result).toMatchObject({
      steps: ['a', 'b'],
      status: 'incomplete',
      incompleteReason: 'inconclusive_replay',
    });
  });
});
