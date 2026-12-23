/** Sign in to an account on this server, or make one. */

import { useId, useState, type FormEvent } from "react";

import { useAction } from "./actions.ts";
import { api, useSession, wasEnded, type ServerConfig } from "./api.ts";

/** What the server asks of a new password. Longer than for a vault, because this one can be guessed at from anywhere. */
export const MIN_ACCOUNT_PASSWORD = 12;

export const accountPasswordProblem = (password: string, repeat: string): string | null =>
  password.length < MIN_ACCOUNT_PASSWORD
    ? `Use at least ${MIN_ACCOUNT_PASSWORD} characters.`
    : password !== repeat
      ? "The two passwords are not the same."
      : null;

export const SAME_AS_VAULT =
  "That is the password of this vault. Choose another one: the server sees the password of the account, and must never see that of a vault.";

/** Somebody who gave both the same one with an earlier version needs a way out of this. */
const NOT_SENT =
  "That is the password of this vault, so it was not sent to the server. If the account has the same one, change the password of the vault first.";

export interface SignInProps {
  config: ServerConfig;
  /** Tells whether something is the password of the vault that is on the screen. */
  isVaultPassword: (password: string) => Promise<boolean>;
}

export function SignIn({ config, isVaultPassword }: SignInProps) {
  const session = useSession();
  return session?.mfaRequired ? <Code /> : <Credentials config={config} isVaultPassword={isVaultPassword} />;
}

function Credentials({ config, isVaultPassword }: SignInProps) {
  const [creating, setCreating] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const action = useAction();
  const id = useId();

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const wrong = creating ? accountPasswordProblem(password, repeat) : null;
    setProblem(wrong);
    if (wrong) return;
    void action.run(async () => {
      if (await isVaultPassword(password)) return setProblem(creating ? SAME_AS_VAULT : NOT_SENT);
      if (creating) await api.register(email, password);
      await api.login(email, password);
    });
  };

  return (
    <form className="fields" onSubmit={submit}>
      {wasEnded() && !action.busy && <p className="notice">You have been signed out. Sign in again.</p>}
      <label htmlFor={`${id}-email`}>Email address</label>
      <input
        id={`${id}-email`}
        type="email"
        autoComplete="username"
        value={email}
        onChange={(event) => setEmail(event.target.value)}
      />
      <label htmlFor={`${id}-password`}>Password of the account</label>
      <input
        id={`${id}-password`}
        type="password"
        autoComplete={creating ? "new-password" : "current-password"}
        value={password}
        onChange={(event) => setPassword(event.target.value)}
      />
      {creating && (
        <>
          <label htmlFor={`${id}-repeat`}>The same again</label>
          <input
            id={`${id}-repeat`}
            type="password"
            autoComplete="new-password"
            value={repeat}
            onChange={(event) => setRepeat(event.target.value)}
          />
        </>
      )}
      {(problem ?? action.error) && (
        <p className="error" role="alert">
          {problem ?? action.error}
        </p>
      )}
      <div className="actions">
        {config.registration === "open" && (
          <button
            type="button"
            className="link"
            onClick={() => {
              action.clear();
              setProblem(null);
              setCreating(!creating);
            }}
          >
            {creating ? "I have an account" : "Create an account"}
          </button>
        )}
        <button type="submit" disabled={action.busy || !email.trim() || !password || (creating && !repeat)}>
          {creating ? "Create account" : "Sign in"}
        </button>
      </div>
    </form>
  );
}

function Code() {
  const [code, setCode] = useState("");
  const action = useAction();
  const id = useId();
  return (
    <form
      className="fields"
      onSubmit={(event) => {
        event.preventDefault();
        void action.run(() => api.sendCode(code));
      }}
    >
      <label htmlFor={id}>Code from your authenticator app, or a backup code</label>
      <input id={id} value={code} autoFocus autoComplete="one-time-code" onChange={(event) => setCode(event.target.value)} />
      {action.error && (
        <p className="error" role="alert">
          {action.error}
        </p>
      )}
      <div className="actions">
        <button type="button" className="link" onClick={() => void api.logout()}>
          Sign in as somebody else
        </button>
        <button type="submit" disabled={action.busy || !code.trim()}>
          Continue
        </button>
      </div>
    </form>
  );
}
