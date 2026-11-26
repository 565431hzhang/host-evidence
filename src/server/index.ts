import { fileURLToPath } from 'node:url';
import path from 'node:path';
import express from 'express';
import { loadConfig } from './config.js';
import { createApp } from './app.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const port = Number(process.env.PORT ?? 4318);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('PORT must be between 1024 and 65535');
const { config, issues } = loadConfig();
const { app, stop } = createApp({ config, setupIssues: issues, port });
if (process.argv.includes('--dev')) {
  const { createServer } = await import('vite');
  const vite = await createServer({ root, server: { middlewareMode: true, hmr: false }, appType: 'spa' });
  app.use(vite.middlewares);
} else {
  app.use((_req, res, next) => {
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
    next();
  });
  app.use(express.static(path.join(root, 'dist')));
  app.get('/{*path}', (_req, res) => { res.sendFile(path.join(root, 'dist/index.html')); });
}
const server = app.listen(port, '127.0.0.1', () => {
  console.log(`Host Evidence ready at http://127.0.0.1:${port}`);
  console.log('Local single-user diagnostics. No repair endpoints. Demo never calls SSH or AI.');
});
server.on('error', () => { console.error('Cannot start local server. Check port availability.'); process.exitCode = 1; });
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { stop(); server.close(() => process.exit(0)); });
