'use client';

import { Check } from 'lucide-react';
import * as React from 'react';
import { cn } from '../lib/utils';
import { useUiLabels } from './locale';

export interface StepperStep {
  key: string;
  label: string;
  /** Reachable = the customer may click back to it. */
  href?: string;
}

export interface StepperProps {
  steps: StepperStep[];
  /** 0-based index of the current step. */
  current: number;
  /** Renders each reachable step as a link. Supply your router's Link. */
  renderLink?: (step: StepperStep, children: React.ReactNode, className: string) => React.ReactNode;
  className?: string;
  stepLabel?: (n: number, total: number) => string;
}

/** The wizard header (§8): numbered dots, done ticks, current highlighted, later ones muted. */
export function Stepper({ steps, current, renderLink, className, stepLabel }: StepperProps) {
  const labels = useUiLabels();
  const list = React.useRef<HTMLOListElement>(null);
  // The current step shows its name only when the whole row then fits. The header's other
  // controls grow with the language, and a name that pushed the last step out of sight
  // was worse than no name. Asked again whenever the row's width, the step or the labels change.
  const [named, setNamed] = React.useState(true);
  const [width, setWidth] = React.useState(0);
  const labelsKey = steps.map((s) => s.label).join('|');
  React.useEffect(() => {
    const ol = list.current;
    if (!ol || typeof ResizeObserver === 'undefined') return;
    const watch = new ResizeObserver(() => setWidth(ol.clientWidth));
    watch.observe(ol);
    return () => watch.disconnect();
  }, []);
  React.useLayoutEffect(() => {
    setNamed(true);
  }, [width, current, labelsKey]);
  React.useLayoutEffect(() => {
    const ol = list.current;
    if (!ol) return;
    if (named && ol.scrollWidth > ol.clientWidth + 1) {
      setNamed(false);
      return;
    }
    // Narrower still than the dots alone (a small phone): keep the current one in view.
    const item = ol.children[Math.min(current, steps.length - 1)] as HTMLElement | undefined;
    if (!item || ol.scrollWidth <= ol.clientWidth) return;
    // Measured on screen rather than from offsetLeft/scrollLeft, which mean different things
    // in a right-to-left row (scrollLeft runs negative there).
    const box = ol.getBoundingClientRect();
    const at = item.getBoundingClientRect();
    if (at.left < box.left) ol.scrollLeft -= box.left - at.left;
    else if (at.right > box.right) ol.scrollLeft += at.right - box.right;
  }, [named, width, current, labelsKey, steps.length]);

  return (
    <nav aria-label={labels.progress} className={cn('w-full', className)}>
      {/* `relative`: each step's `sr-only` label is absolutely positioned, and without a
          positioned scroll container it escaped the row's clip and widened a phone's page. */}
      {/* No scrollbar is drawn: the row is seven dots in a header, the current step is kept in
          view above, and a bar under it read as a broken layout. It still scrolls by touch,
          trackpad and keyboard focus. */}
      <ol ref={list} className="relative flex items-center gap-0.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {steps.map((step, i) => {
          const done = i < current;
          const active = i === current;
          const content = (
            <>
              <span
                className={cn(
                  'flex size-6 shrink-0 items-center justify-center rounded-full border text-[11px] font-semibold',
                  done && 'border-primary bg-primary text-primary-foreground',
                  active && 'border-primary bg-card text-primary ring-4 ring-primary/15',
                  !done && !active && 'border-border bg-card text-muted-foreground',
                )}
                aria-hidden
              >
                {done ? <Check className="size-3.5" /> : i + 1}
              </span>
              {/* Only the current step names itself on screen, and only when the row has room
                  (`named`). Every other name is kept for a screen reader and as a tooltip. */}
              <span className={cn('whitespace-nowrap text-xs font-medium', active && named ? 'hidden text-foreground md:inline' : 'sr-only')}>{step.label}</span>
            </>
          );
          const cls = 'flex shrink-0 items-center gap-2 rounded-md px-1 py-1';
          return (
            <li key={step.key} title={active && named ? undefined : step.label} className={cn('flex items-center gap-1', i < steps.length - 1 && 'flex-1')} aria-current={active ? 'step' : undefined}>
              {done && step.href && renderLink ? (
                renderLink(step, content, cn(cls, 'hover:bg-muted'))
              ) : (
                <span className={cls}>{content}</span>
              )}
              <span className="sr-only">{(stepLabel ?? labels.step)(i + 1, steps.length)}</span>
              {i < steps.length - 1 ? <span className={cn('h-px min-w-1.5 max-w-8 flex-1', done ? 'bg-primary' : 'bg-border')} aria-hidden /> : null}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
