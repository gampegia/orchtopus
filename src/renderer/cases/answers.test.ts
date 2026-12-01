import { describe, expect, it } from 'vitest';
import type { Question } from '../../shared/api-types';
import { allAnswered, buildAnswers, emptyPicks, togglePick, type QuestionPick } from './answers';

// Shape of the recorded AskUserQuestion fixture (tooling/fake-claude/fixtures/2.1.332):
// `answers` is keyed by the question text; the value is the option label.
const colour: Question = {
  question: 'Do you prefer red or blue?',
  header: 'Color',
  options: [
    { label: 'Red', description: 'Choose red' },
    { label: 'Blue', description: 'Choose blue' },
  ],
  multiSelect: false,
};

const toppings: Question = {
  question: 'Which toppings?',
  header: 'Toppings',
  options: [
    { label: 'Cheese', description: 'Cheese' },
    { label: 'Olives', description: 'Olives' },
    { label: 'Basil', description: 'Basil' },
  ],
  multiSelect: true,
};

const pick = (selected: string[], other = ''): QuestionPick => ({ selected, other });

describe('buildAnswers', () => {
  it('keys the answers by question text', () => {
    expect(buildAnswers([colour], [pick(['Red'])])).toEqual({
      'Do you prefer red or blue?': 'Red',
    });
  });

  it('joins multi-select labels with ", " in option order', () => {
    expect(buildAnswers([toppings], [pick(['Basil', 'Cheese'])])).toEqual({
      'Which toppings?': 'Cheese, Basil',
    });
  });

  it('lets the Other text replace the pick', () => {
    expect(buildAnswers([colour], [pick(['Red'], '  green  ')])).toEqual({
      'Do you prefer red or blue?': 'green',
    });
  });

  it('leaves an unanswered question out', () => {
    expect(buildAnswers([colour, toppings], [pick([]), pick(['Olives'])])).toEqual({
      'Which toppings?': 'Olives',
    });
  });
});

describe('allAnswered and togglePick', () => {
  it('needs an answer for every question; Other text counts', () => {
    expect(allAnswered([colour, toppings], [pick(['Red']), pick([])])).toBe(false);
    expect(allAnswered([colour, toppings], [pick(['Red']), pick([], 'none')])).toBe(true);
    expect(allAnswered([colour], [pick([], '   ')])).toBe(false);
  });

  it('a single-select pick replaces, a multi-select pick toggles', () => {
    expect(togglePick(colour, pick(['Red']), 'Blue').selected).toEqual(['Blue']);
    expect(togglePick(colour, pick(['Red']), 'Red').selected).toEqual(['Red']);
    expect(togglePick(toppings, pick(['Cheese']), 'Basil').selected).toEqual(['Cheese', 'Basil']);
    expect(togglePick(toppings, pick(['Cheese', 'Basil']), 'Cheese').selected).toEqual(['Basil']);
  });

  it('starts with one empty pick per question', () => {
    expect(emptyPicks([colour, toppings])).toEqual([pick([]), pick([])]);
  });
});
