import { useState, type ReactNode } from 'react';
import { describeWork, isWaiting, stepsOf, stepsStatus, type TranscriptItem, type WorkItem } from '@mitram/core/protocol/steps';
import { Icon } from './Icon';

interface Props {
  work: WorkItem;
  renderItem: (item: TranscriptItem) => ReactNode;
}

/**
 * What the agent did and said before its latest message, folded to one line so a long task reads
 * as its latest message. Click to see it all. Anything waiting for approval stays in view.
 */
export function WorkGroup({ work, renderItem }: Props) {
  const [open, setOpen] = useState(false);
  const steps = stepsOf(work);
  const label = describeWork(work);
  const status = stepsStatus(steps);
  const waiting = steps.some(isWaiting);

  return (
    <div className={`step-group work-group ${status}`} role="group" aria-label={label}>
      <button className="step-group-head" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <span className={`chevron${open ? ' open' : ''}`}>
          <Icon name="chevron" size={12} />
        </span>
        <span className="step-group-label" title={label}>
          {label}
        </span>
        {steps.length > 0 && (
          <span className="step-group-count">
            {steps.length} step{steps.length === 1 ? '' : 's'}
          </span>
        )}
        {status === 'error' && (
          <span className="status error" role="img" aria-label="Some steps failed" title="Some steps failed">
            <Icon name="alert" size={13} />
          </span>
        )}
      </button>
      {(open || waiting) && <div className="step-list work-list">{work.items.map(renderItem)}</div>}
    </div>
  );
}
