module.exports = {
  testEnvironment: 'node',
  roots: ['<rootDir>/tests'],
  transform: {
    '^.+\\.ts$': [require.resolve('../server/node_modules/ts-jest'), {
      tsconfig: { target: 'ES2022', module: 'CommonJS', moduleResolution: 'node',
        esModuleInterop: true, skipLibCheck: true, strict: true },
    }],
  },
};
