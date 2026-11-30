// What the domain says when a rule is broken by the caller (a programming error or an input the edge should have refused), as opposed to a
// business outcome, which is a value (`Decision`, `Movement`) and never an exception.
export class DomainError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class InvalidMoneyError extends DomainError {
  constructor(
    readonly reason: "FORMAT" | "CURRENCY" | "NOT_A_STRING",
    message: string,
  ) {
    super(message);
  }
}

export class CurrencyMismatchError extends DomainError {}

// A terminal transaction that is asked to change, or a transition the state machine does not have.
export class InvalidTransactionStateError extends DomainError {}
