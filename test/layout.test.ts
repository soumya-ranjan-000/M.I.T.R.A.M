import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The two-column layout, and the promise that it never reaches the sidebar.
 *
 * The extension view is about 400px wide and must keep the single stacked column it has always
 * had. Everything that makes the desktop window wide-friendly — the side rail, the capped text
 * column — lives behind one container query, and a rule that leaked out of it would change the
 * sidebar for every user of the extension while looking perfectly fine in a desktop window.
 *
 * Checked over the source text, because these are questions about which rule sits inside which
 * block, which needs no browser to answer. The measurements that justified the layout were taken
 * in a real browser instead; see designs/desktop/README.md.
 */
const UI = join(__dirname, '..', 'packages', 'ui', 'src');

/**
 * Comments are stripped before anything is matched.
 *
 * Without this the prose explaining a rule counts as the rule: the comment below the wide query
 * mentions `@media` to say why it is *not* used, and a search for "@media ... 1000px" ran from
 * that word straight into the `@container (min-width: 1000px)` line underneath, failing on the
 * explanation rather than on any code.
 */
const styles = readFileSync(join(UI, 'styles.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const app = readFileSync(join(UI, 'App.tsx'), 'utf8');
const composer = readFileSync(join(UI, 'components', 'Composer.tsx'), 'utf8');
const statusBar = readFileSync(join(UI, 'components', 'StatusBar.tsx'), 'utf8');

/** The body of the wide-layout query, which is where every new rule belongs. */
function wideBlock(): string {
  const start = styles.indexOf('@container (min-width: 1000px)');
  expect(start, 'the wide layout query should exist').toBeGreaterThan(-1);

  // Walk the braces, so a nested rule cannot end the block early.
  let depth = 0;
  for (let i = styles.indexOf('{', start); i < styles.length; i++) {
    if (styles[i] === '{') depth++;
    else if (styles[i] === '}' && --depth === 0) return styles.slice(start, i);
  }
  throw new Error('unbalanced braces in the wide layout query');
}

/** Everything before the wide query: the rules that apply at every width. */
function baseStyles(): string {
  return styles.slice(0, styles.indexOf('@container (min-width: 1000px)'));
}

/**
 * The bodies of every rule whose selector list mentions `selector`.
 *
 * Asking "does this property appear anywhere in the base styles" is too broad to be useful:
 * `position: absolute` appears seven times in menus, badges and overlays that have nothing to do
 * with the layout. The question worth asking is narrower — does *this selector* pick that up.
 */
function rulesFor(css: string, selector: string): string[] {
  const found: string[] = [];
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const [, selectors, body] = match;
    // Word-boundary check, so `.app-rail` does not match `.app-rail-handle`.
    if (new RegExp(`${selector.replace('.', '\\.')}(?![\\w-])`).test(selectors)) found.push(body);
  }
  return found;
}

const wide = wideBlock();
const base = baseStyles();

describe('the side rail leaves no trace in a sidebar', () => {
  it('generates no box of its own by default', () => {
    // `display: contents` is the whole trick: the wrapper disappears and its three children lay
    // out as though they were still direct children of the body, in their original order. Any
    // other value gives the sidebar a box it did not have before.
    expect(base).toMatch(/\.app-rail\s*\{[^}]*display:\s*contents/);
  });

  it('puts every wide-layout rule behind the container query', () => {
    // Scoped to the layout selectors rather than to the whole stylesheet. `position: absolute`
    // appears seven times in rules that have nothing to do with this — menus, badges, overlays —
    // so "absent from the base styles" was never the real rule. What matters is that these
    // selectors pick up nothing at sidebar widths.
    for (const property of ['position: absolute', 'padding-right: 360px', 'max-width: 760px']) {
      expect(wide, `${property} belongs inside the wide layout query`).toContain(property);
    }

    for (const selector of ['.app-body', '.app-rail']) {
      for (const body of rulesFor(base, selector)) {
        expect(body, `${selector} must not be positioned or padded at sidebar widths`).not.toMatch(
          /position:\s*absolute|padding-right:\s*360px|max-width/,
        );
      }
    }
  });

  it('asks how wide the UI is, not how wide the screen is', () => {
    // A 1600px monitor can still be showing a 400px sidebar, and @media cannot tell the
    // difference — it would hand the sidebar a 360px rail and a capped column.
    expect(base).toMatch(/\.app\s*\{[^}]*container-type:\s*inline-size/);
    expect(styles).not.toMatch(/@media[^{]*min-width:\s*1000px/);
  });
});

describe('the rail when there is nothing to put in it', () => {
  it('collapses, and gives the width back', () => {
    // All three panels render nothing when they have nothing to show, which is the normal state
    // of a fresh chat. Without both halves of this the window reserves 360px for an empty box
    // and the conversation sits off-centre against a blank column.
    expect(wide).toMatch(/\.app-rail:empty\s*\{[^}]*display:\s*none/);
    expect(wide).toMatch(/\.app-body:has\(\.app-rail:empty\)\s*\{[^}]*padding-right:\s*0/);
  });
});

describe('the capped text column', () => {
  it('counts padding and border within the cap', () => {
    // These boxes are content-box by default, so a bubble with 12px padding and a 1px border
    // measured 786px against a 760px cap. Everything in the column has to agree on what the
    // number counts, or the edges do not line up with each other.
    const capped = wide.slice(wide.indexOf('.messages > *'));
    expect(capped).toMatch(/box-sizing:\s*border-box/);
  });

  it('caps the transcript, the composer and the notices to the same width', () => {
    // The composer sits below the transcript: if it is capped to a different number, or not at
    // all, it visibly fails to line up with the text above it.
    for (const selector of ['.messages > *', '.composer-wrap', '.notice-bar']) {
      expect(wide, `${selector} should share the capped column`).toContain(selector);
    }
    // One cap, not three that can drift apart.
    expect(wide.match(/max-width:\s*760px/g)).toHaveLength(1);
  });

  it('caps the content rather than the scroller', () => {
    // Capping `.messages` itself would drag the scrollbar into the middle of the window. The cap
    // belongs on the children so the scrollbar stays at the edge where it belongs.
    expect(wide).not.toMatch(/\.messages\s*\{[^}]*max-width/);
  });
});

describe('what the rail actually holds', () => {
  it('has its panels inside it, and the transcript outside', () => {
    const rail = app.slice(app.indexOf('<div className="app-rail">'), app.indexOf('</div>', app.indexOf('<div className="app-rail">')));

    for (const panel of ['<BoardPanel', '<ChangedFilesPanel']) {
      expect(rail, `${panel} should be in the rail`).toContain(panel);
    }
    // The processes panel is the exception: in a window it moves to the dock. It is still the
    // rail's in a sidebar, which is what the next test pins down.
    expect(rail, 'the processes panel is placed by host, not hardcoded here').toContain('processPanel');

    // The transcript and the composer stay in the main column; moving either into the rail would
    // put the conversation in a 360px strip.
    expect(rail).not.toContain('messages-wrap');
    expect(rail).not.toContain('<Composer');
  });

  it('shows the processes panel in exactly one place', () => {
    // Built once and placed by host. Two `<ProcessPanel` elements would be two panels with two
    // selections, and in a window both would be on screen at the same time.
    expect(app.match(/<ProcessPanel/g), 'build the panel once').toHaveLength(1);
    expect(app).toMatch(/\{!desktop && processPanel\}/);
    expect(app).toMatch(/\{desktop && <div className="app-dock">\{processPanel\}<\/div>\}/);
  });

  it('hangs the dock below the body, so it spans the rail but not the sidebar', () => {
    // After `.app-body` and before the status bar. The left rail is positioned inside `.app`'s
    // padding, so a sibling here sits beside it rather than under it — which is the whole point
    // of the dock being a row of the window rather than of the conversation column.
    const dock = app.indexOf('className="app-dock"');
    expect(dock, 'the dock should exist').toBeGreaterThan(-1);
    expect(dock).toBeGreaterThan(app.indexOf('<div className="app-body">'));
    expect(dock).toBeLessThan(app.indexOf('<StatusBar'));
  });

  it('keeps the rail inside the body, so the header spans the window', () => {
    // The header and the workspace banner sit above both columns. If the rail were a sibling of
    // the header instead, it would start at the top of the window and overlap it.
    expect(app.indexOf('<div className="app-body">')).toBeLessThan(app.indexOf('<div className="app-rail">'));
    expect(app.indexOf('<Header')).toBeLessThan(app.indexOf('<div className="app-body">'));
  });
});

describe('the status bar', () => {
  it('gives the keyboard hint back to the composer', () => {
    // Usage and the hint shared one slot, and usage won it permanently: the hint was the
    // fallback shown only while `usage` was null, so the first reply of every session took
    // "Enter to send" away and never gave it back. Both can be true at once now.
    expect(composer).toContain('Enter to send');
    expect(composer, 'usage should no longer live in the composer').not.toMatch(/\busage\b/);
  });

  it('spans the window rather than sitting in a column', () => {
    // A sibling of `.app-body`, not a child of it. Inside the body it would be trapped in the
    // left column at wide widths and stop short of the rail.
    const bodyEnd = app.indexOf('</div>', app.lastIndexOf('<Composer'));
    expect(app.indexOf('<StatusBar'), 'the status bar belongs after the body').toBeGreaterThan(bodyEnd);
  });

  it('shows nothing at all when it has nothing to report', () => {
    // A fresh session has no usage and no processes. An empty 24px strip pinned to the bottom of
    // every new window is worse than a bar that appears when it has something to say.
    expect(statusBar).toMatch(/if\s*\(!usage\s*&&\s*running\s*===\s*0\)\s*return null/);
  });

  it('counts only the processes that are still running', () => {
    // `processes` holds exited ones too, so a plain `.length` would report "3 running" at a
    // moment when nothing is running at all.
    expect(app).toMatch(/processes\.filter\(\(p\) => p\.status === 'running'\)\.length/);
  });
});
