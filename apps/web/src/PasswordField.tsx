/** A field for a password, with an eye for whoever wants to see what they have typed. */

import { useEffect, useId, useState } from "react";

import { Icon } from "./Icon.tsx";

export function PasswordField({
  label,
  value,
  onChange,
  kind,
  autoFocus,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  /** For password managers: which one it is, or that it is none of theirs. */
  kind: "current-password" | "new-password" | "off";
  autoFocus?: boolean;
}) {
  const id = useId();
  const [shown, setShown] = useState(false);

  // Emptied, which happens when it was used. The next one starts out covered again.
  useEffect(() => {
    if (!value) setShown(false);
  }, [value]);

  return (
    <>
      <label htmlFor={id}>{label}</label>
      <span className="secret">
        <input
          id={id}
          type={shown ? "text" : "password"}
          autoComplete={kind}
          autoFocus={autoFocus}
          // Some browsers have what is written in a plain field checked by a server.
          spellCheck={false}
          autoCapitalize="none"
          autoCorrect="off"
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
        <button type="button" className="icon" aria-label="Show password" aria-pressed={shown} onClick={() => setShown(!shown)}>
          <Icon name={shown ? "eyeOff" : "eye"} />
        </button>
      </span>
    </>
  );
}
