/**
 * The built-in node types. Each class declares sockets, props and the metadata the
 * registry carries beside them; the work each one does is registered separately, in
 * `runtimes.ts`, so a host that only reads or edits a graph never loads it.
 */
import { Node } from 'pathux-graph';
import type { NodeDef, Sockets } from 'pathux-graph';
import { BoolProperty, EnumProperty, StringProperty } from 'pathux-toolprop';
import { textModelChoices } from '@vn/types';

import { imageModelChoices, modelCatalog } from '../modelcatalog.js';
import { mtok } from '../prices.js';
import { registerGenNode, type GenEstimateContext, type NodeMigration } from '../registry.js';
import type { GenProps } from '../registry.js';
import { ImageSocket, RefsSocket, TextSocket } from './sockets.js';

/**
 * What one text call is estimated at. A node's estimate runs before anything has a value,
 * so the length of the prompt an author will actually send is not knowable here.
 */
const NOMINAL_IN_TOKENS = 1_000;
const NOMINAL_OUT_TOKENS = 500;

/**
 * A string prop, named and described for the row path.ux draws it as. `undo: false` keeps the
 * write off path.ux's own toolstack, because a graph is edited through `gengraph.*` commands
 * and the application's undo stack is the one that holds them.
 */
function str(value: string, uiname: string, description: string): StringProperty {
  return new StringProperty(value, { uiname, description, undo: false });
}

/** A boolean prop, on the same terms as `str`. */
function bool(value: boolean, uiname: string, description: string): BoolProperty {
  return new BoolProperty(value, { uiname, description, undo: false });
}

/** The prompt the host derived for the bound slot, passed through unchanged. */
export class GenDerivedPrompt extends Node<{ prompt: TextSocket }, { prompt: TextSocket }> {
  static override graphDef(): NodeDef {
    return {
      typeName   : 'GenDerivedPrompt',
      uiName     : 'Derived prompt',
      description: 'Carries the prompt the host derived for the slot this graph is bound to.',
      inputs: {
        prompt: new TextSocket('in', {
          uiName     : 'Prompt',
          description: 'The prompt the host seeds this graph with.',
        }),
      },
      outputs: {
        prompt: new TextSocket('out', { description: 'The prompt the host seeded, unchanged.' }),
      },
      typeVersion: 1,
    };
  }
}

/** The task's own reference pictures, seeded by the host as a JSON list of assets. */
export class GenTaskRefs extends Node<{ assets: TextSocket }, { refs: RefsSocket }> {
  static override graphDef(): NodeDef {
    return {
      typeName   : 'GenTaskRefs',
      uiName     : 'Task refs',
      description: "Carries the reference pictures the host resolved for this graph's task.",
      inputs: {
        assets: new TextSocket('in', {
          uiName     : 'Assets',
          description: 'The reference pictures the host seeds, as a JSON list of assets.',
        }),
      },
      outputs: {
        refs: new RefsSocket('out', {
          description: "The task's reference pictures, in the order the host resolved them.",
        }),
      },
      typeVersion: 1,
    };
  }
}

/**
 * The staging sheet's prompt, seeded by the host for the group the bound slot's shot belongs to.
 * Empty on a graph whose slot is in no group, so a sheet drawn from it draws nothing useful.
 */
export class GenSheetPrompt extends Node<{ prompt: TextSocket }, { prompt: TextSocket }> {
  static override graphDef(): NodeDef {
    return {
      typeName   : 'GenSheetPrompt',
      uiName     : 'Sheet prompt',
      description: "Carries the staging sheet's prompt the host derived for this slot's group.",
      inputs: {
        prompt: new TextSocket('in', {
          uiName     : 'Prompt',
          description: 'The sheet prompt the host seeds this graph with.',
        }),
      },
      outputs: {
        prompt: new TextSocket('out', { description: 'The sheet prompt, unchanged.' }),
      },
      typeVersion: 1,
    };
  }
}

/** The staging sheet's reference pictures, seeded by the host as a JSON list of assets. */
export class GenSheetRefs extends Node<{ assets: TextSocket }, { refs: RefsSocket }> {
  static override graphDef(): NodeDef {
    return {
      typeName   : 'GenSheetRefs',
      uiName     : 'Sheet refs',
      description:
        "Carries the reference pictures the host resolved for this slot's staging sheet.",
      inputs: {
        assets: new TextSocket('in', {
          uiName     : 'Assets',
          description: 'The sheet references the host seeds, as a JSON list of assets.',
        }),
      },
      outputs: {
        refs: new RefsSocket('out', {
          description: "The sheet's reference pictures: the plate, then each cast portrait.",
        }),
      },
      typeVersion: 1,
    };
  }
}

/** Keeps one rectangle of the picture feeding it, named in fractions of its width and height. */
export class GenCrop extends Node<{ image: ImageSocket }, { image: ImageSocket }> {
  static override graphDef(): NodeDef {
    return {
      typeName   : 'GenCrop',
      uiName     : 'Crop',
      description: 'Keeps one rectangle of the picture feeding it, such as one cell of a sheet.',
      inputs: {
        image: new ImageSocket('in', { description: 'The picture to cut the rectangle from.' }),
      },
      outputs: {
        image: new ImageSocket('out', { description: 'The rectangle, as a picture of its own.' }),
      },
      props: {
        rect: str(
          '0,0,1,1',
          'Rectangle',
          'The part to keep, as x,y,w,h fractions of the picture’s width and height.',
        ),
      },
      typeVersion: 1,
    };
  }
}

/** Reads whatever asset another slot currently holds. */
export class GenSlotRef extends Node<Sockets, { image: ImageSocket }> {
  static override graphDef(): NodeDef {
    return {
      typeName   : 'GenSlotRef',
      uiName     : 'Slot ref',
      description: 'Reads the asset another slot holds right now, such as a plate or a sheet.',
      outputs: {
        image: new ImageSocket('out', {
          description: 'Whatever asset the named slot holds when this graph runs.',
        }),
      },
      props: {
        slot: str('', 'Slot', 'Which slot to read the current asset of, such as plate:garden.'),
      },
      typeVersion: 1,
    };
  }
}

/**
 * Authored text, with `{varA}`, `{varB}` and `{varC}` replaced by whatever feeds those inputs. A
 * template naming no placeholder is a plain text node.
 */
export class GenTemplate extends Node<
  { varA: TextSocket; varB: TextSocket; varC: TextSocket },
  { text: TextSocket }
> {
  static override graphDef(): NodeDef {
    return {
      typeName   : 'GenTemplate',
      uiName     : 'Text',
      description:
        'Authored text, with {varA}, {varB} and {varC} replaced by what feeds those inputs.',
      inputs: {
        varA: new TextSocket('in', {
          uiName     : 'varA',
          description: 'Text that replaces {varA} in the template.',
        }),
        varB: new TextSocket('in', {
          uiName     : 'varB',
          description: 'Text that replaces {varB} in the template.',
        }),
        varC: new TextSocket('in', {
          uiName     : 'varC',
          description: 'Text that replaces {varC} in the template.',
        }),
      },
      outputs: {
        text: new TextSocket('out', {
          description: 'The template, with its placeholders filled in.',
        }),
      },
      props: {
        template: str(
          '',
          'Template',
          'The text this node passes on, with {varA}, {varB} and {varC} filled in.',
        ),
      },
      typeVersion: 2,
    };
  }
}

/**
 * The template inputs were `a`, `b` and `c` until v2, which read as anonymous beside a `slot` or a
 * `prompt`. The authored template says the same names, so it is rewritten alongside them.
 */
const TEMPLATE_VARS: NodeMigration = {
  to          : 2,
  inputs      : { a: 'varA', b: 'varB', c: 'varC' },
  placeholders: ['template'],
};

/** The model an image node's estimate is priced against: its own, or the project's when its own is empty. */
function imageModelOf(props: GenProps, ctx: GenEstimateContext): string {
  return String(props.model ?? '').trim() || (ctx.imageModel ?? '');
}

/**
 * The image picker's rows as path.ux draws them: the inherit row first, then the catalog, then the
 * node's own value where the catalog lacks it. Keyed by id, with the row's text and tooltip
 * beside it, so a `<vendor>/<model>` id is shown as written rather than title-cased.
 */
function imageModelEnum(current: string): EnumProperty {
  const rows = imageModelChoices(modelCatalog(), current, { inherit: true });
  return new EnumProperty(undefined, {
    enum        : Object.fromEntries(rows.map((row) => [row.id, row.id])),
    uiNames     : Object.fromEntries(rows.map((row) => [row.id, row.label])),
    descriptions: Object.fromEntries(rows.map((row) => [row.id, row.tooltip])),
  });
}

/** The text picker's rows as path.ux draws them: the curated ids, the cached listing, and the node's own value. */
function textModelEnum(current: string): EnumProperty {
  const rows = textModelChoices(modelCatalog()?.text, current);
  return new EnumProperty(undefined, {
    enum        : Object.fromEntries(rows.map((row) => [row.id, row.id])),
    uiNames     : Object.fromEntries(rows.map((row) => [row.id, row.label])),
    descriptions: Object.fromEntries(rows.map((row) => [row.id, row.tooltip])),
  });
}

/**
 * Builds a `customPropUX` entry for a model prop, drawing it as a dropdown over the rows `rows`
 * answers rather than a free-text field. `rows` is called with the prop's value each time the
 * dropdown resolves its rows, so the list follows the catalog snapshot and the value on the node.
 */
function modelDropdownUX(
  rows: (current: string) => EnumProperty | Record<string, string>,
): NonNullable<NodeDef['customPropUX']>[string] {
  return (row, path, label) => {
    const valueOf = (): string => {
      try {
        return String(row.ctx.api.getValue(row.ctx, path) ?? '');
      } catch {
        return '';
      }
    };
    const dropdown = row.listenum(path, { enumDef: () => rows(valueOf()), name: label });
    dropdown.setAttribute('fit-to-width', 'true');
    // A catalog runs to hundreds of rows once a listing is cached, so the menu opens with a
    // search box
    dropdown.autoSearchMode = true;
  };
}

/** Rewrites its input through a text model. */
export class GenRewrite extends Node<{ text: TextSocket }, { text: TextSocket }> {
  static override graphDef(): NodeDef {
    return {
      typeName    : 'GenRewrite',
      uiName      : 'LLM rewrite',
      description : 'Rewrites the text feeding it through a language model.',
      inputs: {
        text: new TextSocket('in', { uiName: 'Text', description: 'The text to rewrite.' }),
      },
      outputs: {
        text: new TextSocket('out', { description: 'The text as the model rewrote it.' }),
      },
      props: {
        model      : str('claude-opus-4-8', 'Model', 'Which language model rewrites the text.'),
        instruction: str('', 'Instruction', 'What to ask the model to do to the text.'),
        system     : str('', 'System', 'The system prompt sent ahead of the instruction.'),
      },
      customPropUX: {
        model: modelDropdownUX(textModelEnum),
      },
      typeVersion : 2,
    };
  }
}

/** Draws a picture from a prompt and reference pictures. */
export class GenImage extends Node<
  { prompt: TextSocket; refs: RefsSocket; refine: TextSocket },
  { image: ImageSocket }
> {
  static override graphDef(): NodeDef {
    return {
      typeName    : 'GenImage',
      uiName      : 'Generate image',
      description : 'Draws a picture from the prompt and references feeding it.',
      inputs: {
        prompt: new TextSocket('in', { uiName: 'Prompt', description: 'What to draw.' }),
        refs: new RefsSocket('in', {
          description: 'Pictures sent alongside the prompt for the model to draw from.',
        }),
        refine: new TextSocket('in', {
          uiName     : 'Refine',
          description: 'A critique to draw against, from an earlier pass.',
        }),
      },
      outputs: {
        image: new ImageSocket('out', { description: 'The picture the model drew.' }),
      },
      props: {
        model: str(
          '',
          'Model',
          'Which image model draws the picture. Empty, or omitted, draws with the project’s image model.',
        ),
        aspect: str(
          '',
          'Aspect',
          'The aspect ratio to ask for, such as 16:9. Empty asks for none.',
        ),
        seed  : str('', 'Seed', 'The seed to draw with. Empty lets the model pick one.'),
      },
      customPropUX: {
        model: modelDropdownUX(imageModelEnum),
      },
      typeVersion : 1,
    };
  }
}

/** Redraws a picture it is given, guided by a prompt and further references. */
export class GenEditImage extends Node<
  { base: ImageSocket; prompt: TextSocket; refs: RefsSocket },
  { image: ImageSocket }
> {
  static override graphDef(): NodeDef {
    return {
      typeName    : 'GenEditImage',
      uiName      : 'Edit image',
      description : 'Redraws the picture feeding it, guided by a prompt and further references.',
      inputs: {
        base: new ImageSocket('in', {
          description: 'The picture to redraw. Nothing is drawn until something feeds this.',
        }),
        prompt: new TextSocket('in', {
          uiName     : 'Prompt',
          description: 'What to change about the picture.',
        }),
        refs: new RefsSocket('in', {
          description: 'Further pictures sent alongside the base for the model to draw from.',
        }),
      },
      outputs: {
        image: new ImageSocket('out', { description: 'The redrawn picture.' }),
      },
      props: {
        model: str(
          '',
          'Model',
          'Which image model redraws the picture. Empty, or omitted, redraws with the project’s image model.',
        ),
        aspect: str(
          '',
          'Aspect',
          'The aspect ratio to ask for, such as 16:9. Empty asks for none.',
        ),
        seed  : str('', 'Seed', 'The seed to draw with. Empty lets the model pick one.'),
      },
      customPropUX: {
        model: modelDropdownUX(imageModelEnum),
      },
      typeVersion : 1,
    };
  }
}

/** Collects pictures into one ordered list, the list input first and then a, b and c. */
export class GenRefList extends Node<
  { list: RefsSocket; a: ImageSocket; b: ImageSocket; c: ImageSocket },
  { refs: RefsSocket }
> {
  static override graphDef(): NodeDef {
    return {
      typeName   : 'GenRefList',
      uiName     : 'Reference list',
      description: 'Collects pictures into one list, the list input first and then a, b and c.',
      inputs: {
        list: new RefsSocket('in', { description: 'Pictures placed ahead of a, b and c.' }),
        a   : new ImageSocket('in', { description: 'The picture placed after the list.' }),
        b   : new ImageSocket('in', { description: 'The picture placed after a.' }),
        c   : new ImageSocket('in', { description: 'The picture placed after b.' }),
      },
      outputs: {
        refs: new RefsSocket('out', {
          description: 'The collected pictures, in the order they are sent.',
        }),
      },
      typeVersion: 1,
    };
  }
}

/** Names a picture already in the asset store, such as an upload or a concept image. */
export class GenImageFile extends Node<Sockets, { image: ImageSocket }> {
  static override graphDef(): NodeDef {
    return {
      typeName   : 'GenImageFile',
      uiName     : 'Image file',
      description: 'Names a picture already in the asset store, by content hash.',
      outputs: {
        image: new ImageSocket('out', { description: 'The stored picture the hash names.' }),
      },
      props: {
        hash: str('', 'Hash', 'The content hash of the picture in the asset store.'),
        ext : str('png', 'Extension', "The stored file's extension, without the dot."),
      },
      typeVersion: 1,
    };
  }
}

/** The critique a refine pass writes, empty until one has run. */
export class GenRefinePrompt extends Node<{ text: TextSocket }, { text: TextSocket }> {
  static override graphDef(): NodeDef {
    return {
      typeName   : 'GenRefinePrompt',
      uiName     : 'Refine prompt',
      description: 'Carries the critique a refine pass wrote, and is empty until one has run.',
      inputs: {
        text: new TextSocket('in', {
          uiName     : 'Text',
          description: 'The critique a refine pass wrote.',
        }),
      },
      outputs: {
        text: new TextSocket('out', { description: 'The critique, unchanged.' }),
      },
      typeVersion: 1,
    };
  }
}

/** Passes on one of two pictures, so a branch can be tried without rewiring the graph. */
export class GenSwitch extends Node<{ a: ImageSocket; b: ImageSocket }, { image: ImageSocket }> {
  static override graphDef(): NodeDef {
    return {
      typeName   : 'GenSwitch',
      uiName     : 'Switch',
      description: 'Passes on picture a or picture b, so a branch is tried without rewiring.',
      inputs: {
        a: new ImageSocket('in', { description: 'The picture passed on while Use b is off.' }),
        b: new ImageSocket('in', { description: 'The picture passed on while Use b is on.' }),
      },
      outputs: {
        image: new ImageSocket('out', { description: 'Whichever of a and b Use b selects.' }),
      },
      props      : { useB: bool(false, 'Use b', 'Pass on picture b rather than picture a.') },
      typeVersion: 1,
    };
  }
}

/**
 * The terminal a run is read from. Its `slot` names what the picture fills, and `active`
 * marks which of several outputs on one slot the run evaluates.
 */
export class GenOutput extends Node<{ image: ImageSocket }, Sockets> {
  static override graphDef(): NodeDef {
    return {
      typeName   : 'GenOutput',
      uiName     : 'Output image',
      description: 'Fills the named slot with the picture feeding it.',
      inputs: {
        image: new ImageSocket('in', {
          description: 'The picture that fills the named slot.',
        }),
      },
      props: {
        slot  : str('', 'Slot', 'Which slot this graph fills, such as portrait:aiko.'),
        active: bool(
          true,
          'Active',
          'Evaluate this output for its slot, standing down the others claiming it.',
        ),
      },
      typeVersion: 1,
    };
  }
}

/**
 * Registers all fifteen types and their specs. Safe to call twice, because each
 * registration overwrites the one before it.
 */
export function registerGenNodes(): void {
  registerGenNode({ cls: GenDerivedPrompt, seededInput: 'prompt', refineFallback: true });
  registerGenNode({ cls: GenTaskRefs, seededInput: 'assets' });
  registerGenNode({ cls: GenSheetPrompt, seededInput: 'prompt' });
  registerGenNode({ cls: GenSheetRefs, seededInput: 'assets' });
  registerGenNode({ cls: GenCrop });
  registerGenNode({ cls: GenSlotRef, live: true });
  registerGenNode({ cls: GenTemplate, migrations: [TEMPLATE_VARS] });
  registerGenNode({
    cls     : GenRewrite,
    spends  : true,
    estimate: (props) => [
      {
        service: 'text',
        model  : String(props.model),
        unit   : 'mtok-in',
        count  : mtok(NOMINAL_IN_TOKENS),
      },
      {
        service: 'text',
        model  : String(props.model),
        unit   : 'mtok-out',
        count  : mtok(NOMINAL_OUT_TOKENS),
      },
    ],
  });
  registerGenNode({
    cls           : GenImage,
    spends        : true,
    refineInput   : 'refine',
    imageModelProp: 'model',
    estimate: (props, ctx) => [
      { service: 'image', model: imageModelOf(props, ctx), unit: 'image', count: 1 },
    ],
  });
  registerGenNode({
    cls           : GenEditImage,
    spends        : true,
    imageModelProp: 'model',
    estimate: (props, ctx) => [
      { service: 'image', model: imageModelOf(props, ctx), unit: 'image', count: 1 },
    ],
  });
  registerGenNode({ cls: GenRefList });
  registerGenNode({ cls: GenImageFile });
  registerGenNode({ cls: GenRefinePrompt, seededInput: 'text' });
  registerGenNode({ cls: GenSwitch });
  registerGenNode({ cls: GenOutput, slotProp: 'slot' });
}
