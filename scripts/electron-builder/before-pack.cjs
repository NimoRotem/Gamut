// electron-builder `beforePack`: install the target's platform packages. See platform-packages.cjs.
module.exports = require('./platform-packages.cjs').beforePack
