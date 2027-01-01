'use strict';

const { createHash } = require('node:crypto');
const { refresh } = require('./qa-feature-map');

// The caller owns authorization and isolation. Only its explicit adapter
// registry can do work. No dynamic module lookup or command execution here.
async function runFeature(candidate, adapters, options) {
  const feature = refresh(candidate, options);
  if (!feature) return { verdict: 'BINDING_INVALID' };
  const driver = adapters instanceof Map ? adapters.get(feature.driver) : undefined;
  const ref = { specDigest: feature.specDigest, platform: feature.platform,
    environment: feature.environment, entry: feature.entry };
  if (!['prepare', 'operate', 'cleanup'].every(k => typeof driver?.[k] === 'function')) {
    return { ...ref, verdict: 'DRIVER_MISSING' };
  }
  let context;
  let observedDigest;
  let verdict = 'DRIVER_ERROR';
  let cleaned = false;
  try {
    context = await driver.prepare(feature);
    if (!context) throw Error('Missing precondition');
    const result = await driver.operate(context, feature);
    if (result?.found === false) verdict = 'ENTRY_DRIFT';
    else if (result?.found !== true || typeof result.value !== 'string' || !result.value.trim()) verdict = 'READBACK_MISSING';
    else {
      observedDigest = createHash('sha256').update(result.value).digest('hex');
      verdict = result.value === feature.expected && !feature.forbidden.includes(result.value) ? 'VERIFIED' : 'PRODUCT_FAILURE';
    }
  } catch {
    // A driver exception is not evidence that the application is defective.
    verdict = 'DRIVER_ERROR';
  } finally {
    try { cleaned = (await driver.cleanup(context, feature)) === true; }
    catch { cleaned = false; }
  }
  return { ...ref, observedDigest, observation: verdict, cleaned, verdict: cleaned ? verdict : 'CLEANUP_FAILED' };
}

module.exports = { runFeature };
