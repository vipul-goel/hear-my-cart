import { Announcer } from './a11y/index.js';
import { AppShell } from './components/AppShell.js';
import { LiveBasketPanel } from './components/basket/live.js';
import { CatalogPanel } from './components/catalog/index.js';
import { ControlsPanel } from './components/controls/index.js';
import { DiscountPanel } from './components/discounts/index.js';
import { LanePanel } from './components/lane/index.js';
import { PairingPanel } from './components/pairing/index.js';
import { RefusalStatus } from './components/refusals/index.js';
import { RequestPanel } from './components/requests/index.js';
import { TotalPanel } from './components/total/index.js';
import { useRegister, type Panel, type PanelProps, type RefusalKind } from './state/index.js';

export interface RegisterSection {
  /** Names the section's element IDs: `panel-<id>` and `panel-<id>-title`. */
  readonly id: string;
  /** The section's heading. */
  readonly title: string;
  readonly Panel: Panel;
  /**
   * The commands of the section whose refusal is said after its panel, each in a status region of
   * its own. The pairing and checkout panels say theirs themselves.
   */
  readonly refusals?: readonly RefusalKind[];
}

/**
 * The register's sections, in reading and keyboard order: lane, pairing state, catalog and scan
 * buttons, itemised basket, discount control, running total, the persistent request panel, then
 * Ready, End and Reset.
 */
export const REGISTER_SECTIONS: readonly RegisterSection[] = Object.freeze([
  { id: 'lane', title: 'Lane', Panel: LanePanel },
  { id: 'pairing', title: 'Pairing', Panel: PairingPanel },
  { id: 'catalog', title: 'Catalog', Panel: CatalogPanel, refusals: ['scan'] },
  { id: 'basket', title: 'Basket', Panel: LiveBasketPanel, refusals: ['quantity', 'removal'] },
  { id: 'discounts', title: 'Discounts', Panel: DiscountPanel, refusals: ['discount'] },
  { id: 'total', title: 'Total', Panel: TotalPanel },
  { id: 'requests', title: 'Requests', Panel: RequestPanel, refusals: ['card'] },
  { id: 'checkout', title: 'Checkout', Panel: ControlsPanel },
]);

/**
 * The three columns of the till, each holding sections that follow one another in
 * `REGISTER_SECTIONS`: what opens and feeds the lane, then the bill, then what the shopper asks and
 * the end of the checkout. Read column by column, the screen is in the order of the sections.
 */
const TILL_COLUMNS: readonly { readonly name: string; readonly ids: readonly string[] }[] = [
  { name: 'left', ids: ['lane', 'pairing', 'catalog'] },
  { name: 'bill', ids: ['basket', 'discounts', 'total'] },
  { name: 'right', ids: ['requests', 'checkout'] },
];

/**
 * The register screen: each panel in its own section under a level-two heading, in the order of
 * `REGISTER_SECTIONS`, with the section's refused commands after it, then the live region. The
 * sections stand in three columns, which keep that order. Every panel receives the same view and
 * actions.
 */
export function RegisterScreen({ view, actions }: PanelProps) {
  return (
    <>
      <div className="till">
        {TILL_COLUMNS.map(({ name, ids }) => (
          <div key={name} className={`till-column till-${name}`}>
            {REGISTER_SECTIONS.filter(({ id }) => ids.includes(id)).map(
              ({ id, title, Panel, refusals = [] }) => (
                <section
                  key={id}
                  id={`panel-${id}`}
                  className={`register-section section-${id}`}
                  aria-labelledby={`panel-${id}-title`}
                >
                  <h2 id={`panel-${id}-title`}>{title}</h2>
                  <Panel view={view} actions={actions} />
                  {refusals.map((kind) => (
                    <RefusalStatus key={kind} view={view} kind={kind} />
                  ))}
                </section>
              ),
            )}
          </div>
        ))}
      </div>
      <Announcer view={view} actions={actions} />
    </>
  );
}

/** The web app: the shell around the register screen. */
export function App() {
  const { view, actions } = useRegister();
  return (
    <AppShell>
      <RegisterScreen view={view} actions={actions} />
    </AppShell>
  );
}
