import type { ReactNode } from 'react';

export interface AppShellProps {
  /** The content of the main landmark. */
  readonly children?: ReactNode;
}

export function AppShell({ children }: AppShellProps) {
  return (
    <>
      <a className="skip-link" href="#main">
        Skip to main content
      </a>
      <header className="site-header">
        <h1>Hear My Cart register</h1>
        <p className="synthetic-label">Simulated register, synthetic data</p>
      </header>
      <main id="main" tabIndex={-1}>
        {children}
      </main>
      <footer className="site-footer">
        <p>All data here is synthetic, and no payment is taken.</p>
      </footer>
    </>
  );
}
