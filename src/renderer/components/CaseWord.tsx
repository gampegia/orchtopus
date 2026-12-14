import { TriangleAlert } from 'lucide-react';
import type { CaseKind } from '../../shared/cases';
import { kindLook } from '../cases/card-model';

/** The lamp of a case kind: a filled dot, a ring (auto-paused) or the alert icon (danger). */
export function CaseLamp({ kind }: { kind: CaseKind }): React.JSX.Element {
  const look = kindLook(kind);
  return look.alertIcon ? (
    <TriangleAlert className="icon-small" strokeWidth={1.5} data-lamp="alert" aria-hidden="true" />
  ) : (
    <span className={look.ring ? 'lamp ring' : 'lamp'} aria-hidden="true" />
  );
}

/** Lamp and the kind's word in its signal colour. Never a lamp alone. */
export function CaseWord({ kind }: { kind: CaseKind }): React.JSX.Element {
  const look = kindLook(kind);
  return (
    <span className="state-word" data-signal={look.signal}>
      <CaseLamp kind={kind} />
      <span>{look.label}</span>
    </span>
  );
}
