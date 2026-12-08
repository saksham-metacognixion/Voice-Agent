import { BookOpen, HelpCircle, Home, Phone, PhoneCall, Settings, Users, Wallet, type LucideIcon } from 'lucide-react';
import { routes } from '../../routes';

export interface NavItem {
  key: 'home' | 'calls' | 'leads' | 'agents' | 'numbers' | 'wallet' | 'settings' | 'help';
  href: string;
  icon: LucideIcon;
  /** The subtree the item is current for, when it is wider than `href`. */
  section?: string;
  /** A feature flag of `GET /flags` the item needs; without it the item is not shown. */
  flag?: string;
}

/** §7.2 left nav, in two groups like the reference: what you build, what you operate. */
export const NAV_GROUPS: Array<{ key: 'build' | 'operate' | 'account'; items: NavItem[] }> = [
  {
    key: 'build',
    items: [
      { key: 'home', href: routes.app.home, icon: Home },
      { key: 'agents', href: routes.app.agents, icon: BookOpen },
      { key: 'numbers', href: routes.app.numbers, icon: Phone },
    ],
  },
  {
    key: 'operate',
    items: [
      { key: 'calls', href: routes.app.calls, icon: PhoneCall },
      // Opens the funnels list until the C1 board exists; then `href` becomes `routes.app.leads` (ADR 0053 §14).
      { key: 'leads', href: routes.app.leadFunnels, section: routes.app.leads, icon: Users, flag: 'leads' },
      { key: 'wallet', href: routes.app.wallet, icon: Wallet },
    ],
  },
  {
    key: 'account',
    items: [
      { key: 'settings', href: routes.app.settings, icon: Settings },
      { key: 'help', href: routes.app.help, icon: HelpCircle },
    ],
  },
];

export const NAV_ITEMS: NavItem[] = NAV_GROUPS.flatMap((g) => g.items);

/** §12.5 bottom tab bar: the screens that get a tab; the rest go behind "More". */
export const TAB_BAR_KEYS: ReadonlyArray<NavItem['key']> = ['home', 'calls', 'agents', 'numbers'];

/** Home matches only itself; every other item matches its subtree (`/app/agents/detail/`). */
export function isNavActive(item: NavItem, pathname: string): boolean {
  if (item.href === routes.app.home) return pathname === routes.app.home || pathname === '/app';
  return pathname.startsWith(item.section ?? item.href);
}

/** The items a workspace sees: one behind a flag appears only once the flag is known to be on. */
export function visibleNav<T extends { flag?: string }>(items: readonly T[], flags: Record<string, boolean> | undefined): T[] {
  return items.filter((item) => !item.flag || flags?.[item.flag] === true);
}
