import { useId } from 'react';
import {
  CALORIE_CAPS,
  PROTEIN_FLOORS,
  QUICK_FILTERS,
  SORT_OPTIONS,
  activeFilterCount,
  toggleValue,
  type BrowseFilters,
  type BrowseSort,
  type FacetChoice,
  type FacetOptions,
} from './filters.ts';
import './browse.css';

function ChoiceGroup({
  label,
  choices,
  selected,
  onToggle,
}: {
  label: string;
  choices: readonly FacetChoice[];
  selected: readonly string[];
  onToggle: (value: string) => void;
}) {
  const labelId = useId();
  if (choices.length === 0) return null;
  return (
    <div>
      <h3 id={labelId}>{label}</h3>
      <div className="rb-chip-row" role="group" aria-labelledby={labelId}>
        {choices.map((choice) => (
          <button
            key={choice.value}
            type="button"
            className="rb-chip"
            aria-pressed={selected.includes(choice.value)}
            onClick={() => onToggle(choice.value)}
          >
            {choice.value}
            {choice.inferred ? <span className="rb-approx">≈</span> : null}
            <span className="rb-chip-count">{choice.count}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function ThresholdGroup({
  label,
  note,
  anyLabel,
  options,
  selected,
  onSelect,
}: {
  label: string;
  note?: string;
  anyLabel: string;
  options: readonly number[];
  selected: number | undefined;
  onSelect: (value: number | undefined) => void;
}) {
  const labelId = useId();
  return (
    <div className="rb-threshold">
      <h3 id={labelId}>{label}</h3>
      <div className="rb-chip-row" role="group" aria-labelledby={labelId}>
        <button
          type="button"
          className="rb-chip"
          aria-pressed={selected == null}
          aria-label={`Any, ${label}`}
          onClick={() => onSelect(undefined)}
        >
          {anyLabel}
        </button>
        {options.map((option) => (
          <button
            key={option}
            type="button"
            className="rb-chip"
            aria-pressed={selected === option}
            aria-label={`${option}, ${label}`}
            onClick={() => onSelect(option)}
          >
            {option}
          </button>
        ))}
      </div>
      {note ? <p className="rb-note">{note}</p> : null}
    </div>
  );
}

export function SortSelect({
  filters,
  onChange,
  label,
  compact = false,
}: {
  filters: BrowseFilters;
  onChange: (filters: BrowseFilters) => void;
  label: string;
  compact?: boolean;
}) {
  return (
    <label className={compact ? 'rb-sort rb-sort-compact' : 'rb-sort'}>
      {compact ? <span className="rb-sr">{label}</span> : label}
      <select
        aria-label={label}
        value={filters.sort}
        onChange={(event) => onChange({ ...filters, sort: event.target.value as BrowseSort })}
      >
        {SORT_OPTIONS.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );
}

export function FilterBar({
  filters,
  options,
  open,
  resultCount,
  onToggleOpen,
  onChange,
  onClear,
}: {
  filters: BrowseFilters;
  options: FacetOptions;
  open: boolean;
  resultCount: number | null;
  onToggleOpen: () => void;
  onChange: (filters: BrowseFilters) => void;
  onClear: () => void;
}) {
  const count = activeFilterCount(filters);
  const showInferred = [...options.meal, ...options.method, ...options.use].some((choice) => choice.inferred);
  const pastaOn = Boolean(filters.foodAny && filters.foodAny.length > 0);

  return (
    <>
      <div className="rb-sticky">
        <div className="rb-search">
          <div className="rb-search-field">
            <input
              type="search"
              aria-label="Search recipes or ingredients"
              placeholder="Search recipes or ingredients"
              enterKeyHint="search"
              autoComplete="off"
              value={filters.query}
              onChange={(event) => onChange({ ...filters, query: event.target.value })}
              onKeyDown={(event) => {
                if (event.key === 'Enter') event.currentTarget.blur();
              }}
            />
            {filters.query ? (
              <button
                type="button"
                className="rb-clear"
                aria-label="Clear search"
                onClick={() => onChange({ ...filters, query: '' })}
              >
                <span aria-hidden="true">×</span>
              </button>
            ) : null}
          </div>
          <button
            type="button"
            className="rb-filters-btn"
            aria-expanded={open}
            aria-controls="rb-filter-panel"
            onClick={onToggleOpen}
          >
            Filters
            {count > 0 ? <span className="rb-badge">{count}</span> : null}
          </button>
        </div>
        <div className="rb-quick" role="group" aria-label="Quick filters">
          {pastaOn ? (
            <button
              type="button"
              className="rb-chip"
              aria-pressed="true"
              onClick={() => onChange({ ...filters, foodAny: undefined })}
            >
              Pasta & rice
            </button>
          ) : null}
          {QUICK_FILTERS.map((filter) => (
            <button
              key={filter.label}
              type="button"
              className="rb-chip"
              aria-pressed={filters[filter.group].includes(filter.value)}
              onClick={() => onChange(toggleValue(filters, filter.group, filter.value))}
            >
              {filter.label}
            </button>
          ))}
        </div>
        {resultCount != null ? (
          <div className="rb-results-head">
            <h2>
              {resultCount} {resultCount === 1 ? 'recipe' : 'recipes'}
            </h2>
            <SortSelect filters={filters} onChange={onChange} label="Sort" compact />
          </div>
        ) : null}
      </div>
      {open ? <div id="rb-filter-panel" className="rb-panel">
        <ChoiceGroup
          label="Meal type"
          choices={options.meal}
          selected={filters.meal}
          onToggle={(value) => onChange(toggleValue(filters, 'meal', value))}
        />
        <ChoiceGroup
          label="Method"
          choices={options.method}
          selected={filters.method}
          onToggle={(value) => onChange(toggleValue(filters, 'method', value))}
        />
        <ChoiceGroup
          label="Use"
          choices={options.use}
          selected={filters.use}
          onToggle={(value) => onChange(toggleValue(filters, 'use', value))}
        />
        {showInferred ? <p className="rb-legend">≈ inferred from the instructions</p> : null}
        <ChoiceGroup
          label="Cookbook"
          choices={options.books.map((book) => ({ ...book, inferred: false }))}
          selected={filters.books}
          onToggle={(value) => onChange(toggleValue(filters, 'books', value))}
        />
        <ThresholdGroup
          label="Calories per serving ≤"
          anyLabel="Any"
          options={CALORIE_CAPS}
          selected={filters.maxCalories}
          onSelect={(maxCalories) => onChange({ ...filters, maxCalories })}
        />
        <ThresholdGroup
          label="Protein per serving ≥"
          note="Only recipes with per-serving nutrition"
          anyLabel="Any"
          options={PROTEIN_FLOORS}
          selected={filters.minProtein}
          onSelect={(minProtein) => onChange({ ...filters, minProtein })}
        />
        <button
          type="button"
          className="rb-chip"
          aria-pressed={filters.photosOnly}
          onClick={() => onChange({ ...filters, photosOnly: !filters.photosOnly })}
        >
          With photos only
        </button>
        <SortSelect filters={filters} onChange={onChange} label="Sort" />
        <div className="rb-panel-actions">
          <button type="button" className="rb-text-btn" onClick={onClear}>
            Clear all
          </button>
          <button type="button" className="rb-done" onClick={onToggleOpen}>
            Done
          </button>
        </div>
      </div> : null}
    </>
  );
}
