import { SplitTool } from 'pathux-screen-tools';

/**
 * Splits the pane under the next press. A menu row acts when it is pressed, so the release of that
 * same press reaches the tool and would end it before the author has pointed at a pane.
 */
export class PaneSplitTool extends SplitTool {
  override on_pointerup(_e: PointerEvent): void {}

  override on_pointerdown(e: PointerEvent): void {
    // A touch sends no move before its press, so the pane has to be read from the press
    this.on_pointermove(e);
    super.on_pointerdown(e);
  }
}
