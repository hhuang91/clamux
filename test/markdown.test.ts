// The UI's markdown renderer: lists keep their nesting and numbering, as in the terminal.
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Markdown } from '../web/src/lib/markdown.js';

const html = (text: string) => renderToStaticMarkup(createElement(Markdown, { text }));

describe('markdown lists', () => {
  it('keeps bullets nested under a numbered item instead of numbering them', () => {
    const out = html(['Next steps:', '1. Decide the export format', '  - (a) DICOM', '  - (b) PNG stacks', '  - ', '2. Wire the viewer', '3. Ship'].join('\n'));
    expect(out).toBe(
      '<div class="md"><p>Next steps:</p><ol><li>Decide the export format<ul><li>(a) DICOM</li><li>(b) PNG stacks</li><li></li></ul></li><li>Wire the viewer</li><li>Ship</li></ol></div>',
    );
  });

  it('handles 3- and 4-space indents, deeper levels and going back up', () => {
    const out = html(['- top', '    1. one', '       - deep', '    2. two', '- next'].join('\n'));
    expect(out).toBe('<div class="md"><ul><li>top<ol><li>one<ul><li>deep</li></ul></li><li>two</li></ol></li><li>next</li></ul></div>');
  });

  it('keeps a list going across blank lines and keeps its first number', () => {
    expect(html(['3. third', '', '4. fourth'].join('\n'))).toBe('<div class="md"><ol start="3"><li>third</li><li>fourth</li></ol></div>');
    // a paragraph in between ends it; bullets after numbers are their own list
    expect(html(['1. a', 'Then:', '- b'].join('\n'))).toBe('<div class="md"><ol><li>a</li></ol><p>Then:</p><ul><li>b</li></ul></div>');
  });

  it('joins wrapped item text, and still renders inline code and bold', () => {
    expect(html(['1. a long item', '   that wraps', '2. `code` and **bold**'].join('\n'))).toBe(
      '<div class="md"><ol><li>a long item that wraps</li><li><code>code</code> and <strong>bold</strong></li></ol></div>',
    );
  });

  it('does not mistake emphasis or rules for list items', () => {
    expect(html('*Note*: this is not a list')).toBe('<div class="md"><p><em>Note</em>: this is not a list</p></div>');
    expect(html('---')).toBe('<div class="md"><p>---</p></div>');
  });
});
