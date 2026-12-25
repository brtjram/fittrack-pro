// Apple Health: "Recent sync history" ran off the screen with no way to scroll.
// Static check only. It shows the content sits in a ScrollView, not that it
// scrolls well on a phone.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readSource, TARGET } from './lib/source.mjs';

const source = readSource('fittrack-mobile/src/screens/AppleHealthScreen.tsx');

function assertInsideScrollView(landmark) {
  const at = source.indexOf(landmark);
  assert.notEqual(at, -1, `"${landmark}" not found; update this eval if the screen changed`);
  const before = source.slice(0, at);
  const opened = before.match(/<ScrollView[\s>]/g)?.length ?? 0;
  const closed = before.match(/<\/ScrollView>/g)?.length ?? 0;
  assert.ok(opened > closed, `"${landmark}" is not inside a ScrollView`);
}

describe(`Apple Health scrolling (static) [${TARGET}]`, () => {
  it('imports ScrollView from react-native', () => {
    assert.ok(/import \{[^}]*\bScrollView\b[^}]*\} from 'react-native'/.test(source), 'ScrollView is not imported');
  });

  it('sync history is inside a ScrollView', () => assertInsideScrollView('history.slice('));

  it('the last card on the screen is inside it too', () => assertInsideScrollView('styles.privacyCard,'));

  it('the ScrollView is vertical and not disabled', () => {
    const tag = source.match(/<ScrollView[\s\S]*?>/)?.[0];
    assert.ok(tag, 'no ScrollView found');
    assert.doesNotMatch(tag, /\bhorizontal\b|scrollEnabled=\{false\}/);
  });
});
