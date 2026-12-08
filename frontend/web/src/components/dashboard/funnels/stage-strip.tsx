'use client';

import { DndContext, KeyboardSensor, PointerSensor, TouchSensor, closestCenter, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { SortableContext, horizontalListSortingStrategy, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import type { StageResponse } from '@portal/schemas';
import { Button, cn } from '@portal/ui';
import { ChevronLeft, ChevronRight, GripVertical, Plus } from 'lucide-react';
import { useTranslations } from 'next-intl';
import * as React from 'react';
import { draggedOrder, movedOrder } from '@/src/dashboard/funnels-view';
import { StageTypeBadge } from './funnel-bits';

/**
 * C6 stage strip (CRM §10): the funnel's stages in order, open ones first, then Won and
 * Lost. Open stages reorder by drag (pointer, touch, or the handle with the keyboard) and by
 * the two step buttons, which are the plain path on a phone and for anyone who does not
 * drag. Won and Lost stay last and do not move.
 */
export function StageStrip({
  stages,
  selectedId,
  dirtyIds,
  canEdit,
  canAdd,
  busy,
  onSelect,
  onReorder,
  onAdd,
}: {
  stages: StageResponse[];
  selectedId: string | null;
  dirtyIds: ReadonlySet<string>;
  canEdit: boolean;
  canAdd: boolean;
  busy: boolean;
  onSelect: (stageId: string) => void;
  onReorder: (openIds: string[]) => void;
  onAdd: () => void;
}) {
  const t = useTranslations('dashboard.funnels.strip');
  const open = stages.filter((s) => s.type === 'open');
  const terminal = stages.filter((s) => s.type !== 'open');
  const openIds = open.map((s) => s.id);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    // A press-and-hold, so a finger scrolling the page past the strip does not pick a stage up.
    useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const wide = useWide();

  function onDragEnd(event: DragEndEvent) {
    if (!event.over) return;
    const next = draggedOrder(openIds, String(event.active.id), String(event.over.id));
    if (next) onReorder(next);
  }

  return (
    <section aria-label={t('label')} className="flex flex-col gap-2">
      <ol className="flex flex-col gap-2 lg:flex-row lg:flex-wrap lg:items-stretch">
        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
          <SortableContext items={openIds} strategy={wide ? horizontalListSortingStrategy : verticalListSortingStrategy} disabled={!canEdit || busy}>
            {open.map((stage, index) => (
              <SortableStage
                key={stage.id}
                stage={stage}
                index={index}
                selected={stage.id === selectedId}
                dirty={dirtyIds.has(stage.id)}
                canEdit={canEdit}
                busy={busy}
                onSelect={() => onSelect(stage.id)}
                onStep={(by) => {
                  const next = movedOrder(openIds, stage.id, by);
                  if (next) onReorder(next);
                }}
                first={index === 0}
                last={index === open.length - 1}
              />
            ))}
          </SortableContext>
        </DndContext>
        {canEdit ? (
          <li className="flex lg:w-36">
            <Button variant="outline" className="h-full min-h-11 w-full border-dashed" onClick={onAdd} disabled={!canAdd || busy}>
              <Plus /> {t('add')}
            </Button>
          </li>
        ) : null}
        {terminal.map((stage) => (
          <li key={stage.id} className="lg:w-44">
            <StageCard stage={stage} selected={stage.id === selectedId} dirty={dirtyIds.has(stage.id)} onSelect={() => onSelect(stage.id)} />
          </li>
        ))}
      </ol>
      {canEdit && open.length > 1 ? <p className="text-xs text-muted-foreground">{t('reorderHint')}</p> : null}
    </section>
  );
}

/** The strip is a row from `lg` up and a column below: the sorting strategy has to match what is drawn. */
function useWide(): boolean {
  const [wide, setWide] = React.useState(true);
  React.useEffect(() => {
    const query = window.matchMedia('(min-width: 1024px)');
    const update = () => setWide(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return wide;
}

function SortableStage({
  stage,
  index,
  selected,
  dirty,
  canEdit,
  busy,
  first,
  last,
  onSelect,
  onStep,
}: {
  stage: StageResponse;
  index: number;
  selected: boolean;
  dirty: boolean;
  canEdit: boolean;
  busy: boolean;
  first: boolean;
  last: boolean;
  onSelect: () => void;
  onStep: (by: -1 | 1) => void;
}) {
  const t = useTranslations('dashboard.funnels.strip');
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: stage.id });
  return (
    <li ref={setNodeRef} style={{ transform: CSS.Translate.toString(transform), transition }} className={cn('lg:w-44', isDragging && 'relative z-10 opacity-80')}>
      <StageCard
        stage={stage}
        number={index + 1}
        selected={selected}
        dirty={dirty}
        onSelect={onSelect}
        controls={
          canEdit ? (
            <div className="flex items-center gap-0.5">
              <button
                ref={setActivatorNodeRef}
                type="button"
                className="hidden size-8 cursor-grab touch-none items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 active:cursor-grabbing lg:flex"
                aria-label={t('drag', { name: stage.name })}
                disabled={busy}
                {...attributes}
                {...listeners}
              >
                <GripVertical className="size-4" aria-hidden />
              </button>
              <Button variant="ghost" size="icon-sm" className="max-lg:size-11" aria-label={t('moveEarlier', { name: stage.name })} disabled={first || busy} onClick={() => onStep(-1)}>
                <ChevronLeft className="max-lg:rotate-90" />
              </Button>
              <Button variant="ghost" size="icon-sm" className="max-lg:size-11" aria-label={t('moveLater', { name: stage.name })} disabled={last || busy} onClick={() => onStep(1)}>
                <ChevronRight className="max-lg:rotate-90" />
              </Button>
            </div>
          ) : null
        }
      />
    </li>
  );
}

function StageCard({ stage, number, selected, dirty, onSelect, controls }: { stage: StageResponse; number?: number; selected: boolean; dirty: boolean; onSelect: () => void; controls?: React.ReactNode }) {
  const t = useTranslations('dashboard.funnels.strip');
  return (
    <div className={cn('flex h-full items-center gap-1 rounded-lg border bg-card p-1.5 lg:flex-col lg:items-stretch', selected ? 'border-primary ring-1 ring-primary' : 'border-border')}>
      <button type="button" onClick={onSelect} aria-pressed={selected} className="flex min-h-11 min-w-0 flex-1 flex-col items-start gap-0.5 rounded-md px-2 py-1.5 text-start hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring/60">
        <span className="flex w-full items-center gap-2">
          {number ? <span className="text-xs tabular-nums text-muted-foreground">{number}</span> : null}
          <span dir="auto" className="min-w-0 flex-1 truncate text-sm font-medium">
            {stage.name}
          </span>
          <StageTypeBadge type={stage.type} />
        </span>
        <span className="text-xs text-muted-foreground">
          {t('leads', { n: stage.lead_count })}
          {dirty ? <span className="text-warning-emphasis"> · {t('unsaved')}</span> : null}
        </span>
      </button>
      {controls}
    </div>
  );
}
