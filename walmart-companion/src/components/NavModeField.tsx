import type { NavMode } from '../lib/walmartNav.ts';

const HINTS: Record<NavMode, string> = {
  'reuse-tab': 'Switch back here with the tabs button. The next search reuses the same Walmart tab.',
  'same-tab': 'After adding to cart, press Back until you return. Your place is saved.',
  'new-tab': 'Each search opens a new tab.',
};

type NavModeFieldProps = {
  mode: NavMode;
  onChange: (mode: NavMode) => void;
};

export function NavModeField({ mode, onChange }: NavModeFieldProps) {
  return (
    <div className="nav-mode">
      <label htmlFor="walmart-opens-in">Walmart opens in</label>
      <select
        id="walmart-opens-in"
        value={mode}
        onChange={(event) => {
          const next = event.target.value;
          if (next === 'reuse-tab' || next === 'same-tab' || next === 'new-tab') onChange(next);
        }}
      >
        <option value="same-tab">This tab (press Back to return)</option>
        <option value="reuse-tab">One Walmart tab (reused)</option>
        <option value="new-tab">New tab each time</option>
      </select>
      <p className="nav-hint">{HINTS[mode]}</p>
    </div>
  );
}
