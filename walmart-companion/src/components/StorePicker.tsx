import type { Retailer, ShoppingItem } from '../../shared/types.ts';
import { RETAILERS, retailerName } from '../lib/retailers.ts';

type StorePickerProps = {
  item: ShoppingItem;
  retailer: Retailer;
  remembered: Retailer | undefined;
  canRemember: boolean;
  onChange: (retailer: Retailer) => void;
  onRemember: (remember: boolean) => void;
};

export function StorePicker({ item, retailer, remembered, canRemember, onChange, onRemember }: StorePickerProps) {
  return (
    <div className="store-picker">
      <div className="store-toggle" role="group" aria-label="Store">
        <span className="store-label" aria-hidden="true">Store</span>
        {RETAILERS.map((option) => (
          <button
            key={option}
            type="button"
            className={option === retailer ? `btn store-option store-${option} is-selected` : 'btn store-option'}
            aria-pressed={option === retailer}
            onClick={() => onChange(option)}
          >
            {retailerName(option)}
          </button>
        ))}
      </div>
      {canRemember ? (
        <label className="remember">
          <input
            type="checkbox"
            checked={remembered === retailer}
            onChange={(event) => onRemember(event.target.checked)}
          />
          <span>Remember {retailerName(retailer)} for {item.name}</span>
        </label>
      ) : null}
      {remembered !== undefined && remembered !== retailer ? (
        <p className="nav-hint">Saved preference: {retailerName(remembered)}. This change is for this trip only.</p>
      ) : null}
    </div>
  );
}
