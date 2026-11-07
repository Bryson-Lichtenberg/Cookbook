import type { ShoppingListSummary } from '../../shared/types.ts';
import type { BrowserSession } from '../lib/shoppingSession.ts';
import { sessionCounts } from '../lib/shoppingSession.ts';
import { formatClockTime, formatRelativeTime } from '../lib/time.ts';
import { NavModeField } from '../components/NavModeField.tsx';
import { PasscodeForm } from '../components/PasscodeForm.tsx';
import type { NavMode } from '../lib/walmartNav.ts';

type ListPickerPageProps = {
  showLogin: boolean;
  showLogout: boolean;
  lists: ShoppingListSummary[];
  listError: string | null;
  busy: string | null;
  loginError: string | null;
  resume: BrowserSession | null;
  onLogin: (passcode: string) => void;
  onLogout: () => void;
  onOpenList: (list: ShoppingListSummary) => void;
  onDemo: () => void;
  onResume: () => void;
  navMode: NavMode;
  onNavMode: (mode: NavMode) => void;
};

export function ListPickerPage({
  showLogin,
  showLogout,
  lists,
  listError,
  busy,
  loginError,
  resume,
  onLogin,
  onLogout,
  onOpenList,
  onDemo,
  onResume,
  navMode,
  onNavMode,
}: ListPickerPageProps) {
  const counts = resume ? sessionCounts(resume) : null;
  const resumeLabel = resume && counts
    ? `Resume ${resume.listName} — ${counts.done} of ${counts.total} done, saved ${formatRelativeTime(resume.updatedAt)}`
    : '';

  return (
    <div className="stack">
      {showLogin ? <PasscodeForm busy={busy !== null} error={loginError} onSubmit={onLogin} /> : null}
      {busy ? <p role="status">{busy}</p> : null}
      {listError ? <p className="alert" role="alert">{listError}</p> : null}
      {showLogout && lists.length === 0 && !busy && !listError ? <p>No shopping lists yet.</p> : null}
      {lists.length > 0 ? (
        <div className="stack">
          {lists.map((list) => {
            const count = typeof list.itemCount === 'number'
              ? `${list.itemCount} ${list.itemCount === 1 ? 'item' : 'items'}`
              : null;
            return (
              <button
                key={list.id}
                type="button"
                className="list-button"
                disabled={busy !== null}
                onClick={() => onOpenList(list)}
              >
                <span className="resume-title">{list.name}</span>
                {count ? <span className="list-count">{count}</span> : null}
              </button>
            );
          })}
        </div>
      ) : null}
      <button type="button" className="btn btn-primary" onClick={onDemo}>
        Demo: 5 ingredients
      </button>
      {resume && counts ? (
        <button type="button" className="resume-card" onClick={onResume}>
          <span className="resume-title">{resumeLabel}</span>
          <span className="resume-meta">
            {resume.source === 'demo' ? 'Demo' : 'Mealie'} · {resume.listId} · {formatClockTime(resume.updatedAt)}
          </span>
        </button>
      ) : null}
      <NavModeField mode={navMode} onChange={onNavMode} />
      {showLogout ? (
        <button type="button" className="btn btn-quiet" onClick={onLogout} disabled={busy !== null}>
          Log out
        </button>
      ) : null}
    </div>
  );
}
