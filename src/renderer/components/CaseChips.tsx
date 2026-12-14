import { EyeOff, FolderOutput, Layers, Repeat, ShieldOff, type LucideIcon } from 'lucide-react';
import type { CardChip } from '../cases/card-model';

const ICON: Record<CardChip['id'], LucideIcon> = {
  asked: Repeat,
  outside: FolderOutput,
  hidden: EyeOff,
  sandbox: ShieldOff,
  background: Layers,
};

/** Neutral fact chips: an icon and words, never a signal colour (spec 4.1, DESIGN.md principle 4). */
export function CaseChips({ chips }: { chips: readonly CardChip[] }): React.JSX.Element | null {
  if (chips.length === 0) return null;
  return (
    <ul className="case-chips">
      {chips.map((chip) => {
        const Icon = ICON[chip.id];
        return (
          <li key={chip.id} className="case-chip" data-chip={chip.id}>
            <Icon className="icon-tiny" strokeWidth={1.5} aria-hidden="true" />
            <span>{chip.text}</span>
          </li>
        );
      })}
    </ul>
  );
}
