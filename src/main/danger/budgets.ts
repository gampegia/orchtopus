// Blast-radius budgets (spec 3.4). All are settings with source O: the proposal of the research
// note's section 7 (docs/research/2026-11-29-dangerous-command-detection.md), based on probes
// that measured about 0.3 s per git call and 15,000 files per second [EV-H14].
export interface BlastBudgets {
  summaryMs: number;
  gitCallMs: number;
  walkMs: number;
  walkEntries: number;
}

export const BLAST_BUDGETS: Readonly<BlastBudgets> = {
  /** O: the whole summary, research section 7 "2 s for the whole summary". */
  summaryMs: 2000,
  /** O: one git call, research section 7 "1.5 s per git call". */
  gitCallMs: 1500,
  /** O: one tree walk, research section 7 "1.5 s ... for a tree walk". */
  walkMs: 1500,
  /** O: entries of one tree walk, research section 7 "200,000 entries for a tree walk". */
  walkEntries: 200_000,
};
