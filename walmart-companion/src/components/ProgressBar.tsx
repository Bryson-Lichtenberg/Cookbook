type ProgressBarProps = {
  done: number;
  total: number;
};

export function ProgressBar({ done, total }: ProgressBarProps) {
  const width = total === 0 ? 0 : Math.min(100, Math.round((done / total) * 100));
  return (
    <div>
      <div
        className="progress"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={done}
        aria-valuetext={`${done} of ${total} handled`}
        aria-label="Items handled"
      >
        <div className="progress-fill" style={{ width: `${width}%` }} />
      </div>
      <p className="caption sr-only">{done} of {total} handled</p>
    </div>
  );
}
