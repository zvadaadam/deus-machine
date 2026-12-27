// What this computer tells an assistant it cannot admit or allow to act.
// An access refusal follows the operator package's own explanation.

/** This assistant's access does not allow it yet. */
export const NOT_ALLOWED_YET =
  "This assistant is signed in but not allowed on this computer yet. Ask the person to open Deus on the computer (Settings, Remote access, Assistants) and allow it, then try again.";
/** This assistant may only read. */
export const READ_ONLY =
  "This assistant may only read on this computer. The person can allow more in Deus: Settings, Remote access, Assistants.";
/** The person denied this assistant. */
export const DENIED = "This assistant was denied on this computer.";
/** The sign-in service's keys could not be had: not the assistant's fault. */
export const SIGN_IN_UNCHECKED = "This computer could not check the sign-in right now. Try again.";
