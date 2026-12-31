import {
  REGISTER_EVENTS_PATH,
  ServerEventSchema,
  type CallHandle,
  type ServerEvent,
} from '@hear-my-cart/contracts';
import type { Locator, Page, WebSocketRoute } from '@playwright/test';

import {
  expect,
  type OpenRegisterOptions,
  type RegisterPage,
  type ServerSide,
} from '../register/fixtures.js';
import { PAIRING_TEXT } from '../staffed/words.js';

/*
 * What the tests of the register's look share: tools that run in the page and read what the browser
 * computed (colours, edges, focus rings, motion, boxes), and the steps that bring the page to a
 * state. Nothing here knows a class name of the page or a value of its style sheets: a colour is
 * judged as it is drawn, after every rule, opacity and background behind it.
 */

/** The three colours with a meaning, and the two grounds, as the browser gives them. */
export const YELLOW = 'rgb(255, 212, 0)';
export const GREEN = 'rgb(10, 92, 54)';
export const WHITE = 'rgb(255, 255, 255)';
export const GREY = 'rgb(220, 226, 225)';

/** The least contrast of a control's edge, a focus ring and large text (WCAG 2.2 AA). */
export const MIN_CONTRAST = 3;

/** Text from this size on, in CSS pixels, is large text in WCAG 2.2. */
export const LARGE_TEXT_PX = 24;

/*
 * The page side
 */

/** Where a meaningful colour is, by what the place is on the screen. */
export interface ColouredPlace {
  /** A pending caller, a request card, a bill line, or anywhere else. */
  readonly kind: 'caller' | 'card' | 'line' | 'other';
  /** The words of the place: of the whole line or card, or of the coloured element itself. */
  readonly words: string;
  /** Every value of the colour found there, by the property that has it. */
  readonly values: readonly string[];
}

/** One animation or transition that began on the page. */
export interface Motion {
  readonly type: 'animation' | 'transition';
  /** The animation's name, or the property of the transition. */
  readonly name: string;
  /** A number for the element it ran on, the same for each one that ran there. */
  readonly element: number;
  /** The words of the bill line the element is in, or null when it is in none. */
  readonly line: string | null;
  readonly iterations: number;
  /** When it began and how long it takes, in milliseconds, or null when the browser does not say. */
  readonly start: number | null;
  readonly duration: number | null;
}

/** What is seen behind an element at the two ends of the motions that ran on the page. */
export interface MotionEnds {
  readonly start: string;
  readonly end: string;
}

/** How the page lays its content out. */
export interface Measured {
  /** How far the document scrolls sideways, in CSS pixels. */
  readonly sideways: number;
  /** Elements that hide a part of their own content. */
  readonly clipped: readonly string[];
  /** Controls and texts past the left or right side of the page, or texts past their control. */
  readonly outside: readonly string[];
  /** Controls and texts drawn on top of one another. */
  readonly overlapping: readonly string[];
  /** How many controls and pieces of text were looked at. */
  readonly items: number;
}

/** The line or lines that show where focus is. */
export interface Ring {
  /** The colour behind the control that has focus. */
  readonly ground: string;
  /** The width of the widest line, in CSS pixels. */
  readonly width: number;
  /** The best contrast of a line with the colour behind the control. */
  readonly onGround: number;
  /** The best contrast of a line with the control itself, or null when no line touches it. */
  readonly onControl: number | null;
}

/** A piece of text or a drawing, with its contrast as it is seen. */
export interface Legibility {
  readonly contrast: number;
  /** The font size in CSS pixels. */
  readonly size: number;
}

interface LookTools {
  solidButtons: () => string[];
  describe: (element: Element) => string;
  yellow: () => ColouredPlace[];
  green: () => ColouredPlace[];
  ground: (element: Element, own: boolean) => string;
  edges: (element: Element) => number[];
  ring: (element: Element) => Ring;
  legibility: (element: Element, pseudo: string | null) => Legibility;
  measure: () => Measured;
  motions: () => Motion[];
  motionEnds: () => MotionEnds[];
  watchLive: () => void;
  liveTexts: () => string[];
}

declare global {
  interface Window {
    /** The tools the look tests use in the page. Set by `installLook`. */
    __look?: LookTools;
  }
}

/** Runs in the page before any page script. It changes nothing the page shows. */
function installLook(): void {
  interface Colour {
    readonly r: number;
    readonly g: number;
    readonly b: number;
    readonly a: number;
  }

  /*
   * Colours
   */

  const known = new Map<string, Colour>();
  let pen: CanvasRenderingContext2D | null = null;

  /** Any colour the browser can compute, in whatever notation, as red, green, blue and alpha. */
  const parse = (value: string): Colour => {
    const cached = known.get(value);
    if (cached !== undefined) return cached;
    if (pen === null) {
      const canvas = document.createElement('canvas');
      canvas.width = 1;
      canvas.height = 1;
      pen = canvas.getContext('2d', { willReadFrequently: true });
    }
    if (pen === null) throw new Error('The browser gives no canvas to read colours with.');
    if (!CSS.supports('color', value)) throw new Error(`Not a colour: ${value}`);
    pen.clearRect(0, 0, 1, 1);
    pen.fillStyle = value;
    pen.fillRect(0, 0, 1, 1);
    const [r = 0, g = 0, b = 0, a = 0] = pen.getImageData(0, 0, 1, 1).data;
    const colour = { r, g, b, a: a / 255 };
    known.set(value, colour);
    return colour;
  };

  const over = (top: Colour, under: Colour): Colour => {
    const mix = (one: number, two: number) => one * top.a + two * (1 - top.a);
    return { r: mix(top.r, under.r), g: mix(top.g, under.g), b: mix(top.b, under.b), a: 1 };
  };

  const asText = ({ r, g, b }: Colour): string =>
    `rgb(${String(Math.round(r))}, ${String(Math.round(g))}, ${String(Math.round(b))})`;

  const luminance = ({ r, g, b }: Colour): number => {
    const linear = (channel: number) => {
      const part = channel / 255;
      return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
  };

  const contrast = (one: Colour, two: Colour): number => {
    const [first, second] = [luminance(one), luminance(two)];
    return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
  };

  const hue = ({ r, g, b }: Colour): { degrees: number; saturation: number } => {
    const most = Math.max(r, g, b);
    const spread = most - Math.min(r, g, b);
    if (spread === 0) return { degrees: 0, saturation: 0 };
    let sixth = (r - g) / spread + 4;
    if (most === r) sixth = ((g - b) / spread + 6) % 6;
    else if (most === g) sixth = (b - r) / spread + 2;
    return { degrees: sixth * 60, saturation: spread / most };
  };

  /** Yellow is a bright colour: ink laid thinly over it is a dark olive, and no yellow. */
  const isYellow = (colour: Colour): boolean => {
    const { degrees, saturation } = hue(colour);
    const bright = luminance(colour) > 0.3;
    return colour.a > 0.02 && saturation > 0.1 && degrees >= 38 && degrees <= 66 && bright;
  };

  const isGreen = (colour: Colour): boolean => {
    const { degrees, saturation } = hue(colour);
    return colour.a > 0.02 && saturation > 0.1 && degrees > 66 && degrees <= 175;
  };

  /** What is seen behind an element: every background up to the first solid one, laid together. */
  const groundOf = (element: Element, own: boolean): Colour => {
    const layers: Colour[] = [];
    let at: Element | null = own ? element : element.parentElement;
    while (at !== null) {
      const layer = parse(getComputedStyle(at).backgroundColor);
      if (layer.a > 0) layers.push(layer);
      if (layer.a === 1) break;
      at = at.parentElement;
    }
    return layers.reduceRight<Colour>((under, layer) => over(layer, under), {
      r: 255,
      g: 255,
      b: 255,
      a: 1,
    });
  };

  const COLOUR_TEXT = /(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\([^()]*\)|#[0-9a-f]{3,8}\b/gi;
  const coloursIn = (value: string): string[] => value.match(COLOUR_TEXT) ?? [];

  const pixels = (value: string): number => Number.parseFloat(value) || 0;

  /*
   * Elements
   */

  const words = (element: Element | null): string =>
    (element?.textContent ?? '').replace(/\s+/g, ' ').trim();

  const sectionOf = (element: Element): string =>
    words(element.closest('section')?.querySelector('h2') ?? null);

  /** Whether an element is kept from the screen: not drawn, or drawn in a box of one pixel. */
  const unseen = (element: Element): boolean => {
    if (!element.checkVisibility({ visibilityProperty: true })) return true;
    for (let at: Element | null = element; at !== null; at = at.parentElement) {
      const style = getComputedStyle(at);
      if (style.position !== 'absolute' && style.position !== 'fixed') continue;
      const box = at.getBoundingClientRect();
      if (box.width <= 1 || box.height <= 1 || style.clipPath.startsWith('inset(50%')) return true;
    }
    return false;
  };

  const describe = (element: Element): string => {
    const index = Array.from(document.querySelectorAll(element.tagName)).indexOf(element);
    return `${sectionOf(element)}, ${element.tagName.toLowerCase()} ${String(index)}: ${words(element)}`;
  };

  const solidButtons = (): string[] =>
    Array.from(document.querySelectorAll('button, [role="button"], input[type="submit"]'))
      .filter((button) => !unseen(button))
      .filter((button) => {
        const style = getComputedStyle(button);
        const ground = parse(style.backgroundColor);
        return ground.a > 0.9 && luminance(ground) < 0.15 && luminance(parse(style.color)) > 0.5;
      })
      .map(describe);

  /*
   * The two colours with a meaning
   */

  /** Every colour an element is drawn with, by the property that has it. */
  const drawnWith = (element: Element): { property: string; value: string }[] => {
    const found: { property: string; value: string }[] = [];
    for (const pseudo of [null, '::before', '::after']) {
      const style = getComputedStyle(element, pseudo);
      if (pseudo !== null && (style.content === 'none' || style.content === 'normal')) continue;
      const add = (property: string, value: string) => {
        for (const each of coloursIn(value)) {
          found.push({ property: `${pseudo ?? ''}${property}`, value: each });
        }
      };
      add('background', style.backgroundColor);
      add('background', style.backgroundImage);
      add('shadow', style.boxShadow);
      for (const side of ['Top', 'Right', 'Bottom', 'Left'] as const) {
        if (style[`border${side}Style`] !== 'none' && pixels(style[`border${side}Width`]) > 0) {
          add('border', style[`border${side}Color`]);
        }
      }
      if (style.outlineStyle !== 'none' && pixels(style.outlineWidth) > 0) {
        add('outline', style.outlineColor);
      }
      if (style.accentColor !== 'auto' && element instanceof HTMLInputElement) {
        add('accent', style.accentColor);
      }
      const ownText = Array.from(element.childNodes).some(
        (node) => node.nodeType === Node.TEXT_NODE && (node.textContent ?? '').trim() !== '',
      );
      if (ownText || pseudo !== null || element instanceof HTMLInputElement) {
        add('text', style.color);
      }
      if (element instanceof SVGGeometryElement) {
        add('drawing', style.fill);
        add('drawing', style.stroke);
      }
    }
    return found;
  };

  /** The places a colour is in, each once: a line and a card count as a whole. */
  const placesOf = (
    wanted: (colour: Colour) => boolean,
    property: (name: string) => boolean,
  ): ColouredPlace[] => {
    const places = new Map<
      Element,
      { kind: ColouredPlace['kind']; words: string; values: Set<string> }
    >();
    for (const element of Array.from(document.querySelectorAll('body, body *'))) {
      if (unseen(element)) continue;
      const values = drawnWith(element).filter(({ value }) => wanted(parse(value)));
      if (values.length === 0) continue;
      const strange = values.filter((each) => !property(each.property));
      const line = element.closest('tbody tr');
      const card = sectionOf(element) === 'Requests' ? element.closest('li') : null;
      const inside = Array.from(places.keys()).find((place) => place.contains(element));
      const place = line ?? card ?? inside ?? element;
      let kind: ColouredPlace['kind'] = 'other';
      if (strange.length > 0) kind = 'other';
      else if (line !== null) kind = 'line';
      else if (card !== null) kind = 'card';
      else if (sectionOf(element) === 'Pairing') kind = 'caller';
      const entry = places.get(place) ?? { kind, words: words(place), values: new Set<string>() };
      if (kind === 'other') entry.kind = 'other';
      for (const each of values) {
        entry.values.add(`${each.property} ${asText(over(parse(each.value), parse('white')))}`);
      }
      places.set(place, entry);
    }
    return Array.from(places.values(), (each) => ({ ...each, values: Array.from(each.values) }));
  };

  const yellow = (): ColouredPlace[] =>
    // The ground of a place, with what carries the ground on to the edge. Never text or a drawing.
    placesOf(isYellow, (name) => /(?:background|shadow|border)$/.test(name));

  const green = (): ColouredPlace[] =>
    Array.from(document.querySelectorAll('body, body *'))
      .filter((element) => !unseen(element))
      .flatMap((element) => {
        const values = drawnWith(element).filter(({ value }) => isGreen(parse(value)));
        if (values.length === 0) return [];
        // A drawing has no words of its own: it stands for those it is drawn beside.
        let named: Element | null = element;
        while (named !== null && words(named) === '') named = named.parentElement;
        const card = sectionOf(element) === 'Requests' ? element.closest('li') : null;
        return [
          {
            kind: card === null ? ('other' as const) : ('card' as const),
            words: words(named),
            values: values.map(({ property, value }) => `${property} ${asText(parse(value))}`),
          },
        ];
      });

  /*
   * Edges, focus rings and text
   */

  interface Shadow {
    readonly colour: Colour;
    readonly spread: number;
    readonly inset: boolean;
  }

  /** The box shadows that draw a line around an element: no offset and no blur. */
  const shadowLines = (style: CSSStyleDeclaration): Shadow[] => {
    if (style.boxShadow === 'none') return [];
    return style.boxShadow.split(/,(?![^(]*\))/).flatMap((shadow) => {
      const [colour] = coloursIn(shadow);
      if (colour === undefined) return [];
      const lengths = shadow.replace(colour, '').match(/-?[\d.]+px/g) ?? [];
      const [across = 0, down = 0, blur = 0, spread = 0] = lengths.map(pixels);
      if (across !== 0 || down !== 0 || blur !== 0 || spread <= 0) return [];
      return [{ colour: parse(colour), spread, inset: /\binset\b/.test(shadow) }];
    });
  };

  /** The contrast of each of an element's four sides with what is behind the element. */
  const edges = (element: Element): number[] => {
    const style = getComputedStyle(element);
    const ground = groundOf(element, false);
    const line = shadowLines(style).find(({ spread }) => spread >= 1);
    return (['Top', 'Right', 'Bottom', 'Left'] as const).map((side) => {
      const drawn =
        !['none', 'hidden'].includes(style[`border${side}Style`]) &&
        pixels(style[`border${side}Width`]) >= 1;
      if (drawn) return contrast(over(parse(style[`border${side}Color`]), ground), ground);
      return line === undefined ? 1 : contrast(over(line.colour, ground), ground);
    });
  };

  const ring = (element: Element): Ring => {
    const style = getComputedStyle(element);
    const ground = groundOf(element, false);
    const own = groundOf(element, true);
    const outer = shadowLines(style).filter(({ inset }) => !inset);
    const lines = outer.map(({ colour, spread }) => ({ colour, width: spread, touches: true }));
    if (style.outlineStyle !== 'none' && pixels(style.outlineWidth) > 0) {
      lines.push({
        colour: parse(style.outlineColor),
        width: pixels(style.outlineWidth),
        touches: pixels(style.outlineOffset) <= 0,
      });
    }
    const best = (on: Colour, which: typeof lines) =>
      Math.max(1, ...which.map(({ colour }) => contrast(over(colour, on), on)));
    const touching = lines.filter(({ touches }) => touches);
    return {
      ground: asText(ground),
      width: Math.max(0, ...lines.map(({ width }) => width)),
      onGround: best(ground, lines),
      onControl: touching.length === 0 ? null : best(own, touching),
    };
  };

  const legibility = (element: Element, pseudo: string | null): Legibility => {
    const style = getComputedStyle(element, pseudo);
    let opacity = pseudo === null ? 1 : Number(style.opacity);
    for (let at: Element | null = element; at !== null; at = at.parentElement) {
      opacity *= Number(getComputedStyle(at).opacity);
    }
    const ground = groundOf(element, true);
    const colour = parse(style.color);
    const seen = over({ ...colour, a: colour.a * opacity }, ground);
    return { contrast: contrast(seen, ground), size: pixels(style.fontSize) };
  };

  /*
   * Layout
   */

  const measure = (): Measured => {
    const root = document.documentElement;
    const name = (element: Element) =>
      `${element.tagName.toLowerCase()} "${words(element).slice(0, 40)}"`;
    const scope = Array.from(
      document.querySelectorAll('header, header *, main, main *, footer, footer *'),
    ).filter((element) => !unseen(element));
    const clipped = scope
      .filter((element) => {
        const style = getComputedStyle(element);
        const cuts = (value: string) => value !== 'visible';
        return (
          (cuts(style.overflowX) && element.scrollWidth > element.clientWidth + 1) ||
          (cuts(style.overflowY) && element.scrollHeight > element.clientHeight + 1)
        );
      })
      .map(name);

    interface Item {
      readonly owner: Element;
      readonly name: string;
      readonly left: number;
      readonly right: number;
      readonly top: number;
      readonly bottom: number;
    }
    const CONTROL = 'button, input, a[href]';
    const outside: string[] = [];
    const items: Item[] = [];
    for (const element of scope) {
      const control = element.closest(CONTROL);
      if (element === control) {
        const { left, right, top, bottom } = element.getBoundingClientRect();
        items.push({ owner: element, name: name(element), left, right, top, bottom });
      }
      for (const node of Array.from(element.childNodes)) {
        if (node.nodeType !== Node.TEXT_NODE || (node.textContent ?? '').trim() === '') continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const box of Array.from(range.getClientRects())) {
          if (box.width <= 1) continue;
          if (control !== null) {
            const holder = control.getBoundingClientRect();
            if (box.left < holder.left - 1 || box.right > holder.right + 1) {
              outside.push(`the text of ${name(control)}`);
            }
            continue;
          }
          // A text's box is as high as its font, which is more than its letters: the middle half
          // of it is where letters are in any case.
          const quarter = box.height / 4;
          items.push({
            owner: element,
            name: name(element),
            left: box.left,
            right: box.right,
            top: box.top + quarter,
            bottom: box.bottom - quarter,
          });
        }
      }
    }
    // What a style sheet writes before or after an element is in no text node: a box that its
    // content is too wide for gives it away.
    for (const element of scope) {
      const box = element.getBoundingClientRect();
      const wide = getComputedStyle(element).overflowX === 'visible' ? element.scrollWidth : 0;
      const past = Math.max(box.right, box.left + wide) - root.clientWidth;
      if (past > 0.5) outside.push(`${name(element)} by ${String(Math.round(past))} pixels`);
    }
    for (const item of items) {
      if (item.left < -0.5 || item.right > root.clientWidth + 0.5) outside.push(item.name);
    }
    const overlapping: string[] = [];
    items.forEach((one, first) => {
      for (const two of items.slice(first + 1)) {
        if (one.owner === two.owner) continue;
        const across = Math.min(one.right, two.right) - Math.max(one.left, two.left);
        const down = Math.min(one.bottom, two.bottom) - Math.max(one.top, two.top);
        if (across > 1 && down > 1) overlapping.push(`${one.name} and ${two.name}`);
      }
    });
    return {
      sideways: root.scrollWidth - root.clientWidth,
      clipped,
      outside,
      overlapping,
      items: items.length,
    };
  };

  /*
   * Motion
   */

  const started: { motion: Motion; animation: Animation | null; target: Element }[] = [];
  const numbers = new Map<Element, number>();
  const note = (type: Motion['type'], name: string, target: EventTarget | null): void => {
    if (!(target instanceof Element)) return;
    const element = numbers.get(target) ?? numbers.size;
    numbers.set(target, element);
    const line = target.closest('tbody tr');
    const animation =
      target
        .getAnimations()
        .find((each) => each instanceof CSSAnimation && each.animationName === name) ?? null;
    const timing = animation?.effect?.getComputedTiming();
    const start = animation?.startTime;
    started.push({
      motion: {
        type,
        name,
        element,
        line: line === null ? null : words(line),
        iterations: timing?.iterations ?? 1,
        start: typeof start === 'number' ? Math.round(start) : null,
        duration: typeof timing?.duration === 'number' ? timing.duration : null,
      },
      animation,
      target,
    });
  };
  window.addEventListener(
    'animationstart',
    (event) => {
      note('animation', event.animationName, event.target);
    },
    true,
  );
  window.addEventListener(
    'transitionrun',
    (event) => {
      note('transition', event.propertyName, event.target);
    },
    true,
  );

  /**
   * Puts every animation back to its first moment and then to its end, and reads both. They go back
   * together: a line and its cells each have a part in what is seen.
   */
  const motionEnds = (): MotionEnds[] => {
    const all = started.flatMap(({ animation, target }) =>
      animation === null ? [] : [{ animation, target }],
    );
    for (const { animation } of all) {
      animation.pause();
      animation.currentTime = 0;
    }
    const starts = all.map(({ target }) => asText(groundOf(target, true)));
    for (const { animation } of all) animation.finish();
    return all.map(({ target }, index) => ({
      start: starts[index] ?? '',
      end: asText(groundOf(target, true)),
    }));
  };

  /*
   * Live regions
   */

  const LIVE =
    '[aria-live]:not([aria-live="off"]), [role="status"], [role="alert"], [role="log"], output';
  const live: string[] = [];
  const watchLive = (): void => {
    new MutationObserver((records) => {
      const regions = new Set<Element>();
      for (const { target, addedNodes } of records) {
        const element = target instanceof Element ? target : target.parentElement;
        const region = element?.closest(LIVE);
        if (region != null) regions.add(region);
        for (const node of Array.from(addedNodes)) {
          if (!(node instanceof Element)) continue;
          for (const each of Array.from(node.querySelectorAll(LIVE))) regions.add(each);
          if (node.matches(LIVE)) regions.add(node);
        }
      }
      for (const region of regions) {
        const text = words(region);
        if (text !== '') live.push(text);
      }
    }).observe(document.body, { childList: true, characterData: true, subtree: true });
  };

  window.__look = {
    solidButtons,
    describe,
    yellow,
    green,
    ground: (element, own) => asText(groundOf(element, own)),
    edges,
    ring,
    legibility,
    measure,
    motions: () => started.map(({ motion }) => motion),
    motionEnds,
    watchLive,
    // The same text written twice in a row is one text.
    liveTexts: () => live.filter((text, index) => text !== live[index - 1]),
  };
}

/*
 * The test side
 */

/** The type of the `openRegister` fixture. */
type OpenRegister = (options?: OpenRegisterOptions) => Promise<RegisterPage>;

/** A size of the browser window. */
export interface Size {
  readonly width: number;
  readonly height: number;
}

/** The screen the register was drawn for. */
export const DESK: Size = { width: 1440, height: 800 };

/** Opens a register page, not yet loaded, with the look tools in it. */
export async function openLook(
  openRegister: OpenRegister,
  contextOptions: OpenRegisterOptions['contextOptions'] = {},
): Promise<RegisterPage> {
  const reg = await openRegister({ contextOptions: { viewport: DESK, ...contextOptions } });
  await reg.context.addInitScript(installLook);
  return reg;
}

/** Runs one of the page tools that needs no element. */
async function ask<T>(page: Page, tool: (look: LookTools) => T): Promise<T> {
  const look = await page.evaluateHandle(() => {
    if (window.__look === undefined) throw new Error('The look tools are not in this page.');
    return window.__look;
  });
  try {
    return await look.evaluate(tool);
  } finally {
    await look.dispose();
  }
}

export const yellowPlaces = (page: Page): Promise<ColouredPlace[]> =>
  ask(page, (look) => look.yellow());
export const greenPlaces = (page: Page): Promise<ColouredPlace[]> =>
  ask(page, (look) => look.green());
export const measured = (page: Page): Promise<Measured> => ask(page, (look) => look.measure());
export const motionsOf = (page: Page): Promise<Motion[]> => ask(page, (look) => look.motions());
export const motionEndsOf = (page: Page): Promise<MotionEnds[]> =>
  ask(page, (look) => look.motionEnds());
export const liveTexts = (page: Page): Promise<string[]> => ask(page, (look) => look.liveTexts());

/** From now on, every text a live region of the page is given is kept for `liveTexts`. */
export async function watchLive(page: Page): Promise<void> {
  await ask(page, (look) => {
    look.watchLive();
  });
}

/** The colour behind an element; with `own`, the element's own background is part of it. */
export async function groundOf(target: Locator, own = false): Promise<string> {
  return target.evaluate((element, inner) => {
    if (window.__look === undefined) throw new Error('The look tools are not in this page.');
    return window.__look.ground(element, inner);
  }, own);
}

/** The contrast of each of the four sides of a control with what is behind it. */
export async function edgesOf(target: Locator): Promise<number[]> {
  return target.evaluate((element) => {
    if (window.__look === undefined) throw new Error('The look tools are not in this page.');
    return window.__look.edges(element);
  });
}

/** The focus ring of an element that has focus. */
export async function ringOf(target: Locator): Promise<Ring> {
  await expect(target).toBeFocused();
  return target.evaluate((element) => {
    if (window.__look === undefined) throw new Error('The look tools are not in this page.');
    return window.__look.ring(element);
  });
}

/** How well an element's own text, or its drawing, is told from what is behind it. */
export async function legibilityOf(target: Locator): Promise<Legibility> {
  return target.evaluate((element) => {
    if (window.__look === undefined) throw new Error('The look tools are not in this page.');
    return window.__look.legibility(element, null);
  });
}

/** A number or an arrow that a card draws, as it is seen. */
export interface DrawnPart extends Legibility {
  /** The number in digits, or "arrow". */
  readonly part: string;
}

/**
 * The numbers and arrows a card draws for the eye alone, hidden from screen readers, in the order
 * they stand: written in the page or by a style sheet before or after an element.
 */
export async function drawnChange(card: Locator): Promise<DrawnPart[]> {
  return card.evaluate((element) => {
    const look = window.__look;
    if (look === undefined) throw new Error('The look tools are not in this page.');
    const parts: DrawnPart[] = [];
    const add = (text: string, holder: Element, pseudo: string | null): void => {
      for (const found of text.match(/\d+|[\u2190-\u21ff\u2794-\u27bf]/g) ?? []) {
        const part = /\d/.test(found) ? found : 'arrow';
        parts.push({ part, ...look.legibility(holder, pseudo) });
      }
    };
    const read = (at: Element): void => {
      if (at instanceof SVGSVGElement) {
        parts.push({ part: 'arrow', ...look.legibility(at, null) });
        return;
      }
      add(getComputedStyle(at, '::before').content, at, '::before');
      for (const node of Array.from(at.childNodes)) {
        if (node instanceof Element) read(node);
        else if (node.nodeType === Node.TEXT_NODE) add(node.textContent ?? '', at, null);
      }
      add(getComputedStyle(at, '::after').content, at, '::after');
    };
    for (const hidden of Array.from(element.querySelectorAll('[aria-hidden="true"]'))) {
      const inner = hidden.parentElement?.closest('[aria-hidden="true"]') != null;
      if (!inner && hidden.checkVisibility()) read(hidden);
    }
    return parts;
  });
}

/** The words of an element, and those of them that are drawn over more than one line. */
export async function wordsOf(
  target: Locator,
): Promise<{ readonly all: string[]; readonly broken: string[] }> {
  return target.evaluate((element) => {
    const all: string[] = [];
    const broken: string[] = [];
    const texts = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    for (let node = texts.nextNode(); node !== null; node = texts.nextNode()) {
      for (const match of (node.textContent ?? '').matchAll(/\S+/g)) {
        const [word] = match;
        const range = document.createRange();
        range.setStart(node, match.index);
        range.setEnd(node, match.index + word.length);
        const tops = Array.from(range.getClientRects())
          .filter(({ width }) => width > 0)
          .map(({ top }) => top);
        all.push(word);
        if (Math.max(...tops) - Math.min(...tops) > 1) broken.push(word);
      }
    }
    return { all, broken };
  });
}

/** The edge of a button, and where its words stand in it, in CSS pixels. */
export interface ButtonShape {
  /** The width of each side of its edge: top, right, bottom, left. */
  readonly edge: readonly number[];
  readonly width: number;
  readonly height: number;
  /** Where its words begin, from the outer corner at the top left. */
  readonly wordsLeft: number;
  readonly wordsTop: number;
}

export async function shapeOf(button: Locator): Promise<ButtonShape> {
  return button.evaluate((element) => {
    const style = getComputedStyle(element);
    const box = element.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(element);
    const words = range.getBoundingClientRect();
    return {
      edge: [
        style.borderTopWidth,
        style.borderRightWidth,
        style.borderBottomWidth,
        style.borderLeftWidth,
      ].map(Number.parseFloat),
      width: box.width,
      height: box.height,
      wordsLeft: words.left - box.left,
      wordsTop: words.top - box.top,
    };
  });
}

/** A button where it stands in the element that holds it, and its letters, in CSS pixels. */
export interface PlacedButton {
  readonly name: string;
  /** From the top left corner of the holder to that of the button. */
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly letterSize: number;
  readonly letterWeight: number;
}

/** Every button that is drawn in `holder`, on or off, in reading order, all measured at once. */
export async function placedButtons(holder: Locator): Promise<PlacedButton[]> {
  return holder.evaluate((element) => {
    const from = element.getBoundingClientRect();
    return Array.from(element.querySelectorAll('button'))
      .filter((button) => button.checkVisibility({ visibilityProperty: true }))
      .map((button) => {
        const { x, y, width, height } = button.getBoundingClientRect();
        const { fontSize, fontWeight } = getComputedStyle(button);
        return {
          name: button.textContent.replace(/\s+/g, ' ').trim(),
          x: x - from.x,
          y: y - from.y,
          width,
          height,
          letterSize: Number.parseFloat(fontSize),
          letterWeight: Number.parseFloat(fontWeight),
        };
      });
  });
}

/** What of a button is compared, and the difference that is only the browser's rounding. */
const PLACED_PARTS = [
  ['x', 0.5],
  ['y', 0.5],
  ['width', 0.5],
  ['height', 0.5],
  ['letterSize', 0],
  ['letterWeight', 0],
] as const;

/** Each button that is not where it was, or not as large, with both measures. */
export function movedButtons(
  before: readonly PlacedButton[],
  after: readonly PlacedButton[],
): string[] {
  expect(before.length, 'buttons measured').toBeGreaterThan(0);
  expect(
    after.map(({ name }) => name),
    'the same buttons are measured',
  ).toEqual(before.map(({ name }) => name));
  const rounded = (value: number) => String(Math.round(value * 100) / 100);
  return before.flatMap((one, index) => {
    const two = after[index];
    if (two === undefined) return [];
    const changes = PLACED_PARTS.filter(
      ([part, rounding]) => Math.abs(one[part] - two[part]) > rounding,
    ).map(([part]) => `${part} ${rounded(one[part])}, then ${rounded(two[part])}`);
    return changes.length === 0 ? [] : [`${one.name}: ${changes.join('; ')}`];
  });
}

/** How much room the numbers and the arrow of a card take, in CSS pixels. */
export interface DrawnRow {
  /** How high they are drawn, all together. */
  readonly height: number;
  /** How high one line of their own text is. */
  readonly line: number;
  /** How far they reach past the right side of the card; less than nothing when inside it. */
  readonly past: number;
}

/**
 * The room of what a card draws for the eye alone. Numbers and an arrow in one row are as high as
 * one line of their text; a number broken into its digits, or a second row, makes them higher.
 */
export async function drawnRow(card: Locator): Promise<DrawnRow> {
  return card.evaluate((element) => {
    const [row, ...others] = Array.from(element.querySelectorAll('[aria-hidden="true"]')).filter(
      (each) =>
        each.checkVisibility() && each.parentElement?.closest('[aria-hidden="true"]') == null,
    );
    if (row === undefined || others.length > 0) {
      throw new Error('The card draws its change in no single element.');
    }
    const box = row.getBoundingClientRect();
    const line = Number.parseFloat(getComputedStyle(row).lineHeight);
    if (Number.isNaN(line)) throw new Error('The browser does not say how high a line is.');
    return {
      height: box.height,
      line,
      past: Math.max(box.right, box.left + row.scrollWidth) - element.getBoundingClientRect().right,
    };
  });
}

/**
 * The one solid button of the page is `expected`, or there is none. Every button is looked at, those
 * that are off too, so a second solid button or one that is off fails.
 */
export async function expectSolid(
  reg: RegisterPage,
  expected: Locator | null,
  state: string,
): Promise<void> {
  const found = async (): Promise<string[]> => {
    const solid = await ask(reg.page, (look) => look.solidButtons());
    if (expected === null) return solid;
    const wanted = await expected.evaluateAll((all) =>
      all.map((element) => window.__look?.describe(element) ?? ''),
    );
    return solid.map((button) => (wanted.includes(button) ? 'the expected button' : button));
  };
  await expect
    .poll(found, { message: `the solid buttons with ${state}` })
    .toEqual(expected === null ? [] : ['the expected button']);
  if (expected !== null) await expect(expected, `the solid button with ${state}`).toBeEnabled();
}

/** Nothing on the page moves or fades any more, and every letter has its font. */
export async function expectStill(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  await expect
    .poll(() => page.evaluate(() => document.getAnimations().length), {
      message: 'the page has come to rest',
    })
    .toBe(0);
}

/** Two frames of the page have been drawn: whatever a change of the page starts has started. */
export async function framesDrawn(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            resolve();
          });
        });
      }),
  );
}

/** Gives the window another size, and waits until the page is laid out for it. */
export async function resize(reg: RegisterPage, size: Size): Promise<void> {
  await reg.page.setViewportSize({ ...size });
  await expect.poll(() => reg.page.evaluate(() => window.innerWidth)).toBe(size.width);
  await framesDrawn(reg.page);
}

/** Adds a style sheet of the reader's own that makes all text twice its size. */
export async function doubleText(page: Page): Promise<void> {
  const size = () =>
    page.evaluate(() => Number.parseFloat(getComputedStyle(document.body).fontSize));
  const before = await size();
  await page.evaluate(() => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync('html { font-size: 200% !important; }');
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  });
  expect(await size(), 'the text is at twice its size').toBeCloseTo(2 * before);
}

/** A caller enters the code the page shows and is accepted: the call is linked to the lane. */
export async function linkCall(reg: RegisterPage, server: ServerSide): Promise<CallHandle> {
  const pairing = reg.section('Pairing');
  const caller = server.pendingCaller(await reg.issueCode());
  await pairing.getByRole('button', { name: 'Accept caller', exact: true }).click();
  await expect(pairing).toContainText(PAIRING_TEXT.linked);
  return caller;
}

/**
 * Lets the test lose the page's connection. Call it before the page loads; what it returns closes
 * the page's socket, as a lost connection does, and leaves every later one without a server.
 */
export async function connectionToLose(reg: RegisterPage): Promise<() => Promise<void>> {
  const sockets: WebSocketRoute[] = [];
  let lost = false;
  await reg.page.routeWebSocket(
    (url) => url.pathname === REGISTER_EVENTS_PATH,
    (socket) => {
      sockets.push(socket);
      if (!lost) socket.connectToServer();
    },
  );
  return async () => {
    lost = true;
    const socket = sockets.at(-1);
    if (socket === undefined) throw new Error('The page has made no register socket.');
    await socket.close({ code: 1001 });
  };
}

/** A connection the test can lose, and give back to the page message by message. */
export interface HeldConnection {
  /** Closes the page's socket. The page connects again, and what the register then sends is held. */
  readonly lose: () => Promise<void>;
  /** From now on, what the register sends is held. The connection stays. */
  readonly hold: () => void;
  /** Lets through the first message that is held, and says whether there was one. */
  readonly passNext: () => boolean;
  /** Waits until a message of this type is held, and lets through every message before it. */
  readonly passBefore: (type: ServerEvent['type']) => Promise<void>;
  /** Lets through what is held and everything after it. */
  readonly passAll: () => void;
}

/** Puts the page's connection in the test's hands. Call it before the page loads. */
export async function connectionToHold(reg: RegisterPage): Promise<HeldConnection> {
  const sockets: WebSocketRoute[] = [];
  let holding = false;
  let held: { readonly type: ServerEvent['type']; readonly pass: () => void }[] = [];
  await reg.page.routeWebSocket(
    (url) => url.pathname === REGISTER_EVENTS_PATH,
    (socket) => {
      sockets.push(socket);
      socket.connectToServer().onMessage((message) => {
        const pass = () => {
          socket.send(message);
        };
        if (!holding) pass();
        else held.push({ type: ServerEventSchema.parse(JSON.parse(String(message))).type, pass });
      });
    },
  );
  return {
    lose: async () => {
      const socket = sockets.at(-1);
      if (socket === undefined) throw new Error('The page has made no register socket.');
      holding = true;
      await socket.close({ code: 1001 });
    },
    hold: () => {
      holding = true;
    },
    passNext: () => {
      const [next, ...rest] = held;
      held = rest;
      next?.pass();
      return next !== undefined;
    },
    passBefore: async (type) => {
      const first = () => held.findIndex((message) => message.type === type);
      await expect.poll(first, { message: `a ${type} is held` }).toBeGreaterThanOrEqual(0);
      const passed = held.slice(0, first());
      held = held.slice(passed.length);
      for (const { pass } of passed) pass();
    },
    passAll: () => {
      holding = false;
      for (const { pass } of held) pass();
      held = [];
    },
  };
}

/** A part of the page as the browser hands it to a screen reader. */
export interface ExposedNode {
  readonly role: string;
  readonly name: string;
  readonly children: readonly ExposedNode[];
}

/**
 * The accessibility tree that Chromium itself builds from the drawn page, without the nodes it
 * keeps from screen readers. `getByRole` and `ariaSnapshot` work roles out from the document, so
 * they do not see a role that the browser drops because of how an element is drawn.
 */
export async function exposedTree(page: Page): Promise<ExposedNode> {
  const session = await page.context().newCDPSession(page);
  try {
    await session.send('Accessibility.enable');
    const { nodes } = await session.send('Accessibility.getFullAXTree');
    const byId = new Map(nodes.map((node) => [node.nodeId, node]));
    const exposed = (id: string): ExposedNode[] => {
      const node = byId.get(id);
      if (node === undefined) return [];
      const children = (node.childIds ?? []).flatMap(exposed);
      if (node.ignored) return children;
      return [{ role: String(node.role?.value), name: String(node.name?.value ?? ''), children }];
    };
    const [root] = nodes;
    const [tree] = root === undefined ? [] : exposed(root.nodeId);
    if (tree === undefined) throw new Error('The browser gave no accessibility tree.');
    return tree;
  } finally {
    await session.detach();
  }
}

/** Every node of one role below `node`, in reading order. */
export function exposedAs(node: ExposedNode, role: string): ExposedNode[] {
  return node.children.flatMap((child) => [
    ...(child.role === role ? [child] : []),
    ...exposedAs(child, role),
  ]);
}

/** The words a screen reader finds below `node`. */
export const exposedText = (node: ExposedNode): string =>
  exposedAs(node, 'StaticText')
    .map(({ name }) => name)
    .join('');

/** How a list and its items are drawn, in CSS pixels. */
export interface ListShape {
  /** The computed list style, with the quotes of a marker that is a text. */
  readonly marker: string;
  readonly roleAttribute: string | null;
  /** How far the first item starts to the right of the list's edge. */
  readonly itemIndent: number;
  /** How far what an item holds starts from where the item's room starts: of all, the furthest. */
  readonly contentIndent: number;
  /** How much higher the room of an item is than what it holds: of all, the most. */
  readonly spareHeight: number;
}

export async function shapeOfList(list: Locator): Promise<ListShape> {
  return list.evaluate((element) => {
    const pixels = (value: string): number => Number.parseFloat(value) || 0;
    const items = Array.from(element.children);
    const rooms = items.map((item) => {
      const style = getComputedStyle(item);
      const box = item.getBoundingClientRect();
      const left = box.left + pixels(style.borderLeftWidth) + pixels(style.paddingLeft);
      const height =
        box.height -
        pixels(style.borderTopWidth) -
        pixels(style.paddingTop) -
        pixels(style.paddingBottom) -
        pixels(style.borderBottomWidth);
      const range = document.createRange();
      range.selectNodeContents(item);
      const contentIndent = range.getBoundingClientRect().left - left;
      const parts = Array.from(item.children).filter((part) => {
        const { position } = getComputedStyle(part);
        return part.checkVisibility() && position !== 'absolute';
      });
      // An item of words alone is as high as its line.
      if (parts.length === 0) return { contentIndent, spare: height - pixels(style.lineHeight) };
      const tops = parts.map(
        (part) => part.getBoundingClientRect().top - pixels(getComputedStyle(part).marginTop),
      );
      const bottoms = parts.map(
        (part) => part.getBoundingClientRect().bottom + pixels(getComputedStyle(part).marginBottom),
      );
      return { contentIndent, spare: height - (Math.max(...bottoms) - Math.min(...tops)) };
    });
    const [first] = items;
    if (first === undefined) throw new Error('The list has no item.');
    return {
      marker: getComputedStyle(element).listStyleType,
      roleAttribute: element.getAttribute('role'),
      itemIndent: first.getBoundingClientRect().left - element.getBoundingClientRect().left,
      contentIndent: Math.max(...rooms.map((room) => room.contentIndent)),
      spareHeight: Math.max(...rooms.map(({ spare }) => spare)),
    };
  });
}

/** How each part of the bill is drawn: as a table with columns, or as a block for each line. */
export async function drawnBill(reg: RegisterPage): Promise<Readonly<Record<string, string>>> {
  return reg
    .section('Basket')
    .getByRole('table')
    .evaluate((table) => {
      const display = (selector: string): string => {
        const part = table.querySelector(selector);
        return part === null ? 'missing' : getComputedStyle(part).display;
      };
      return {
        table: getComputedStyle(table).display,
        headings: display('thead'),
        row: display('tbody tr'),
        name: display('tbody th'),
        cell: display('tbody td'),
      };
    });
}
