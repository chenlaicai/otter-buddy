/** A live SDK submission was aborted by host shutdown, not by ordinary failure or user abort. */
export class HostShutdownInterruption extends Error {
  constructor() { super("Host shutdown interrupted an active invocation"); }
}
