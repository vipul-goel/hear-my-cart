import { DEMO_LANES_PATH, LaneLabelSchema, REGISTER_EVENTS_PATH } from '@hear-my-cart/contracts';
import { describe, expect, it, onTestFinished } from 'vitest';

import { createTestApp } from '../../support/harness.js';
import { localVoiceEnv } from '../voice/voice-call.js';
import {
  APPLIED,
  CODE_NOT_ACCEPTED_OR_TYPE,
  CODE_PROMPT,
  ITEMS,
  NUMBER_B,
  NUMBER_C,
  SPEECH_IN_CODE_ENTRY,
  expectUntouched,
  markLane,
  openParty,
  openTwoLanes,
  openWorld,
  requestLane,
  type World,
} from './helpers/index.js';

/*
 * What a stranger can find out about lanes, and how many one address can open (docs/TEST_PLAN.md
 * T01; docs/FEATURES.md section 8, "Pairing codes" and "Sessions and lanes"; docs/EDGE_CASES.md
 * EC-PAIR-25 and EC-PAIR-27).
 */

const TOTAL_OF_B = 'Your current total is five hundred twenty rupees.';

/** The documented default: 10 new lanes per address in 10 minutes. */
const LANES_PER_ADDRESS = 10;
const WINDOW_MS = 600_000;

/** The close code of a register socket that names no live session. */
const SESSION_ENDED = 4001;

/** The whole server, with the fail-closed tracker: no test here needs a readback heard to its end. */
const REAL_APP = { app: 'failClosed' } as const;

/**
 * Every route of the server in local mode, as the server itself prints them (docs/TRD.md). The
 * routes under /api/dev, which are for tests, and /dev/caller, the socket of a typed call, exist
 * only outside production. The built page, which no test server has, adds its static files.
 */
const ROUTES = [
  '├── /healthz (GET, HEAD)',
  '├── /api/demo/lanes (POST)',
  '├── /api/dev/lanes/:lane/requests (POST)',
  '├── /api/dev/lanes/:lane/faults (DELETE)',
  '│   ├── /commit (PUT)',
  '│   └── /receipt (PUT)',
  '├── /register/events (GET, HEAD)',
  '├── /voice/incoming (POST)',
  '├── /voice/status (POST)',
  '├── /voice/relay (GET, HEAD)',
  '└── /dev/caller (GET, HEAD)',
];

/** The paths of those routes that name no lane, and where else a list of lanes might be. */
const PATHS = [
  '/',
  '/healthz',
  '/voice/incoming',
  '/voice/status',
  '/voice/relay',
  '/dev/caller',
  REGISTER_EVENTS_PATH,
  DEMO_LANES_PATH,
  `${DEMO_LANES_PATH}/`,
  `${DEMO_LANES_PATH}?all=1`,
  `${DEMO_LANES_PATH}/all`,
  '/api',
  '/api/demo',
  '/api/demo/lane',
  '/api/dev',
  '/api/dev/lanes',
  '/api/dev/lanes/',
  '/api/dev/requests',
  '/api/dev/faults',
  '/api/lanes',
  '/api/sessions',
  '/api/baskets',
  '/api/calls',
  '/api/requests',
  '/lanes',
  '/lanes.json',
  '/register',
  '/register/lanes',
  '/sessions',
  '/status',
  '/metrics',
  '/debug',
  '/debug/lanes',
  '/admin',
] as const;

/** Every lane the register holds now, found by asking for each label there can be. */
function lanesHeld(world: World): string[] {
  const held: string[] = [];
  for (let digits = 1_000; digits <= 9_999; digits += 1) {
    const label = LaneLabelSchema.parse(`Lane ${String(digits)}`);
    if (world.services.store.hasLane(label)) held.push(label);
  }
  return held;
}

describe('[T01] nothing lists the lanes', () => {
  it('[T01] the routes of the running server are the written ones and no other, and only the health check and the three sockets answer a GET [EC-PAIR-25]', async () => {
    const testApp = await createTestApp({ env: localVoiceEnv('full') });
    onTestFinished(() => testApp.close());
    const routes = testApp.app.fastify.printRoutes({ commonPrefix: false });
    expect(routes.trimEnd().split('\n')).toEqual(ROUTES);
  });

  it('[T01] none of the paths tried, every route of the server among them, gives a list of lanes or the label of any, asked with no cookie, with the cookie of lane A and with that of lane B [EC-PAIR-25]', async () => {
    const { world, a, b } = await openTwoLanes(REAL_APP);
    const marks = [markLane(world, a), markLane(world, b)];
    const labels = [a.cashier.lane, b.cashier.lane];
    const digits = labels.map((lane) => lane.replace(/\D/g, ''));
    const paths = [
      ...PATHS,
      // With the other lane's label in the path or the query.
      ...digits.flatMap((each) => [
        `${DEMO_LANES_PATH}/${each}`,
        `${DEMO_LANES_PATH}/${encodeURIComponent(`Lane ${each}`)}`,
        `${DEMO_LANES_PATH}?lane=${each}`,
        ...['', '/requests', '/faults', '/faults/commit', '/faults/receipt'].map(
          (rest) => `/api/dev/lanes/${encodeURIComponent(`Lane ${each}`)}${rest}`,
        ),
      ]),
    ];
    const cookies: readonly Record<string, string>[] = [
      {},
      { cookie: a.cashier.cookie },
      { cookie: b.cashier.cookie },
    ];
    for (const path of paths) {
      for (const cookie of cookies) {
        const response = await fetch(`${world.registerOrigin}${path}`, { headers: cookie });
        const body = await response.text();
        const seen = `${JSON.stringify([...response.headers])} ${body}`;
        for (const value of [...labels, a.cashier.bill().id, b.cashier.bill().id]) {
          expect(seen, `GET ${path}`).not.toContain(value);
        }
        expect(body, `GET ${path}`).not.toMatch(/\bLane \d/);
        expect(response.headers.get('set-cookie'), `GET ${path}`).toBeNull();
        if (path.startsWith('/api')) expect(response.status, `GET ${path}`).toBe(404);
        if (path === '/healthz') expect(body).toBe('{"ok":true}');
      }
    }
    expect(lanesHeld(world).sort()).toEqual([...labels].sort());
    for (const mark of marks) expectUntouched(mark);
  });

  it('[T01] the labels of lanes open at once all differ, and another server draws others [EC-PAIR-25]', async () => {
    const draw = async (seed: number): Promise<string[]> => {
      const world = await openWorld({ ...REAL_APP, seed });
      const labels: string[] = [];
      for (let count = 0; count < LANES_PER_ADDRESS; count += 1) {
        const { status, lane } = await requestLane(world.registerOrigin);
        expect(status).toBe(201);
        labels.push(String(lane));
      }
      expect(new Set(labels).size).toBe(LANES_PER_ADDRESS);
      expect(lanesHeld(world)).toEqual([...labels].sort());
      return labels;
    };
    const first = await draw(1);
    const second = await draw(2);
    expect(second).not.toEqual(first);
    // Not handed out in order either, up or down.
    expect(first).not.toEqual([...first].sort());
    expect(first).not.toEqual([...first].sort().reverse());
  });

  it('[T01] the label of a lane alone opens neither its register socket nor a call to it [EC-PAIR-25]', async () => {
    const { world, a, b } = await openTwoLanes(REAL_APP);
    const marks = [markLane(world, a), markLane(world, b)];
    const { lane } = a.cashier;
    const digits = lane.replace(/\D/g, '');
    const cookieName = a.cashier.cookie.slice(0, a.cashier.cookie.indexOf('='));
    const spare = await world.openLane('sample');
    expect(await spare.issueCode()).toEqual(APPLIED);

    for (const value of [encodeURIComponent(lane), digits]) {
      for (const name of [cookieName, 'lane']) {
        const attempt = await world.presentCookie(`${name}=${value}`);
        expect(attempt).toMatchObject({
          accepted: false,
          close: { code: SESSION_ENDED },
          frames: [],
        });
      }
    }

    // As the relay token of a call.
    const { twiml, callSid } = a.caller.credentials;
    for (const credentials of [
      { twiml: { ...twiml, relayToken: lane }, callSid },
      { twiml: { ...twiml, relayToken: digits }, callSid },
    ]) {
      const attempt = await world.presentRelay(credentials);
      expect(attempt).toMatchObject({ refusedStatus: null, close: { code: 1008 }, lines: [] });
    }

    // Spoken or typed where the code is asked for.
    const stranger = await world.dial(NUMBER_C);
    expect(await stranger.press('2')).toEqual([CODE_PROMPT]);
    expect(await stranger.say(`I am at ${lane}`)).toEqual([SPEECH_IN_CODE_ENTRY]);
    expect(await stranger.press(digits)).toEqual([]);
    expect(await stranger.press('00')).toEqual([CODE_NOT_ACCEPTED_OR_TYPE]);
    expect(await stranger.press(`00${digits}`)).toEqual([CODE_NOT_ACCEPTED_OR_TYPE]);
    expect(world.services.pairing.linkOf(stranger.handle)).toBeNull();
    for (const mark of marks) expectUntouched(mark);
  });
});

describe('[T01] the limit of new lanes', () => {
  it('[T01] one address opens ten lanes in ten minutes; the next request gets 429, no cookie and no lane, until the window has passed; a caller at a running lane notices nothing, and the log holds no address [EC-PAIR-27]', async () => {
    const world = await openWorld(REAL_APP);
    const firstAt = world.scheduler.now();
    const b = await openParty(world, NUMBER_B, [{ item: ITEMS.filterCoffee, quantity: 2 }]);
    const markOfB = markLane(world, b);
    for (let opened = 1; opened < LANES_PER_ADDRESS; opened += 1) {
      const { status } = await requestLane(world.registerOrigin);
      expect(status, `lane ${String(opened + 1)}`).toBe(201);
    }
    const held = lanesHeld(world);
    expect(held).toHaveLength(LANES_PER_ADDRESS);

    const expectRefused = async (): Promise<void> => {
      const response = await fetch(`${world.registerOrigin}${DEMO_LANES_PATH}`, {
        method: 'POST',
        headers: { origin: world.registerOrigin, 'content-type': 'application/json' },
        body: '{}',
      });
      expect(response.status).toBe(429);
      expect(response.headers.get('set-cookie')).toBeNull();
      expect(await response.text()).not.toMatch(/lane/i);
      expect(lanesHeld(world)).toEqual(held);
    };
    await expectRefused();
    await world.passUntil(firstAt + WINDOW_MS - 1);
    await expectRefused();
    expectUntouched(markOfB);

    // Ten minutes after the first lane there is room for one, and not for a second.
    await world.pass(1);
    const again = await requestLane(world.registerOrigin);
    expect(again.status).toBe(201);
    expect(again.cookie).not.toBeNull();
    expect(lanesHeld(world)).toEqual([...held, String(again.lane)].sort());
    expect((await requestLane(world.registerOrigin)).status).toBe(429);

    expectUntouched(markOfB);
    expect(await b.caller.press('3')).toEqual([TOTAL_OF_B]);

    const requests = world.capture.records().filter(({ statusCode }) => statusCode === 429);
    expect(requests, 'the refusals were logged').toHaveLength(3);
    for (const line of world.capture.lines) {
      expect(line).not.toMatch(/\d{1,3}(?:\.\d{1,3}){3}|::1|::ffff|localhost/i);
    }
  });
});
