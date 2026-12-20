// Writes a tiny catalog to dist/ (assets-publish self-test fixture).
import { mkdirSync, writeFileSync } from 'node:fs';

if (process.argv.includes('--check')) process.exit(0);
mkdirSync('dist/svg', { recursive: true });
writeFileSync('dist/index.html', '<!doctype html><title>assets fixture</title>\n');
writeFileSync('dist/svg/logo.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>\n');
