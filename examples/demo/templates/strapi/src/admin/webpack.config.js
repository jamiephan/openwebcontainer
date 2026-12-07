'use strict';

// OpenWebContainer serves the preview under a path prefix (/__owc/p/<id>-1337/admin), so the
// admin panel's router base is read from the page URL (everything up to /admin) instead of being
// fixed to /admin at build time. Outside the container this still resolves to /admin.
module.exports = (config) => {
  for (const plugin of config.plugins) {
    if (plugin.definitions?.['process.env.ADMIN_PATH']) {
      plugin.definitions['process.env.ADMIN_PATH'] = 'window.location.pathname.replace(/(\\/admin)(\\/.*)?$/, "$1")';
    }
  }
  return config;
};
