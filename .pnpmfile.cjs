function readPackage(packageManifest) {
    // Keep the unused Better Auth test peer out of the production graph.
    if (
        packageManifest.name === 'better-auth' &&
        packageManifest.version === '1.7.7' &&
        packageManifest.peerDependencies?.vitest &&
        packageManifest.peerDependenciesMeta?.vitest?.optional
    ) {
        delete packageManifest.peerDependencies.vitest;
        delete packageManifest.peerDependenciesMeta.vitest;
    }
    return packageManifest;
}

module.exports = { hooks: { readPackage } };
