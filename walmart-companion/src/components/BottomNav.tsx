import type { ReactElement } from 'react';
import type { Tab } from '../lib/routes.ts';

type BottomNavProps = {
  tab: Tab;
  planCount: number;
  onSelect: (tab: Tab) => void;
};

function BrowseIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <rect x="3" y="3" width="8" height="8" rx="2" />
      <rect x="13" y="3" width="8" height="8" rx="2" />
      <rect x="3" y="13" width="8" height="8" rx="2" />
      <rect x="13" y="13" width="8" height="8" rx="2" />
    </svg>
  );
}

function PlanIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="M6 3h9l4 4v14H6z" />
      <path d="M9 11h7M9 15h7M9 7h4" />
    </svg>
  );
}

function ShopIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="M3 4h2l2.2 10.2a1 1 0 0 0 1 .8h8.9a1 1 0 0 0 1-.8L20 8H6.2" />
      <circle cx="9.5" cy="19" r="1.5" />
      <circle cx="17" cy="19" r="1.5" />
    </svg>
  );
}

const ITEMS: { tab: Tab; label: string; Icon: () => ReactElement }[] = [
  { tab: 'browse', label: 'Browse', Icon: BrowseIcon },
  { tab: 'plan', label: 'Meal Plan', Icon: PlanIcon },
  { tab: 'shop', label: 'Shop', Icon: ShopIcon },
];

export function BottomNav({ tab, planCount, onSelect }: BottomNavProps) {
  return (
    <nav className="bottom-nav" aria-label="Main">
      {ITEMS.map(({ tab: item, label, Icon }) => {
        const badge = item === 'plan' && planCount > 0 ? planCount : null;
        return (
          <button
            key={item}
            type="button"
            className={item === tab ? 'bottom-nav-item bottom-nav-active' : 'bottom-nav-item'}
            aria-current={item === tab ? 'page' : undefined}
            aria-label={badge ? `${label}, ${badge} ${badge === 1 ? 'meal' : 'meals'}` : label}
            onClick={() => onSelect(item)}
          >
            <span className="bottom-nav-icon">
              <Icon />
              {badge ? <span className="bottom-nav-badge" aria-hidden="true">{badge}</span> : null}
            </span>
            <span className="bottom-nav-label">{label}</span>
          </button>
        );
      })}
    </nav>
  );
}
