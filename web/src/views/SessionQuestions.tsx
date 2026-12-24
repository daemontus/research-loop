import type { JSX } from "react";

import type { Session } from "../api.ts";

/**
 * What the Agents of a Session ask and nobody has answered. It is on every page a
 * Session can open on, since a one-shot Session never shows its Session page.
 */
export function SessionQuestions({
  session,
  slot,
  onOpenTranscript,
}: {
  session: Session;
  /** The Agent whose transcript the page shows: its message box is right there. */
  slot?: string;
  onOpenTranscript: (sessionId: string, slot: string) => void;
}): JSX.Element {
  return (
    <>
      {session.questions.map((question) => (
        <section key={question.id} className="question" data-testid="session-question" data-slot={question.slot}>
          <h3>The {question.slot} needs an answer</h3>
          <p>
            <strong className="question-text" data-testid="session-question-text">
              {question.question}
            </strong>
          </p>
          <p className="question-text">{question.problem}</p>
          <p className="muted question-text">Tried: {question.tried}</p>
          {question.options.length === 0 ? null : (
            <ol>
              {question.options.map((option, index) => (
                <li key={index}>{option}</li>
              ))}
            </ol>
          )}
          <p className="muted">
            It waits, and uses no tokens. Answer{session.issue === null ? "" : " in a comment on the issue, or"} with a
            message to the {question.slot}. If this should not be done at all, abort the Session.
          </p>
          {question.slot === slot ? null : (
            <button
              type="button"
              data-testid="session-question-answer"
              onClick={() => onOpenTranscript(session.id, question.slot)}
            >
              Answer the {question.slot}
            </button>
          )}
        </section>
      ))}
    </>
  );
}
