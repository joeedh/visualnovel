/**
 * Stands in for path.ux's `SplitTool`, which needs a DOM: a move picks the pane, and a press or a
 * release ends the gesture.
 */
class FakeSplitTool {
  sarea: string | undefined;
  ended = false;
  split: string | undefined;

  on_pointermove(e: PointerEvent): void {
    this.sarea = `pane at ${e.x}`;
  }

  on_pointerdown(_e: PointerEvent): void {
    this.end();
  }

  on_pointerup(_e: PointerEvent): void {
    this.end();
  }

  private end(): void {
    this.ended = true;
    this.split = this.sarea;
  }
}

jest.mock('pathux-screen-tools', () => ({ SplitTool: FakeSplitTool }), { virtual: true });

// This repository's esbuild transform does not hoist mocks ahead of static imports.
const { PaneSplitTool } = require('../splitpane.js') as typeof import('../splitpane.js');

const at = (x: number): PointerEvent => ({ x, y: 0, button: 0 }) as PointerEvent;
const tool = (): FakeSplitTool => new (PaneSplitTool as unknown as new () => FakeSplitTool)();

describe('PaneSplitTool', () => {
  it('outlasts the release of the press that picked the menu row', () => {
    const split = tool();
    split.on_pointerup(at(10));
    expect(split.ended).toBe(false);
  });

  it('splits the pane under the next press', () => {
    const split = tool();
    split.on_pointerup(at(10));
    split.on_pointermove(at(200));
    split.on_pointerdown(at(200));
    expect(split.split).toBe('pane at 200');
  });

  it('splits the pane under a touch, which sends no move first', () => {
    const split = tool();
    split.on_pointerdown(at(300));
    expect(split.split).toBe('pane at 300');
  });
});
