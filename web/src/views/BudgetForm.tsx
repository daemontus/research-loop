import { useState, type FormEvent, type JSX } from "react";

import { setTokenBudget, type Session } from "../api.ts";
import { tokenBudgetOf } from "../forms/draft.ts";
import { useAction } from "../hooks.ts";

/** Set the Session's token budget: raising it above what was used clears a token-budget block. */
export function BudgetForm({
  token,
  sessionId,
  onAnswer,
}: {
  token: string;
  sessionId: string;
  /** The Session the API answered with; the page decides whether it already holds a newer one. */
  onAnswer: (request: Promise<Session>) => Promise<void>;
}): JSX.Element {
  const [draft, setDraft] = useState("");
  const save = useAction();
  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    void save.run(async () => {
      await onAnswer(setTokenBudget(token, sessionId, tokenBudgetOf(draft)));
      setDraft("");
    });
  };
  return (
    <form className="raise-budget" onSubmit={submit}>
      <label htmlFor="raise-budget-input">Raise the token budget</label>
      <input
        id="raise-budget-input"
        data-testid="raise-budget-input"
        name="tokenBudget"
        type="number"
        min={1}
        placeholder="empty = no budget"
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
      />
      <button type="submit" data-testid="raise-budget" disabled={save.busy}>
        {save.busy ? "Saving…" : "Set budget"}
      </button>
      <p className="muted">
        Raising the budget above the tokens the Session has used clears a token-budget block and the Session carries
        on. Empty removes the budget altogether.
      </p>
      {save.error === null ? null : (
        <p className="error" role="alert">
          {save.error}
        </p>
      )}
    </form>
  );
}
