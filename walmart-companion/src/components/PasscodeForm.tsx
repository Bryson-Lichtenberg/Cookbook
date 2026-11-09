import { useId, useState, type FormEvent } from 'react';

type PasscodeFormProps = {
  busy: boolean;
  error: string | null;
  onSubmit: (passcode: string) => void;
};

export function PasscodeForm({ busy, error, onSubmit }: PasscodeFormProps) {
  const [passcode, setPasscode] = useState('');
  const inputId = useId();

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    onSubmit(passcode);
  }

  return (
    <form className="card stack" onSubmit={handleSubmit}>
      <div>
        <label htmlFor={inputId}>Passcode</label>
        <input
          id={inputId}
          name="passcode"
          type="password"
          autoComplete="current-password"
          value={passcode}
          onChange={(event) => setPasscode(event.target.value)}
        />
      </div>
      {error ? <p className="alert" role="alert">{error}</p> : null}
      <button type="submit" className="btn btn-primary" disabled={busy}>
        Sign in
      </button>
    </form>
  );
}
