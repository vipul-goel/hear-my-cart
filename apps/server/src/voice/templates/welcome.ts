/** The choices offered at the start of the call, and again on 0. */
export function welcomeChoices(): string {
  return 'Press 1 for a solo demo, or 2 for a staffed checkout. Press 0 to hear these choices again.';
}

/** The first thing the caller hears: who is speaking, that the store is a simulation, then the choices. */
export function welcome(): string {
  return (
    'Welcome to Hear My Cart. I am an automated AI assistant, and this store is a simulation. ' +
    'Please do not say personal or payment details on this call. ' +
    welcomeChoices()
  );
}
