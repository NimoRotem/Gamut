// electron-builder `afterAllArtifactBuild`: put this machine's platform packages back. See platform-packages.cjs.
module.exports = require('./platform-packages.cjs').afterAllArtifactBuild
