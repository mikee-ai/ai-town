import type { JestConfigWithTsJest } from 'ts-jest';

const jestConfig: JestConfigWithTsJest = {
  preset: 'ts-jest/presets/default-esm',
  // ts-jest ESM requirements: treat .ts as ESM and keep `./x.js` specifiers resolving
  extensionsToTreatAsEsm: ['.ts'],
  moduleNameMapper: {
    '^(\\.{1,2}/.*)\\.js$': '$1',
    // convex is an ESM-only package; map its server entry to source so tests can import
    '^convex/server$': '<rootDir>/node_modules/convex/dist/esm/server/index.js',
  },
};
export default jestConfig;
