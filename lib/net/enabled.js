'use strict';
// Is the network feature on? True only when the setting `net` is an object with enabled === true.
// Read on every call (no caching); any error or other value is "off".

function isOn() {
  try {
    const v = require('../settings').getSetting('net', null);
    return !!v && typeof v === 'object' && v.enabled === true;
  } catch { return false; }
}

module.exports = { isOn };
