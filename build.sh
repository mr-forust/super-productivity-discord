#!/bin/sh
set -eu
cd "$(dirname "$0")"
mkdir -p dist
id=$(node -p "require('./config-schema.json').properties.clientId.default")
{
  echo '(() => {'
  cat src/worker.js src/plugin.js
  echo "startPlugin(PluginAPI, discordWorker, '$id');"
  echo '})();'
} > dist/plugin.js
node --check dist/plugin.js
cp manifest.json config-schema.json dist/
cd dist
rm -f discord-rich-presence.zip
export TZ=UTC
chmod 0644 plugin.js manifest.json config-schema.json
touch -t 202501010000 plugin.js manifest.json config-schema.json
zip -Xq discord-rich-presence.zip manifest.json config-schema.json plugin.js
unzip -tq discord-rich-presence.zip
