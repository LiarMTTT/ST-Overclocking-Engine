import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { createStageHost, EXTENSION_NAME } from '../index.js';

function storage() {
  const values = new Map();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    keys: () => [...values.keys()],
  };
}

async function start(settings, localStorage, recommendedTier, crypto = webcrypto, onSave = () => {}) {
  const win = { localStorage, crypto };
  const host = createStageHost({
    injectedDeps: {
      window: win,
      document: null,
      chat: [],
      extension_settings: settings,
      power_user: {},
      saveSettingsDebounced: onSave,
    },
    hardwareProfile: { recommendedTier, chipModel: recommendedTier },
    autoEnable: false,
    enableTelemetry: false,
  });
  await host.init();
  return host;
}

const sharedAccount = {
  [EXTENSION_NAME]: {
    enabled: false,
    layoutMode: 'theater',
    chipSelectionId: 'pc-nvidia-rtx',
    perfTier: 'ultra',
    perfConfig: { fpsCap: 144 },
  },
};
const deviceA = storage();
const deviceB = storage();
let namespaceSaves = 0;

let host = await start(sharedAccount, deviceA, 'high', webcrypto, () => { namespaceSaves += 1; });
assert.equal(host.getPerformanceState().perfTier, 'high', 'legacy account-wide performance is ignored');
assert.equal(host.getLayoutMode(), 'theater', 'unrelated account setting is retained');
assert.equal(namespaceSaves, 1, 'new account namespace is queued for ST settings save');
host.applyPerformanceTier('eco');
assert.equal(host.getPerformanceState().perfTier, 'eco');
assert.equal(namespaceSaves, 1, 'device presets do not queue account saves');
host.setLayoutMode('native');
host.setLayoutMode('native');
host.setHudPillVisible(false);
host.setThemeCompat(false, { keepNativeTopBar: false });
assert.equal(namespaceSaves, 4, 'each changed account preference queues one save');
host.enableStageMode({ persist: false });
assert.equal(sharedAccount[EXTENSION_NAME].enabled, false, 'temporary comparison keeps the account preference');
host.disableStageMode({ persist: false });
assert.equal(namespaceSaves, 4);
host.enableStageMode();
host.disableStageMode();
assert.equal(namespaceSaves, 6, 'manual toggles queue settings saves');
host.destroy();

host = await start(sharedAccount, deviceA, 'high');
assert.equal(host.getPerformanceState().perfTier, 'eco', 'explicit preset survives same-device reload');
assert.equal(host.getLayoutMode(), 'native');
assert.equal(host.isHudPillVisible(), false);
assert.equal(host.isThemeCompatEnabled(), false);
host.updatePerformanceConfig({ fpsCap: 30 });
host.destroy();

host = await start(sharedAccount, deviceA, 'high');
assert.equal(host.getPerformanceState().perfConfig.fpsCap, 30, 'manual fine tuning survives same-device reload');
host.destroy();

host = await start(sharedAccount, deviceB, 'potato');
assert.equal(host.getPerformanceState().perfTier, 'potato', 'other device gets its own automatic tier');
assert.notEqual(host.getPerformanceState().perfConfig.fpsCap, 30);
host.resetAutoHardwareTier();
host.destroy();

host = await start(sharedAccount, deviceB, 'mobile');
assert.equal(host.getPerformanceState().perfTier, 'mobile', 'auto mode rechecks current hardware');
host.destroy();

const secondAccount = { [EXTENSION_NAME]: { enabled: false } };
host = await start(secondAccount, deviceA, 'mobile');
assert.equal(host.getPerformanceState().perfTier, 'mobile', 'another user on the same browser is isolated');
assert.notEqual(secondAccount[EXTENSION_NAME].localPerfNamespace, sharedAccount[EXTENSION_NAME].localPerfNamespace);
host.destroy();

const deniedStorage = {
  getItem() { throw new Error('blocked'); },
  setItem() { throw new Error('blocked'); },
};
host = await start(sharedAccount, deniedStorage, 'eco');
assert.equal(host.getPerformanceState().perfTier, 'eco', 'blocked storage degrades to auto tier');
host.applyPerformanceTier('high');
host.destroy();
host = await start(sharedAccount, deniedStorage, 'eco');
assert.equal(host.getPerformanceState().perfTier, 'eco', 'blocked storage does not use stale account settings');
host.destroy();

assert.equal(sharedAccount[EXTENSION_NAME].perfTier, 'ultra', 'old account performance field is not rewritten');
assert.ok(deviceA.keys().length > 0, 'local performance record was written');
console.log('Device performance regression passed');
