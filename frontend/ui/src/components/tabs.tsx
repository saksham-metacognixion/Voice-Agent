'use client';

import * as React from 'react';
import { Tabs as Primitive } from 'radix-ui';
import { cn } from '../lib/utils';

/**
 * Tabs in the underline style — the D3 agent page's eight tabs. The list scrolls
 * sideways on a phone instead of wrapping, so the active tab is always reachable.
 */
export const Tabs = Primitive.Root;

export const TabsList = React.forwardRef<
  React.ComponentRef<typeof Primitive.List>,
  React.ComponentPropsWithoutRef<typeof Primitive.List>
>(({ className, ...props }, ref) => {
  const own = React.useRef<HTMLDivElement | null>(null);
  const setRefs = React.useCallback(
    (node: HTMLDivElement | null) => {
      own.current = node;
      if (typeof ref === 'function') ref(node);
      else if (ref) ref.current = node;
    },
    [ref],
  );

  // The scrollbar is hidden, so a page opened on a tab past the edge (`?tab=` on a phone)
  // would show no tab as selected. Bring the active one into the strip, sideways only.
  React.useEffect(() => {
    const list = own.current;
    if (!list) return;
    const reveal = () => {
      const active = list.querySelector<HTMLElement>('[role="tab"][data-state="active"]');
      if (!active || list.scrollWidth <= list.clientWidth) return;
      const listBox = list.getBoundingClientRect();
      const box = active.getBoundingClientRect();
      if (box.left >= listBox.left && box.right <= listBox.right) return;
      // Centre it by the strip's own scroll, never the page's: logical in both directions.
      list.scrollBy({ left: box.left + box.width / 2 - (listBox.left + listBox.width / 2) });
    };
    reveal();
    const observer = new MutationObserver(reveal);
    observer.observe(list, { subtree: true, attributeFilter: ['data-state'] });
    return () => observer.disconnect();
  }, []);

  return (
    <Primitive.List
      ref={setRefs}
      className={cn('flex w-full gap-1 overflow-x-auto border-b border-border [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden', className)}
      {...props}
    />
  );
});
TabsList.displayName = 'TabsList';

export const TabsTrigger = React.forwardRef<
  React.ComponentRef<typeof Primitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof Primitive.Trigger>
>(({ className, ...props }, ref) => (
  <Primitive.Trigger
    ref={ref}
    className={cn(
      // `min-h-11` below `sm`: the 44 px touch target, the same rule as `Button`.
      '-mb-px inline-flex min-h-11 shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 border-transparent px-3 py-2.5 text-sm font-medium text-muted-foreground transition-colors sm:min-h-0',
      'hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 disabled:pointer-events-none disabled:opacity-50',
      'data-[state=active]:border-primary data-[state=active]:text-foreground [&_svg]:size-4',
      className,
    )}
    {...props}
  />
));
TabsTrigger.displayName = 'TabsTrigger';

export const TabsContent = React.forwardRef<
  React.ComponentRef<typeof Primitive.Content>,
  React.ComponentPropsWithoutRef<typeof Primitive.Content>
>(({ className, ...props }, ref) => (
  <Primitive.Content ref={ref} className={cn('mt-6 focus-visible:outline-none', className)} {...props} />
));
TabsContent.displayName = 'TabsContent';
