// Entry of the single executable (Node SEA, see .github/workflows/desktop.yml): runs app/desktop.js next to the binary.
process.removeAllListeners('warning'); // hide node:sqlite's ExperimentalWarning, like --no-warnings
const path = require('node:path'), { pathToFileURL } = require('node:url');
import(pathToFileURL(path.join(path.dirname(process.execPath), 'app', 'desktop.js')).href);
