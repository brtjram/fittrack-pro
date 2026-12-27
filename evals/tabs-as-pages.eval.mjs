// Tabs as pages: Log, the Food tab's "+", weigh-in and progress photos slid up
// as modal sheets. They are now ordinary pages on the root stack.
//
// The static half reads the source. The navigation half replays the calls found
// in that source through React Navigation's real StackRouter, and is skipped if
// fittrack-mobile/node_modules isn't installed. Neither renders anything.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { describe, it } from 'node:test';
import { readSource, TARGET } from './lib/source.mjs';

const read = (file) => {
  try {
    return readSource(`fittrack-mobile/src/${file}`);
  } catch {
    return ''; // Missing in this ref: let the assertions report it.
  }
};
const screen = (name) => read(`screens/${name}.tsx`);
const navigator = read('navigation/AppNavigator.tsx');

// name -> { component, tag } for every <Stack.Screen> of one navigator.
function screensOf(stack) {
  const tags = navigator.match(new RegExp(`<${stack}\\.Screen\\b[\\s\\S]*?/>`, 'g')) ?? [];
  return new Map(tags.map((tag) => [
    tag.match(/name="(\w+)"/)?.[1],
    { component: tag.match(/component=\{(\w+)\}/)?.[1], tag },
  ]));
}
const root = screensOf('RootStack');

const PAGES = {
  LogFood: 'LogFoodStackNavigator',
  FoodSearch: 'FoodSearchScreen',
  WeighIn: 'WeighInScreen',
  ProgressPhotoCapture: 'ProgressPhotoScreen',
};

describe(`no drawer or modal left (static) [${TARGET}]`, () => {
  it('no navigator screen uses a modal or sheet presentation', () => {
    assert.ok(root.size > 0, 'no RootStack screens found; update this eval if the navigator changed');
    assert.doesNotMatch(navigator, /presentation\s*:/);
    assert.doesNotMatch(navigator, /slide_from_bottom/);
  });

  for (const name of ['DashboardScreen', 'WorkoutsScreen', 'NutritionScreen', 'AnalyticsScreen',
    'LogFoodScreen', 'AIFoodReviewScreen', 'FoodSearchScreen', 'WeighInScreen', 'ProgressPhotoScreen']) {
    it(`${name} has no Modal, sheet or grabber`, () => {
      const source = screen(name);
      assert.ok(source, `${name}.tsx does not exist`);
      assert.doesNotMatch(source, /<Modal\b|pageSheet|formSheet|BottomSheet|\bgrabber\b|modalGrabber/);
    });
  }
});

describe(`each one is a registered page (static) [${TARGET}]`, () => {
  for (const [name, component] of Object.entries(PAGES)) {
    it(`${name} is on the root stack and renders ${component}`, () => {
      assert.equal(root.get(name)?.component, component);
      assert.match(navigator, new RegExp(`import \\{ ${component} \\}|function ${component}\\(`));
    });
  }

  it('the tab bar still has Today, Train, Log, Food and Progress', () => {
    // Five slots, Log FAB centered. A Coach tab shipped in build 40
    // (item 28) and was reverted the same day for bar symmetry; the orange
    // Ask Coach pill carries coach discoverability instead.
    assert.deepEqual([...screensOf('Tab').keys()], ['Today', 'Train', 'Log', 'Food', 'Progress']);
  });

  it('pages without a header have their own way back', () => {
    for (const name of ['LogFoodScreen', 'FoodSearchScreen', 'WeighInScreen', 'ProgressPhotoScreen']) {
      assert.match(screen(name), /onPress=\{\(\) => navigation\.goBack\(\)\}/, `${name} has no back button`);
    }
  });
});

describe(`entry points and data flow (static) [${TARGET}]`, () => {
  it('the Log tab opens the LogFood page', () => {
    assert.match(navigator, /tabPress[\s\S]*?preventDefault\(\)[\s\S]*?navigate\('LogFood'\)/);
  });

  it('Food "+" opens the AI view, like the Log tab, with the meal and the day being viewed', () => {
    const food = screen('NutritionScreen');
    assert.match(food, /navigate\('LogFood', \{ screen: 'LogFoodMain', params: \{ meal, date \} \}\)/);
    assert.doesNotMatch(food, /'FoodSearch'/);
    assert.equal(screensOf('LogFoodStack').get('LogFoodMain')?.component, 'LogFoodScreen');
  });

  it('the AI view starts on the given meal and logs every method to the given day, else today', () => {
    const capture = screen('LogFoodScreen');
    assert.match(capture, /initialMeal = route\?\.params\?\.meal\b/);
    assert.match(capture, /useState<MealType>\(initialMeal \?\? 'breakfast'\)/);
    assert.match(capture, /logDate = route\?\.params\?\.date\b/);
    // Photo, description, barcode, and direct add. None may hardcode today.
    const saves = capture.match(/(?:navigate\('AIFoodReview', |addFoodLogEntry\()\{[\s\S]*?\n {4,}\}\);/g) ?? [];
    assert.equal(saves.length, 4);
    for (const save of saves) {
      assert.match(save, /\bmeal,/);
      assert.match(save, /\bdate: logDate \?\? toDateString\(\),/);
    }
    assert.doesNotMatch(capture, /date: toDateString\(\)/);
    const review = screen('AIFoodReviewScreen');
    assert.match(review, /const \{[^}]*\bmeal, date\b[^}]*\} = route\.params/);
    assert.match(review, /addFoodLogEntry\(\{\s*date,[\s\S]*?\bmeal,/);
  });

  it('the AI view has a button to manual search that keeps the meal and day', () => {
    assert.match(screen('LogFoodScreen'),
      /<TouchableOpacity\s+onPress=\{\(\) => navigation\.getParent\(\)\?\.replace\('FoodSearch', \{ meal, date: logDate \?\? toDateString\(\) \}\)\}[\s\S]*?>Search foods instead<\/Text>/);
    const search = screen('FoodSearchScreen');
    assert.match(search, /const \{ meal, date \} = route\.params/);
    assert.match(search, /addFoodLogEntry\(\{\s*date,[\s\S]*?\bmeal,/);
  });

  it('Progress opens the WeighIn and ProgressPhotoCapture pages', () => {
    assert.match(screen('AnalyticsScreen'), /navigate\('WeighIn'\)/);
    assert.match(screen('AnalyticsScreen'), /navigate\('ProgressPhotoCapture'\)/);
  });

  for (const [name, load] of [['DashboardScreen', 'loadDashboard'], ['NutritionScreen', 'loadData'], ['AnalyticsScreen', 'loadData']]) {
    it(`${name} reloads on focus, so saved entries show after going back`, () => {
      assert.match(screen(name), new RegExp(`useFocusEffect\\(useCallback\\(\\(\\) => \\{ ${load}\\(\\); \\}, \\[${load}\\]\\)\\)`));
    });
  }
});

const routersUrl = new URL('../fittrack-mobile/node_modules/@react-navigation/routers/lib/module/index.js', import.meta.url);
const skip = existsSync(routersUrl) ? false : 'fittrack-mobile/node_modules is not installed';

describe(`navigation through the real StackRouter [${TARGET}]`, { skip }, async () => {
  if (skip) return;
  const { StackRouter, StackActions, CommonActions } = await import(routersUrl.href);
  const options = { routeNames: [...root.keys()], routeParamList: {}, routeGetIdList: {} };
  const router = StackRouter({});
  const start = () => router.getInitialState(options);
  const go = (state, action) => {
    const next = router.getStateForAction(state, action, options);
    assert.ok(next, `${action.type} ${action.payload?.name ?? ''} was not handled`);
    return router.getRehydratedState(next, options);
  };
  const names = (state) => state.routes.map((r) => r.name);

  // The method the source actually calls, e.g. popTo in `.popTo('MainTabs')`.
  const callTo = (source, route) => {
    const method = source.match(new RegExp(`\\.(\\w+)\\('${route}'`))?.[1];
    const create = { ...CommonActions, ...StackActions }[method];
    assert.ok(create, `no navigation call to ${route} found`);
    return (params) => create(route, params);
  };

  for (const name of Object.keys(PAGES)) {
    it(`${name}: opens over the tabs, a double tap opens it once, back returns`, () => {
      const tabs = start();
      const opened = go(go(tabs, CommonActions.navigate(name)), CommonActions.navigate(name));
      assert.deepEqual(names(opened), ['MainTabs', name]);
      const back = go(opened, CommonActions.goBack());
      assert.deepEqual(names(back), ['MainTabs']);
      assert.equal(back.routes[0].key, tabs.routes[0].key);
    });
  }

  it('Food "+" -> capture -> FoodSearch keeps the meal and day, and back goes to the same tabs', () => {
    const tabs = start();
    const context = { meal: 'snack', date: '2026-12-20' };
    const params = { screen: 'LogFoodMain', params: context };
    const capture = go(tabs, callTo(screen('NutritionScreen'), 'LogFood')(params));
    assert.deepEqual(names(capture), ['MainTabs', 'LogFood']);
    assert.deepEqual(capture.routes[1].params, params);
    const search = go(capture, callTo(screen('LogFoodScreen'), 'FoodSearch')(context));
    assert.deepEqual(names(search), ['MainTabs', 'FoodSearch']);
    assert.deepEqual(search.routes[1].params, context);
    const back = go(search, CommonActions.goBack());
    assert.deepEqual(names(back), ['MainTabs']);
    assert.equal(back.routes[0].key, tabs.routes[0].key);
  });

  it('FoodSearch -> capture keeps the meal and day, and back goes to the tabs, not the search', () => {
    const context = { meal: 'dinner', date: '2026-12-24' };
    const search = go(start(), CommonActions.navigate('FoodSearch', context));
    const params = { screen: 'LogFoodMain', params: context };
    assert.match(screen('FoodSearchScreen'), /'LogFood', \{ screen: 'LogFoodMain', params: \{ meal, date \} \}/);
    const capture = go(search, callTo(screen('FoodSearchScreen'), 'LogFood')(params));
    assert.deepEqual(names(capture), ['MainTabs', 'LogFood']);
    assert.deepEqual(capture.routes[1].params, params);
    assert.deepEqual(names(go(capture, CommonActions.goBack())), ['MainTabs']);
  });

  it('confirming a reviewed meal returns to the same tabs, with no capture page left behind', () => {
    const tabs = start();
    const capture = go(tabs, CommonActions.navigate('LogFood'));
    const done = go(capture, callTo(screen('AIFoodReviewScreen'), 'MainTabs')());
    assert.deepEqual(names(done), ['MainTabs']);
    assert.equal(done.routes[0].key, tabs.routes[0].key);
  });
});
