import { describe, expect, test } from 'bun:test';
import { Emoji } from './emoji';
import { chunkText, formatToolResult, renderBcd } from './format';

function textResult(text: string, isError = false) {
  return formatToolResult({ isError, content: [{ type: 'text', text }] });
}

describe('formatToolResult', () => {
  test('returns short text as a single message', () => {
    const result = textResult('hello world');
    expect(result.messages).toEqual(['hello world']);
    expect(result.suppressEmbeds).toBe(true);
  });

  test('joins multiple text parts', () => {
    const result = formatToolResult({
      content: [
        { type: 'text', text: 'a' },
        { type: 'text', text: 'b' },
      ],
    });
    expect(result.messages[0]).toBe('a\n\nb');
  });

  test('renders non-BCD JSON as readable info, not raw JSON', () => {
    const result = textResult('{"a":1,"b":{"c":2}}');
    const joined = result.messages.join('\n');
    expect(joined).toContain('**a:** 1');
    expect(joined).toContain('**c:** 2');
    expect(joined).not.toContain('```');
    expect(joined).not.toContain('{');
  });

  test('renders Browser Compatibility Data with markdown headings and bullets', () => {
    const bcd = {
      '103': {
        __compat: {
          mdn_url: '/en-US/docs/Web/HTTP/Reference/Status/103',
          status: { deprecated: false, experimental: false, standard_track: true },
          support: {
            chrome: [{ version_added: '103' }],
            firefox: [{ version_added: '120' }],
            ie: [{ version_added: false }],
          },
        },
        preconnect: {
          __compat: {
            status: { standard_track: true },
            support: { chrome: [{ version_added: '103' }] },
          },
        },
      },
    };
    const joined = textResult(JSON.stringify(bcd)).messages.join('\n');
    expect(joined).toContain('### 103 (standard)');
    expect(joined).toContain(
      '<https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status/103>',
    );
    expect(joined).toContain('- **Chrome** 103');
    expect(joined).toContain('- **Firefox** 120');
    expect(joined).toContain('- **IE** no');
    expect(joined).toContain('### 103 > preconnect (standard)');
    expect(joined).not.toContain('```');
  });

  test('includes every BCD field without omitting data', () => {
    const bcd = {
      thing: {
        __compat: {
          mdn_url: '/en-US/docs/Web/API/Thing',
          spec_url: 'https://example.com/spec',
          description: 'A <code>thing</code>',
          source_file: 'api/thing.json',
          tags: ['web-features:thing'],
          status: { deprecated: true, experimental: true, standard_track: false },
          custom_field: 'keep-me',
          support: {
            chrome: [
              { version_added: '40', version_removed: '60', release_date: '2015-01-01' },
              {
                version_added: '20',
                flags: [{ type: 'preference', name: 'x', value_to_set: 'true' }],
              },
            ],
            firefox: [
              {
                version_added: '30',
                partial_implementation: true,
                prefix: '-moz-',
                alternative_name: 'MozThing',
                notes: ['First note', 'Second note'],
                impl_url: 'https://bugzil.la/1',
              },
            ],
          },
        },
      },
    };
    const joined = textResult(JSON.stringify(bcd)).messages.join('\n');
    expect(joined).toContain('### thing (deprecated, experimental)');
    expect(joined).toContain('`thing`'); // description <code> converted
    expect(joined).toContain('Spec: <https://example.com/spec>');
    expect(joined).toContain('Tags: web-features:thing');
    expect(joined).toContain('Source: api/thing.json');
    // both Chrome support statements survive
    expect(joined).toContain('40 (removed in 60)');
    expect(joined).toContain('2015-01-01');
    expect(joined).toContain('flag: preference x true');
    // every Firefox field survives
    expect(joined).toContain('partial');
    expect(joined).toContain('prefix: -moz-');
    expect(joined).toContain('alt name: MozThing');
    expect(joined).toContain('First note');
    expect(joined).toContain('Second note');
    expect(joined).toContain('https://bugzil.la/1');
    // unknown field is surfaced, not dropped
    expect(joined).toContain('keep-me');
  });

  test('absolutizes relative MDN links and de-links in-page anchors', () => {
    const text =
      'See [CSS colors](/en-US/docs/Web/CSS/Guides/Colors) and [Wikipedia](https://en.wikipedia.org/wiki/Web_colors) and [Section](#see_also).';
    const joined = formatToolResult({ content: [{ type: 'text', text }] }).messages.join('\n');
    expect(joined).toContain(
      '[CSS colors](https://developer.mozilla.org/en-US/docs/Web/CSS/Guides/Colors)',
    );
    expect(joined).toContain('[Wikipedia](https://en.wikipedia.org/wiki/Web_colors)'); // untouched
    expect(joined).toContain('Section'); // anchor link reduced to text
    expect(joined).not.toContain('(#see_also)');
  });

  test('rewrites search result paths into a runnable get-doc command', () => {
    const text = '# Grid\n`path`: `/en-US/docs/Glossary/Grid`\nA CSS grid is defined...';
    const joined = formatToolResult(
      { content: [{ type: 'text', text }] },
      { docCommand: { name: 'get-doc', option: 'path' } },
    ).messages.join('\n');
    expect(joined).toContain('`/get-doc path:/en-US/docs/Glossary/Grid`');
    expect(joined).not.toContain('`path`: `/en-US');
  });

  test('leaves search paths unchanged when no doc command is known', () => {
    const text = '# Grid\n`path`: `/en-US/docs/Glossary/Grid`\nsummary';
    const joined = formatToolResult({ content: [{ type: 'text', text }] }).messages.join('\n');
    expect(joined).toContain('`path`: `/en-US/docs/Glossary/Grid`');
  });

  test('keeps heading sections together instead of splitting mid-section', () => {
    const sectionA = `# Intro\n${'a'.repeat(1200)}`;
    const sectionB = `## Details\n${'b'.repeat(1200)}`;
    const result = formatToolResult({
      content: [{ type: 'text', text: `${sectionA}\n\n${sectionB}` }],
    });
    expect(result.messages).toHaveLength(2);
    expect(result.messages[0]).toContain('# Intro');
    expect(result.messages[0]).not.toContain('## Details');
    expect(result.messages[1]).toContain('## Details');
    expect(result.messages[1]).toContain('b'.repeat(1200)); // section B intact
  });

  test('splits long output across multiple messages, never a file', () => {
    const text = Array.from({ length: 400 }, (_, i) => `paragraph ${i}`).join('\n\n');
    const result = formatToolResult({ content: [{ type: 'text', text }] });
    expect(result.messages.length).toBeGreaterThan(1);
    for (const message of result.messages) expect(message.length).toBeLessThanOrEqual(2000);
    expect(JSON.stringify(result)).not.toContain('files');
  });

  test('caps pathologically large output with an explicit notice', () => {
    const result = textResult('x'.repeat(120000));
    expect(result.messages).toHaveLength(20);
    expect(result.messages[result.messages.length - 1]).toContain('capped');
    for (const message of result.messages) expect(message.length).toBeLessThanOrEqual(2000);
  });

  test('prefixes error results', () => {
    const result = textResult('boom', true);
    expect(result.messages[0]?.startsWith(Emoji.Error)).toBe(true);
    expect(result.messages[0]).toContain('boom');
  });

  test('notes unsupported content parts', () => {
    const result = formatToolResult({ content: [{ type: 'image', data: 'base64...' }] });
    expect(result.messages[0]).toContain('unsupported content part: image');
  });

  test('handles empty content', () => {
    const result = formatToolResult({ content: [] });
    expect(result.messages).toEqual(['No content returned.']);
  });
});

describe('renderBcd', () => {
  test('returns null for non-BCD JSON', () => {
    expect(renderBcd({ a: 1 })).toBeNull();
    expect(renderBcd([1, 2, 3])).toBeNull();
  });
});

describe('chunkText', () => {
  test('keeps short text in one chunk', () => {
    expect(chunkText('a\nb\nc', 100)).toEqual(['a\nb\nc']);
  });

  test('hard-splits a single long line', () => {
    const chunks = chunkText('x'.repeat(250), 100);
    expect(chunks).toHaveLength(3);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(100);
  });

  test('never returns an empty array', () => {
    expect(chunkText('', 100)).toEqual(['']);
  });
});
