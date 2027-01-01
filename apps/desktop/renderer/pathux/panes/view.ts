/**
 * `view.*`, applied to the mesh. The command ran in main and said what it meant (show this editor,
 * focus it, close this pane, start over) and this is the half that moves panes.
 *
 * It returns the sentence the shell should say in place of the command's own when the mesh
 * disagrees. The case that matters is a focus with nothing to focus, which main cannot know about.
 * Returning the sentence rather than saying it here keeps this file out of the bridge's import
 * cycle.
 */
import { AreaFlags, type CSSFont, type IconButton, type ScreenArea, type UIBase } from 'pathux';
import { editorTitle, type OpenWhere } from '../../../src/shared/editors.js';
import type { EditorId, UiEffect } from '../../../src/shared/ipc.js';
import type { ShellApp } from '../app/context.js';
import { editorClass, type VnEditor } from '../app/editor.js';
import { flashRect } from './flash.js';
import { closeIcon } from '../app/icons.js';
import { markApplied } from './layouts.js';
import { layoutChanged } from '../app/persist.js';
import {
  NO_PANE,
  paneElsewhere,
  paneShowing,
  paneToClose,
  paneToShowIn,
  paneToUse,
  type Pane,
} from './panes.js';
import { SUBJECT_OF } from './route.js';
import type { VnScreen } from '../app/screen.js';

type ViewEffect = Extract<UiEffect, { type: 'view' }>;

export function applyView(app: ShellApp, effect: ViewEffect): string | null {
  const screen = app.screen;
  if (!screen) return null;
  const correction = route(app, screen, effect);
  // A pane that swaps editors leaves the mesh the same shape, so `onLayoutChange` never fires and
  // the window would come back showing whatever it showed before the swap. A correction means the
  // mesh did not move, and there is then nothing new to save.
  if (correction === null) layoutChanged();
  return correction;
}

function route(app: ShellApp, screen: VnScreen, effect: ViewEffect): string | null {
  switch (effect.action) {
    case 'open':
      return flashed(
        screen,
        effect,
        withSubject(app, effect.editor, effect.subject, open(screen, effect.editor, effect.where)),
      );
    case 'focus':
      return flashed(
        screen,
        effect,
        withSubject(app, effect.editor, effect.subject, focus(screen, effect.editor)),
      );
    case 'close':
      return close(screen);
    case 'reset':
      app.rebuild();
      return null;
    case 'apply':
      if (!app.applyLayout(effect.layout)) {
        return `The ${effect.layout.title} layout could not be built in this window.`;
      }
      markApplied(effect.slug, effect.fingerprint);
      return null;
  }
}

/**
 * Publish the subject unless the mesh could not show the editor. A document set on a pane that
 * never opened would move every other document editor instead, which would be worse than doing
 * nothing. The correction passes straight through.
 */
function withSubject(
  app: ShellApp,
  editor: EditorId,
  subject: string | undefined,
  correction: string | null,
): string | null {
  const field = SUBJECT_OF[editor];
  if (subject && field && !correction) app.ui[field] = subject;
  return correction;
}

/**
 * Outline the pane the effect landed in, when the effect asked to be noticed. This runs after the
 * mesh has settled, so the rectangle measured is the one the author will see. Nothing is outlined
 * when the mesh disagreed with the effect, because no pane is then the subject of the correction.
 */
function flashed(screen: VnScreen, effect: ViewEffect, correction: string | null): string | null {
  // Only the two effects that name an editor can outline the pane it landed in. The rest moved
  // the whole window, and there is no one rectangle for that.
  if (effect.action !== 'open' && effect.action !== 'focus') return correction;
  if (correction || !effect.flash) return correction;
  const index = paneShowing(panesOf(screen), effect.editor);
  if (index === NO_PANE) return correction;
  const sarea = (screen.sareas as ScreenArea[])[index] as unknown as HTMLElement;
  flashRect(sarea.getBoundingClientRect());
  return correction;
}

/**
 * How big a popup opens, in pixels, before the screen clamps it.
 *
 * Big enough to read a list of tasks in and small enough to leave the mesh behind it visible. A
 * popup that covers the window behaves like a modal dialog.
 */
const POPUP_SIZE: [number, number] = [520, 420];

/** The editors that open larger than {@link POPUP_SIZE}, because a conversation needs the room. */
const POPUP_SIZES: Partial<Record<EditorId, [number, number]>> = {
  report: [760, 720],
};

function popupSize(editor: EditorId): [number, number] {
  return POPUP_SIZES[editor] ?? POPUP_SIZE;
}

/**
 * How wide the popup's close button is drawn, in pixels.
 *
 * Chosen against path.ux's titlebar height: the button's own padding and border go outside this
 * number, and a button taller than the bar is clipped by it.
 */
const CLOSE_SIZE = 18;

/**
 * Redraw the close button path.ux puts on a popup's titlebar, which is otherwise a six-pixel mark
 * in the corner of a twenty-four-pixel tile and easy to miss.
 *
 * The button is given a cross that fills its box, and a box that fits inside the bar. `setCSS`
 * re-derives both from the theme every time the button is pressed, so they are reapplied after it
 * rather than assigned once. A popup opened without a titlebar has no button and is left alone.
 */
function growCloseButton(sarea: ScreenArea): void {
  const shadow = (sarea as unknown as { shadow: ShadowRoot }).shadow;
  const bar = [...shadow.children].reverse().find((el) => el.tagName === 'ROWFRAME-X') as
    (UIBase & { shadow: ShadowRoot }) | undefined;
  const button = bar?.shadow.querySelector('iconbutton-x') as
    (IconButton & { dom: HTMLElement }) | null;
  if (!bar || !button) return;

  // Drawn in the colour the title beside it is drawn in, since the sheet's own glyphs are baked
  // in fixed colours and this one is not
  button.customIcon = closeIcon(bar.getDefault<CSSFont>('DefaultText').color);
  const themed = button.setCSS.bind(button);
  button.setCSS = (): void => {
    themed();
    button.style.width = button.style.height = `${CLOSE_SIZE}px`;
    button.dom.style.width = button.dom.style.height = `${CLOSE_SIZE}px`;
    // A sheet icon is placed by offsetting the whole sheet, and the custom-icon branch of `setCSS`
    // writes the image without clearing that offset, which puts this one outside the box
    button.dom.style.backgroundPosition = 'center';
    button.dom.style.backgroundClip = 'border-box';
  };
  button.setCSS();
}

type Split = { horiz: boolean; intoNew: boolean };

/** Which way `splitArea` divides, and whether the new half is the one that gets the editor. */
const SPLIT: Record<Exclude<OpenWhere, 'here' | 'elsewhere' | 'window' | 'popup'>, Split> = {
  left : { horiz: false, intoNew: false },
  right: { horiz: false, intoNew: true },
  above: { horiz: true, intoNew: false },
  below: { horiz: true, intoNew: true },
};

function open(screen: VnScreen, editor: EditorId, where: OpenWhere): string | null {
  const cls = editorClass(editor);
  if (!cls) return `This build has no ${editorTitle(editor)} editor.`;

  const areas = screen.sareas as ScreenArea[];
  // An editor that is already open is focused instead when the request names a pane rather than a
  // split. An author saying "show me the script" while looking at it means "put me back in it"
  // rather than "show it twice"
  if (where === 'here' || where === 'elsewhere' || where === 'popup') {
    const showing = paneShowing(panesOf(screen), editor);
    if (showing !== NO_PANE) return focus(screen, editor);
  }

  // A popup is a window of its own rather than a place in the mesh, so it neither splits nor
  // covers a pane, and nothing the author arranged moves to make room for it
  if (where === 'popup') {
    const [wide, tall] = popupSize(editor);
    const sarea = screen.popupArea(cls as unknown as Parameters<VnScreen['popupArea']>[0], {
      title : editorTitle(editor),
      width : Math.min(wide, screen.size[0] * 0.9),
      height: Math.min(tall, screen.size[1] * 0.9),
    });
    growCloseButton(sarea as unknown as ScreenArea);
    // After `popupArea`, so the editor's own `init()` has already run and this only has to change
    // what it settled on
    (sarea as unknown as { area?: VnEditor }).area?.openedFloating();
    activate(screen, sarea as unknown as ScreenArea);
    return null;
  }

  const panes = panesOf(screen);
  const from = paneToUse(panes);
  if (from === NO_PANE) return 'There is no pane to show it in.';

  // Which pane the author is in and which pane may be covered are two questions. A split is taken
  // from where the author is, and a replacement steps around a conversation where it can.
  let index = where === 'here' ? paneToShowIn(panes) : from;
  let split: Split | undefined;
  if (where === 'elsewhere') {
    // Shows in a pane other than the one doing the asking, since the documents tree opening an
    // asset into itself would replace the tree. A window with one pane has nowhere else, so it
    // splits.
    index = paneElsewhere(panes, from);
    if (index === NO_PANE) {
      index = from;
      split = SPLIT.right;
    }
  } else if (where !== 'here' && where !== 'window') {
    split = SPLIT[where];
  }
  const target = areas[index] as ScreenArea;

  // `splitArea` keeps the target as the first half and returns a copy of it as the second, so
  // whichever half does not get the new editor still holds what the author was looking at. Which
  // half that is distinguishes `left` from `right`.
  let sarea = target;
  if (split) {
    const made = screen.splitArea(target, 0.5, split.horiz);
    sarea = split.intoNew ? made : target;
  }
  sarea.switch_editor(cls as unknown as Parameters<ScreenArea['switch_editor']>[0]);
  activate(screen, sarea);
  settle(screen);
  return null;
}

function focus(screen: VnScreen, editor: EditorId): string | null {
  const index = paneShowing(panesOf(screen), editor);
  if (index === NO_PANE) return `No pane is showing ${editorTitle(editor)}.`;
  const sarea = (screen.sareas as ScreenArea[])[index] as ScreenArea;
  activate(screen, sarea);
  // A tiled pane is already as visible as it gets. A popup may sit behind another popup, and
  // focusing something the author cannot see does not focus it.
  if (sarea.floating) sarea.bringToFront();
  return null;
}

function close(screen: VnScreen): string | null {
  const index = paneToClose(panesOf(screen));
  if (index === NO_PANE) return 'This is the only pane — closing it would leave nothing.';
  return collapsePane(screen, index);
}

/**
 * Collapse one pane and re-solve. Exported for the interactive picker, which chose an index the
 * author pointed at rather than the one the rules would have picked. The collapse and the settling
 * that has to follow it are the same either way. Returns null, or why path.ux kept the pane: a
 * layout where no neighbor can take the whole space would be left with a hole.
 */
export function collapsePane(screen: VnScreen, index: number): string | null {
  const collapsed = screen.collapseArea((screen.sareas as ScreenArea[])[index] as ScreenArea);
  if (!collapsed) return 'This pane cannot close — no pane beside it can take its space.';
  settle(screen);
  return null;
}

/**
 * The mesh as the pure rules see it. Exported for a surface routing a click of its own, since
 * `routeFor` needs the panes and only this function reads them off the screen.
 */
export function panesOf(screen: VnScreen): Pane[] {
  return (screen.sareas as ScreenArea[]).map((sarea) => ({
    editor  : areaNameOf(sarea),
    chrome  : Boolean(sarea.area && sarea.area.flag & AreaFlags.HIDDEN),
    floating: Boolean(sarea.floating),
    active  : screen.sareas.active === sarea,
    width   : sarea.size[0] ?? 0,
    height  : sarea.size[1] ?? 0,
  }));
}

function areaNameOf(sarea: ScreenArea): string {
  const cls = sarea.area?.constructor as { define?: () => { areaname?: string } } | undefined;
  return cls?.define?.().areaname ?? '';
}

/**
 * Make a pane the active one. The pointer decides this the rest of the time, so a command that
 * moved the author has to set it explicitly. Otherwise the next command lands in the pane the
 * mouse happens to rest over.
 */
function activate(screen: VnScreen, sarea: ScreenArea): void {
  screen.sareas.active = sarea;
  if (sarea.area) {
    sarea.area.push_ctx_active();
    sarea.area.pop_ctx_active();
  }
}

/** Re-solve the mesh after it changed shape, and repaint what moved. */
function settle(screen: VnScreen): void {
  screen.solveAreaConstraints();
  screen.completeSetCSS();
  screen.completeUpdate();
}
