/**
 * The line the platform says in its own voice, just before the call ends, when its callback after
 * the relay session reports that the session failed while the call is still in progress: after a
 * restart of the server, or any drop of the relay socket. The call cannot go on, and the caller
 * hears how to carry on. It is fixed text of the server's own, never the model's.
 */
export function connectionLost(): string {
  return 'This call lost its connection to the service, so it will end now. To carry on, call again and ask the cashier for a new code.';
}
