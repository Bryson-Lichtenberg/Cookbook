import './browse.css';

export function PlanCta({ count, onOpen }: { count: number; onOpen: () => void }) {
  if (count <= 0) return null;
  const noun = count === 1 ? 'meal' : 'meals';
  return (
    <button type="button" className="rb-plan-cta" onClick={onOpen}>
      {count} {noun} selected · View plan
    </button>
  );
}
